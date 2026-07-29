/**
 * Service worker — pairing, discovery, and the upload run.
 *
 * The popup is the only UI and it closes whenever the user clicks away, so nothing
 * long-running may live there. Every step writes its result to `chrome.storage.local`
 * before moving on: the popup renders from storage, and a run that is interrupted (MV3
 * evicts the worker, the browser restarts) resumes from the same place.
 */

import { config } from "./config.js";
import { ProviderError } from "./lib/errors.js";
import {
  ITEM_STATE,
  KEYS,
  RUN_PHASE,
  itemsInOrder,
  patchRun,
  read,
  rememberCreatedWorkout,
  remove,
  updateItem,
  write,
  readAll,
} from "./lib/storage.js";
import {
  associationDiscipline,
  candidateWorkouts,
  duplicateRoute,
  isAmbiguousCreateFailure,
  isoZ,
  localDateOf,
  localDayWindow,
  parseFitInstant,
  quickCreateSchedule,
  validateFitPreflight,
  windowQueryEnd,
} from "./lib/fit-import-logic.js";
import { LANGUAGES, autoWorkoutName, resolveLanguage } from "./lib/workout-name.js";
import { PROVIDERS, getProvider } from "./providers/provider.js";
import { ensureTab, fetchFit, listDives, parseGarminUtc } from "./sources/garmin.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Guards against two runs in one worker generation; storage guards across generations. */
let busy = false;

/* ------------------------------------------------------------------ *
 * Pairing
 * ------------------------------------------------------------------ */

/**
 * Ask the provider for a link code and start polling for approval.
 *
 * Polling issues a request every couple of seconds, which also keeps the service worker
 * from going idle for the code's lifetime; the alarm below is the belt-and-braces net in
 * case it is evicted anyway.
 */
async function startPairing(providerId) {
  const provider = getProvider(providerId);
  const pairing = await provider.auth.begin(config.deviceName);
  await write(KEYS.pairing, {
    providerId,
    deviceName: config.deviceName,
    linkCode: pairing.linkCode,
    expiresAt: pairing.expiresAt,
    redirectUrl: pairing.redirectUrl,
  });
  void pollPairing();
  return pairing;
}

/**
 * Poll until the user approves, the code expires, or pairing is cancelled.
 *
 * The successful read is one-shot on the server — the link code is cleared the moment the
 * key is handed over — so the key is persisted before anything else happens, and the
 * pairing record is only dropped afterwards.
 */
async function pollPairing() {
  for (;;) {
    const pairing = await read(KEYS.pairing);
    if (!pairing) return;
    if (Date.now() > pairing.expiresAt) {
      await write(KEYS.pairing, { ...pairing, expired: true });
      return;
    }

    const provider = getProvider(pairing.providerId);
    try {
      const result = await provider.auth.poll(pairing.linkCode);
      if (result) {
        await write(KEYS.connection, {
          providerId: pairing.providerId,
          apiKey: result.apiKey,
          expiresAt: result.expiresAt,
          deviceName: result.deviceName ?? pairing.deviceName,
          connectedAt: Date.now(),
          // Which API issued this key. A key from the local or staging API is meaningless
          // to production, so the environment has to travel with it — see requireConnection.
          environment: config.environment,
        });
        await remove(KEYS.pairing);
        return;
      }
    } catch (error) {
      // A 404 here means the code was consumed or reaped; anything else is transient.
      if (error instanceof ProviderError && error.status === 404) {
        await write(KEYS.pairing, { ...pairing, expired: true });
        return;
      }
    }

    await sleep(config.providers[provider.id]?.pairingPollIntervalMs ?? 2000);
  }
}

/* ------------------------------------------------------------------ *
 * Discovery
 * ------------------------------------------------------------------ */

/**
 * Build a batch from the user's Garmin dive activities. Nothing is uploaded here — the
 * user reviews the list, discards rows, and picks a discipline first.
 */
async function discover({ mode, from, to }) {
  // `busy` is this worker's memory; the persisted phase survives an eviction. Checking only
  // the former would let a new search wipe a batch that the resume alarm is about to pick
  // back up, leaving a run writing into items that no longer exist.
  const activePhase = (await read(KEYS.run))?.phase;
  if (busy || activePhase === RUN_PHASE.uploading) {
    throw new Error("A sync is still running — stop it before starting a new search");
  }
  const connection = await requireConnection();
  const provider = getProvider(connection.providerId);

  // A search starts from nothing. Carrying the previous window's state forward is not
  // merely untidy: `runCreatedWorkoutIds` would keep excluding workouts an earlier window
  // created, so a dive in the new window would be attached to one of them instead of being
  // sent to review as a pre-existing workout for its day. Stale run flags (stopped,
  // windowComplete, error) would also describe a window nobody is looking at any more.
  //
  // `syncedThrough` deliberately survives — it is backfill progress, not search state.
  await remove([KEYS.batch, KEYS.run, KEYS.runCreatedWorkoutIds]);

  await patchRun({ phase: RUN_PHASE.discovering, error: null });
  try {
    const timezone = await refreshTimezone(provider, connection);
    const tabId = await ensureTab();
    const { dives, scanned, reachedPageLimit } = await listDives({ tabId, from, to });

    // Every dive the window holds is kept. The one way this list can still be incomplete is
    // the activity walk running out of pages, which is recorded and shown — a truncated list
    // that looks complete is worse than a smaller window, because the user would believe a
    // stretch of history was synced when part of it was never even seen.
    const items = {};
    const order = [];
    for (const dive of dives) {
      order.push(dive.activityId);
      items[dive.activityId] = {
        activityId: dive.activityId,
        name: dive.name,
        typeKey: dive.typeKey,
        startedAtGMT: dive.startedAtGMT ?? null,
        startedAtLocal: dive.startedAtLocal ?? null,
        localDate: dive.startedAt ? localDateOf(dive.startedAt, timezone) : null,
        selected: true,
        state: ITEM_STATE.discovered,
        uploadId: null,
        workoutUuid: null,
        diveCount: null,
        deepestDepthM: null,
        candidates: [],
        error: null,
      };
    }

    await write(KEYS.batch, {
      id: `${Date.now()}`,
      createdAt: Date.now(),
      mode,
      from: from ?? null,
      to: to ?? null,
      discipline: null,
      order,
      items,
      coverage: {
        found: dives.length,
        scanned,
        reachedPageLimit,
      },
    });
    await patchRun({
      phase: RUN_PHASE.reviewing,
      total: order.length,
      index: 0,
      error: null,
    });
    return { found: dives.length, reachedPageLimit };
  } catch (raw) {
    const error = await asUserFacing(raw);
    await patchRun({ phase: RUN_PHASE.idle, error: String(error?.message ?? error) });
    throw error;
  }
}

/* ------------------------------------------------------------------ *
 * Upload run
 * ------------------------------------------------------------------ */

/** Start uploading the kept rows. `resume` keeps the ids this run already created. */
async function startUpload({ resume = false } = {}) {
  if (busy) return { alreadyRunning: true };
  const batch = await read(KEYS.batch);
  if (!batch) throw new Error("Nothing to upload — find dives first");

  const connection = await requireConnection();
  const provider = getProvider(connection.providerId);
  if (provider.capabilities.needsDiscipline && !batch.discipline) {
    throw new Error("Pick a discipline for this batch first");
  }
  if (!resume) await write(KEYS.runCreatedWorkoutIds, []);

  busy = true;
  try {
    const timezone = await refreshTimezone(provider, connection);
    const tabId = await ensureTab();
    const context = {
      provider,
      connection,
      timezone,
      tabId,
      discipline: batch.discipline,
      language: await currentLanguage(),
    };

    const pending = itemsInOrder(batch).filter(isPending);
    await patchRun({
      phase: RUN_PHASE.uploading,
      batchId: batch.id,
      total: pending.length,
      index: 0,
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
    });

    const { stopped, handled } = await runPipeline(context, pending);

    // Advance the backfill only when the window was actually covered end to end. A window
    // that was stopped, hit the activity page limit, or left rows failed or unresolved, must
    // not move the marker past history nobody has looked at.
    const settled = itemsInOrder(await read(KEYS.batch));
    const complete =
      !stopped &&
      !batch.coverage?.reachedPageLimit &&
      settled.every(
        (item) => item.state === ITEM_STATE.done || item.state === ITEM_STATE.skipped,
      );
    // An open-ended sync has no end date, so what it actually covered is "everything up to
    // the moment we asked Garmin". Using that instant keeps "since the last sync" moving
    // forward; using now instead would claim the minutes the run itself took.
    const coveredTo = batch.to ?? new Date(batch.createdAt).toISOString();
    if (complete && coveredTo) await write(KEYS.syncedThrough, coveredTo);

    await patchRun({
      phase: RUN_PHASE.done,
      index: handled,
      currentActivityId: null,
      finishedAt: Date.now(),
      windowComplete: complete,
      stopped,
      stopRequested: false,
    });
    return { uploaded: handled, stopped };
  } catch (raw) {
    const error = await asUserFacing(raw);
    await patchRun({
      phase: RUN_PHASE.done,
      currentActivityId: null,
      finishedAt: Date.now(),
      windowComplete: false,
      stopRequested: false,
      error: String(error?.message ?? error),
    });
    throw error;
  } finally {
    busy = false;
  }
}

/**
 * Work the pending dives with the downloads queued and the uploads in parallel.
 *
 * Each of `concurrency` workers pulls the next dive, waits its turn on a single download
 * lock, then uploads and links without holding anyone up. So Garmin still sees one request
 * at a time, spaced by the throttle, while the slow half — upload, day matching, workout
 * creation, association — overlaps across dives. Memory stays bounded because a FIT only
 * exists between its download and its upload, and at most `concurrency` of those overlap.
 *
 * Order is not preserved and does not need to be: dives are independent, and the one rule
 * that spans them (a workout this run created is not a pre-existing workout for a later
 * dive) is enforced through storage, which serialises.
 */
async function runPipeline(context, pending) {
  const queue = pending.slice();
  let stopped = false;
  let handled = 0;
  // Set when a failure applies to every remaining dive rather than just this one — a
  // revoked key, say. The other workers see it and stand down instead of running on
  // detached while the run has already been decided.
  let fatal = null;
  let downloads = Promise.resolve();

  /** Serialises Garmin downloads and spaces them, whoever asks. */
  const download = (item) => {
    const turn = downloads.then(async () => {
      const fit = await downloadFit(context, item);
      await sleep(config.sync.throttleMs);
      return fit;
    });
    downloads = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  };

  async function worker() {
    for (;;) {
      if (fatal) return;

      // Checked from storage rather than a variable in this worker: the popup sets the
      // flag, and MV3 may have evicted and restarted the worker since the run began.
      //
      // The connection is re-read too. Disconnecting clears the run record along with
      // everything else, so the stop flag alone would read as false on the next pass and
      // the loop would keep going against the key the user just revoked — held in
      // `context` for the life of the run.
      if ((await stopRequested()) || !(await read(KEYS.connection))) {
        stopped = true;
        return;
      }

      const item = queue.shift();
      if (!item) return;

      let fit;
      try {
        fit = await download(item);
      } catch (error) {
        // One activity Garmin will not hand over is that activity's problem, not the run's.
        await updateItem(item.activityId, {
          state: ITEM_STATE.failed,
          error: String(error?.message ?? error),
        });
        handled += 1;
        await patchRun({ index: handled });
        continue;
      }

      try {
        await processItem(context, item, fit);
      } catch (error) {
        // processItem swallows per-dive failures itself; anything reaching here it decided
        // affects the whole run.
        fatal = error;
        return;
      }

      handled += 1;
      await patchRun({ index: handled });
    }
  }

  await Promise.all(
    Array.from({ length: Math.max(1, config.sync.concurrency) }, () => worker()),
  );
  if (fatal) throw fatal;
  return { stopped, handled };
}

/** Whether the user has asked the current run to stop. */
async function stopRequested() {
  return Boolean((await read(KEYS.run))?.stopRequested);
}

/**
 * Ask the run to stop after the dive it is on.
 *
 * The current dive is allowed to finish rather than being torn out mid-flight: its FIT may
 * already be uploaded, and abandoning it between import and association would leave an
 * upload the server holds but nothing references.
 */
async function stopSync() {
  if (!busy) {
    await patchRun({ stopRequested: false });
    return { running: false };
  }
  await patchRun({ stopRequested: true });
  return { running: true };
}

/** A row still worth working on: kept by the user and not already finished. */
function isPending(item) {
  if (!item.selected) return false;
  return (
    item.state === ITEM_STATE.discovered ||
    item.state === ITEM_STATE.fetching ||
    item.state === ITEM_STATE.importing ||
    item.state === ITEM_STATE.imported ||
    item.state === ITEM_STATE.associating
  );
}

/**
 * One activity, end to end: FIT → import → find the day's workouts → create-and-attach or
 * hand to the review queue.
 *
 * Every outcome is written to the item, including failures, so a run never has to be
 * repeated wholesale and the popup can explain what happened per row.
 */
/**
 * Download one activity's FIT, or null when it cannot be used.
 *
 * Split from the upload so the two can be paced separately: downloads run one at a time
 * against Garmin, while the uploads they feed run concurrently. An item that already has
 * an upload id — a resumed run — needs no download at all.
 */
async function downloadFit(context, item) {
  if (item.uploadId) return null;

  await updateItem(item.activityId, { state: ITEM_STATE.fetching, error: null });
  const fit = await fetchFit({ tabId: context.tabId, activityId: item.activityId });

  const preflight = validateFitPreflight(fit.bytes.length, fit.bytes.subarray(0, 12));
  if (!preflight.valid) {
    await updateItem(item.activityId, {
      state: ITEM_STATE.failed,
      error:
        preflight.reason === "too_large"
          ? "The FIT file is larger than 8 MB"
          : "Garmin did not return a valid FIT file",
    });
    return null;
  }
  return fit;
}

async function processItem(context, item, fit) {
  // `item` is the snapshot taken when the run started, before anything was known about the
  // FIT. Depth and dive count arrive with the import and are written to storage — so every
  // write goes through `apply`, which keeps this local copy in step with what was stored.
  // Reading them off the original snapshot silently yields null, and a workout created
  // from it comes out unnamed.
  let current = item;
  const apply = async (patch) => {
    current = (await updateItem(item.activityId, patch)) ?? { ...current, ...patch };
    return current;
  };

  try {
    let uploadId = current.uploadId;
    let imported = null;

    if (!uploadId) {
      // No FIT and no upload id means the download already failed and said so.
      if (!fit) return;

      await apply({ state: ITEM_STATE.importing });
      try {
        imported = await context.provider.api.importFit(
          context.connection,
          new Blob([fit.bytes], { type: "application/octet-stream" }),
          fit.fileName,
        );
        uploadId = imported.uploadId;
        await apply({
          state: ITEM_STATE.imported,
          uploadId,
          diveCount: imported.diveCount ?? null,
          deepestDepthM: imported.deepestDepthM ?? null,
        });
      } catch (error) {
        if (!(error instanceof ProviderError) || error.status !== 409) throw error;

        // These exact bytes are already stored for this user. The 409 hands back the
        // upload id, which is the only way to recover an upload whose id we lost — an
        // unassociated upload is invisible to every read endpoint.
        const details = error.details ?? {};
        uploadId = details.uploadId ?? null;
        if (!uploadId) throw error;

        if (duplicateRoute(details.workoutId) === "already_imported") {
          return void (await apply({
            state: ITEM_STATE.done,
            uploadId,
            workoutUuid: details.workoutId,
            diveCount: details.diveCount ?? null,
            deepestDepthM: details.deepestDepthM ?? null,
            duplicate: true,
          }));
        }

        imported = details;
        await apply({
          state: ITEM_STATE.imported,
          uploadId,
          diveCount: details.diveCount ?? null,
          deepestDepthM: details.deepestDepthM ?? null,
          duplicate: true,
        });
      }
    }

    const instant =
      parseGarminUtc(current.startedAtGMT) ?? parseFitInstant(imported?.startedAt ?? null);
    if (!instant) {
      return void (await apply({
        state: ITEM_STATE.needsReview,
        error: "No start time — pick a workout by hand",
      }));
    }

    const localDate = localDateOf(instant, context.timezone);
    const candidates = await candidatesForDay(context, localDate);
    await apply({ localDate, candidates });

    if (candidates.length > 0) {
      // The day already has a workout the user planned. Attaching to the wrong one is not
      // undoable (an upload belongs to one workout for good), so this is theirs to decide.
      return void (await apply({ state: ITEM_STATE.needsReview }));
    }

    await createAndAttach(context, { ...current, uploadId, localDate, instant });
  } catch (error) {
    // A dead key fails every remaining dive identically, so stop the run rather than
    // stamping the same message onto a hundred rows.
    if (error instanceof ProviderError && error.status === 401) throw error;

    await updateItem(item.activityId, {
      state: ITEM_STATE.failed,
      error: String(error?.message ?? error),
    });
  }
}

/**
 * The day's existing depth workouts, in the athlete's timezone.
 *
 * The endpoint filters on UTC days, so its answer is a safe superset that gets re-filtered
 * locally. Workouts this run created are dropped: with one workout per activity, the
 * second dive of an empty day must not see the first dive's workout and land in review.
 */
async function candidatesForDay(context, localDate) {
  const window = localDayWindow(localDate, context.timezone);
  const listed = await context.provider.api.listCandidateWorkouts(
    context.connection,
    isoZ(window.startInclusive),
    isoZ(windowQueryEnd(window)),
  );
  const createdHere = await read(KEYS.runCreatedWorkoutIds, []);
  return candidateWorkouts(listed, localDate, context.timezone).filter(
    (workout) => !createdHere.includes(workout.uuid),
  );
}

/** Create a workout for this activity and attach the upload to it. */
async function createAndAttach(context, item) {
  await updateItem(item.activityId, { state: ITEM_STATE.associating });

  const scheduledAt = quickCreateSchedule(
    item.instant.toISOString(),
    item.localDate,
    context.timezone,
  );
  // Same name the planner would give it. Set at creation rather than by a rename after
  // association, as the web app does: everything the name needs is already known here, and
  // a backfill of a hundred dives should not cost a hundred extra requests to say so.
  const name =
    autoWorkoutName({
      deepestDepthM: item.deepestDepthM,
      diveCount: item.diveCount,
      discipline: context.discipline,
      language: context.language,
    }) ?? undefined;

  let workoutUuid;
  try {
    workoutUuid = await context.provider.api.createWorkout(
      context.connection,
      scheduledAt,
      name,
    );
  } catch (error) {
    const status = error instanceof ProviderError ? error.status : null;
    // A timeout or 5xx may have created the workout anyway. Posting again would leave a
    // duplicate behind, so the row goes to the user instead.
    return void (await updateItem(item.activityId, {
      state: ITEM_STATE.needsReview,
      error: isAmbiguousCreateFailure(status)
        ? "Could not confirm the workout was created — check and pick one"
        : String(error?.message ?? error),
    }));
  }

  await rememberCreatedWorkout(workoutUuid);
  await attach(context, item, workoutUuid, null);
}

/**
 * Associate an upload with a workout.
 * @param dominantDiscipline the target's own discipline, inherited when it has one.
 */
async function attach(context, item, workoutUuid, dominantDiscipline) {
  const choice = associationDiscipline(dominantDiscipline, context.discipline);
  if (!choice.valid) {
    return void (await updateItem(item.activityId, {
      state: ITEM_STATE.needsReview,
      error: "Pick a discipline for this dive",
    }));
  }

  await updateItem(item.activityId, { state: ITEM_STATE.associating, workoutUuid });
  try {
    await context.provider.api.associate(
      context.connection,
      item.uploadId,
      workoutUuid,
      choice.discipline,
    );
    await updateItem(item.activityId, {
      state: ITEM_STATE.done,
      workoutUuid,
      error: null,
    });
  } catch (error) {
    const status = error instanceof ProviderError ? error.status : null;
    if (status === 409) {
      // Already linked — to this workout or another. Either way it is not ours to move.
      return void (await updateItem(item.activityId, {
        state: ITEM_STATE.done,
        duplicate: true,
        error: null,
      }));
    }
    await updateItem(item.activityId, {
      state: ITEM_STATE.needsReview,
      error: String(error?.message ?? error),
    });
  }
}

/* ------------------------------------------------------------------ *
 * Review queue
 * ------------------------------------------------------------------ */

/**
 * Resolve one row the run handed back.
 * @param action "attach" (to `workoutUuid`), "create" (a new workout), or "skip".
 */
async function resolveReview({ activityId, action, workoutUuid, discipline }) {
  const batch = await read(KEYS.batch);
  const item = batch?.items?.[activityId];
  if (!item) throw new Error("That dive is no longer in the list");

  if (action === "skip") {
    return updateItem(activityId, { state: ITEM_STATE.skipped, error: null });
  }
  if (!item.uploadId) throw new Error("That dive was never uploaded");

  const connection = await requireConnection();
  const provider = getProvider(connection.providerId);
  const context = {
    provider,
    connection,
    timezone: (await read(KEYS.profile))?.timezone ?? "UTC",
    discipline: discipline ?? batch.discipline,
    language: await currentLanguage(),
  };

  if (action === "attach") {
    const target = (item.candidates ?? []).find((w) => w.uuid === workoutUuid);
    return attach(context, item, workoutUuid, target?.dominant_discipline ?? null);
  }
  if (action === "create") {
    const instant = parseGarminUtc(item.startedAtGMT) ?? new Date();
    const localDate = item.localDate ?? localDateOf(instant, context.timezone);
    return createAndAttach(context, { ...item, instant, localDate });
  }
  throw new Error(`Unknown review action: ${action}`);
}

/* ------------------------------------------------------------------ *
 * Shared helpers
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * Backfill windows
 * ------------------------------------------------------------------ */

const DAY_MS = 24 * 60 * 60 * 1000;

/** `YYYY-MM-DD` for a date input, from an ISO instant. */
function toDateInput(iso) {
  return new Date(iso).toISOString().slice(0, 10);
}

/**
 * The window to offer next: starting where the last completed one ended, or at the
 * configured history start on a first run, and `windowDays` wide — never running past
 * today, so the last window of a backfill is simply short.
 */
async function suggestedWindow() {
  const syncedThrough = await read(KEYS.syncedThrough);
  const fromMs = syncedThrough
    ? Date.parse(syncedThrough)
    : Date.parse(`${config.sync.historyStart}T00:00:00Z`);
  const toMs = Math.min(fromMs + config.sync.windowDays * DAY_MS, Date.now());

  // Compared as dates, not instants: the window the user submits is whole days, so being
  // synced through 00:00 today with a few hours elapsed is caught up, not a window.
  const from = toDateInput(fromMs);
  const to = toDateInput(Math.max(toMs, fromMs));
  return { from, to, caughtUp: to <= from };
}

/** A `YYYY-MM-DD` from a date input becomes the instant at UTC midnight. */
function atUtcMidnight(date) {
  return date ? new Date(`${date}T00:00:00Z`).toISOString() : undefined;
}

/**
 * Turn the popup's chosen mode into a window.
 *
 * - `range`      the window shown in the two date fields.
 * - `since`      a start date with no end.
 * - `lastSync`   the same, starting where the last completed sync finished. This is the
 *                one-click case: sign in, press it, get whatever is new. With nothing
 *                synced yet it falls back to the configured history start rather than
 *                walking the whole account.
 */
async function windowForMode({ mode, from, to }) {
  if (mode === "since") return { from: atUtcMidnight(from), to: undefined };
  if (mode === "lastSync") {
    const syncedThrough = await read(KEYS.syncedThrough);
    return {
      from: syncedThrough ?? atUtcMidnight(config.sync.historyStart),
      to: undefined,
    };
  }
  return { from: atUtcMidnight(from), to: atUtcMidnight(to) };
}

/**
 * A stored connection is only usable against the API that issued it.
 *
 * Keys are issued per environment, so one minted by the local or staging API is rejected by
 * production — and the rejection surfaces as the API's generic auth failure, which reads
 * like a broken key rather than a key pointed at the wrong host. A connection predating
 * this field has no environment recorded and is treated as stale rather than assumed good.
 */
function connectionIsCurrent(connection) {
  return connection?.environment === config.environment;
}

async function requireConnection() {
  const connection = await read(KEYS.connection);
  if (!connection?.apiKey) throw new Error("Connect a service first");
  if (!connectionIsCurrent(connection)) {
    await clearAccountState();
    throw new Error(
      `This connection was made against the ${connection.environment ?? "previous"} API, not ${config.environment}. Connect again.`,
    );
  }
  return connection;
}

/**
 * Forget everything tied to the connected account.
 *
 * Not just the key: an in-flight pairing, and the whole sync state. A batch's `uploadId`s
 * and created-workout ids belong to the account that produced them, and `syncedThrough` is
 * that account's backfill progress. Carrying any of it into the next connection produces
 * uploads that cannot be associated and a progress marker describing someone else's
 * history.
 */
async function clearAccountState() {
  await remove([
    KEYS.connection,
    KEYS.profile,
    KEYS.pairing,
    KEYS.batch,
    KEYS.run,
    KEYS.runCreatedWorkoutIds,
    KEYS.syncedThrough,
  ]);
}

/**
 * Translate a 401 into a reconnect.
 *
 * The service issues a long-lived key that it can revoke — reconnecting a device, or
 * deleting it from the account's device list, invalidates the old one. Holding a dead key
 * turns every later action into the API's own "Invalid API key", which tells the user
 * nothing about what to do. Dropping it puts the popup back on the connect screen.
 */
async function asUserFacing(error) {
  if (error instanceof ProviderError && error.status === 401) {
    await clearAccountState();
    return new Error(
      "That connection is no longer valid — it was revoked or replaced. Connect again.",
    );
  }
  return error;
}

/** The stored language, falling back to the browser's when nothing has been chosen. */
async function currentLanguage() {
  return (await read(KEYS.language)) ?? resolveLanguage(chrome.i18n?.getUILanguage?.());
}

/** The athlete's timezone decides every day bucket, so it is read fresh per run. */
async function refreshTimezone(provider, connection) {
  const profile = await provider.api.getProfile(connection);
  await write(KEYS.profile, { timezone: profile.timezone, fetchedAt: Date.now() });
  return profile.timezone;
}

/** Pick the run back up after the worker was evicted mid-upload. */
async function resumeIfInterrupted() {
  if (busy) return;
  const run = await read(KEYS.run);
  if (run?.phase !== RUN_PHASE.uploading) return;
  // A run the user stopped must not come back to life on the next alarm.
  if (run.stopRequested) {
    await patchRun({ phase: RUN_PHASE.done, stopped: true, stopRequested: false });
    return;
  }
  try {
    await startUpload({ resume: true });
  } catch {
    // A resume that cannot start (no tab, no connection) leaves the run where it was; the
    // popup shows it and the user can retry.
  }
}

/* ------------------------------------------------------------------ *
 * Lifecycle + message bridge
 * ------------------------------------------------------------------ */

chrome.runtime.onStartup.addListener(() => {
  void resumeIfInterrupted();
  void pollPairing();
});
chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create("keepalive", { periodInMinutes: 1 });
});
chrome.alarms.onAlarm.addListener(() => {
  void resumeIfInterrupted();
  void pollPairing();
});

const handlers = {
  GET_STATE: async () => ({
    ...(await readAll()),
    // A connection from another environment is shown as no connection at all, so the popup
    // offers Connect instead of a Sync button that can only ever 401.
    connection: connectionIsCurrent(await read(KEYS.connection))
      ? await read(KEYS.connection)
      : null,
    suggestedWindow: await suggestedWindow(),
    windowDays: config.sync.windowDays,
    historyStart: config.sync.historyStart,
    language: await currentLanguage(),
    languages: LANGUAGES,
    providers: PROVIDERS.map(({ id, name, status, capabilities }) => ({
      id,
      name,
      status,
      capabilities,
    })),
  }),
  START_PAIRING: (message) => startPairing(message.providerId),
  CANCEL_PAIRING: () => remove(KEYS.pairing),
  DISCONNECT: async () => {
    // Stop first: a run mid-flight would otherwise keep using the key we are about to
    // drop, and write its results into a batch that no longer belongs to anyone.
    await stopSync();
    await clearAccountState();
    return { signedIn: false };
  },
  STOP_SYNC: () => stopSync(),
  SET_LANGUAGE: async (message) => {
    await write(KEYS.language, resolveLanguage(message.language));
    return await currentLanguage();
  },
  DISCOVER: async (message) => {
    const mode = message.mode ?? "range";
    return discover({ mode, ...(await windowForMode({ ...message, mode })) });
  },
  SET_SELECTION: async (message) =>
    updateItem(message.activityId, { selected: message.selected }),
  SET_DISCIPLINE: async (message) => {
    const batch = await read(KEYS.batch);
    if (!batch) return null;
    batch.discipline = message.discipline;
    await write(KEYS.batch, batch);
    return batch.discipline;
  },
  START_UPLOAD: () => startUpload(),
  RESOLVE_REVIEW: (message) => resolveReview(message),
  RESET: async () => {
    await remove([KEYS.batch, KEYS.run, KEYS.runCreatedWorkoutIds]);
    return true;
  },
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) return false;

  handler(message)
    .then((data) => sendResponse({ ok: true, data }))
    // Every path out of the worker passes through here, so a revoked key is turned into a
    // reconnect exactly once rather than at each call site that happens to remember.
    .catch(async (raw) => {
      const error = await asUserFacing(raw);
      sendResponse({ ok: false, error: String(error?.message ?? error) });
    });
  return true; // keep the channel open for the async reply
});
