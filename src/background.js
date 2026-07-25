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
async function discover({ from, to }) {
  const connection = await requireConnection();
  const provider = getProvider(connection.providerId);

  await patchRun({ phase: RUN_PHASE.discovering, error: null });
  try {
    const timezone = await refreshTimezone(provider, connection);
    const tabId = await ensureTab();
    const { dives, scanned, reachedPageLimit } = await listDives({ tabId, from, to });

    // Both ways this list can be incomplete are recorded and shown. A truncated list that
    // looks complete is worse than a smaller window: the user would believe a stretch of
    // history was synced when part of it was never even seen.
    const overCap = dives.length > config.sync.maxDivesPerRun;
    const kept = overCap ? dives.slice(0, config.sync.maxDivesPerRun) : dives;

    const items = {};
    const order = [];
    for (const dive of kept) {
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
      from: from ?? null,
      to: to ?? null,
      discipline: null,
      order,
      items,
      coverage: {
        found: dives.length,
        kept: kept.length,
        scanned,
        overCap,
        reachedPageLimit,
      },
    });
    await patchRun({
      phase: RUN_PHASE.reviewing,
      total: order.length,
      index: 0,
      error: null,
    });
    return { found: dives.length, kept: kept.length, overCap, reachedPageLimit };
  } catch (error) {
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

    for (const [index, item] of pending.entries()) {
      await patchRun({ index, currentActivityId: item.activityId });
      await processItem(context, item);
      if (index < pending.length - 1) await sleep(config.sync.throttleMs);
    }

    // Advance the backfill only when the window was actually covered end to end. A window
    // that hit a cap or a page limit, or that left rows failed or unresolved, must not move
    // the marker past history nobody has looked at.
    const settled = itemsInOrder(await read(KEYS.batch));
    const complete =
      !batch.coverage?.overCap &&
      !batch.coverage?.reachedPageLimit &&
      settled.every(
        (item) => item.state === ITEM_STATE.done || item.state === ITEM_STATE.skipped,
      );
    if (complete && batch.to) await write(KEYS.syncedThrough, batch.to);

    await patchRun({
      phase: RUN_PHASE.done,
      index: pending.length,
      currentActivityId: null,
      finishedAt: Date.now(),
      windowComplete: complete,
    });
    return { uploaded: pending.length };
  } finally {
    busy = false;
  }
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
async function processItem(context, item) {
  try {
    let uploadId = item.uploadId;
    let imported = null;

    if (!uploadId) {
      await updateItem(item.activityId, { state: ITEM_STATE.fetching, error: null });
      const fit = await fetchFit({ tabId: context.tabId, activityId: item.activityId });

      const preflight = validateFitPreflight(fit.bytes.length, fit.bytes.subarray(0, 12));
      if (!preflight.valid) {
        return void (await updateItem(item.activityId, {
          state: ITEM_STATE.failed,
          error:
            preflight.reason === "too_large"
              ? "The FIT file is larger than 8 MB"
              : "Garmin did not return a valid FIT file",
        }));
      }

      await updateItem(item.activityId, { state: ITEM_STATE.importing });
      try {
        imported = await context.provider.api.importFit(
          context.connection,
          new Blob([fit.bytes], { type: "application/octet-stream" }),
          fit.fileName,
        );
        uploadId = imported.uploadId;
        await updateItem(item.activityId, {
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
          return void (await updateItem(item.activityId, {
            state: ITEM_STATE.done,
            uploadId,
            workoutUuid: details.workoutId,
            diveCount: details.diveCount ?? null,
            deepestDepthM: details.deepestDepthM ?? null,
            duplicate: true,
          }));
        }

        imported = details;
        await updateItem(item.activityId, {
          state: ITEM_STATE.imported,
          uploadId,
          diveCount: details.diveCount ?? null,
          deepestDepthM: details.deepestDepthM ?? null,
          duplicate: true,
        });
      }
    }

    const instant =
      parseGarminUtc(item.startedAtGMT) ?? parseFitInstant(imported?.startedAt ?? null);
    if (!instant) {
      return void (await updateItem(item.activityId, {
        state: ITEM_STATE.needsReview,
        error: "No start time — pick a workout by hand",
      }));
    }

    const localDate = localDateOf(instant, context.timezone);
    const candidates = await candidatesForDay(context, localDate);
    await updateItem(item.activityId, { localDate, candidates });

    if (candidates.length > 0) {
      // The day already has a workout the user planned. Attaching to the wrong one is not
      // undoable (an upload belongs to one workout for good), so this is theirs to decide.
      return void (await updateItem(item.activityId, { state: ITEM_STATE.needsReview }));
    }

    await createAndAttach(context, { ...item, uploadId, localDate, instant });
  } catch (error) {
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
  const name =
    item.deepestDepthM != null ? `Depth ${Math.round(item.deepestDepthM)}m` : undefined;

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
function windowBoundsFrom({ from, to }) {
  return {
    from: from ? new Date(`${from}T00:00:00Z`).toISOString() : undefined,
    to: to ? new Date(`${to}T00:00:00Z`).toISOString() : undefined,
  };
}

async function requireConnection() {
  const connection = await read(KEYS.connection);
  if (!connection?.apiKey) throw new Error("Connect a service first");
  return connection;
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
    suggestedWindow: await suggestedWindow(),
    windowDays: config.sync.windowDays,
    maxDivesPerRun: config.sync.maxDivesPerRun,
    providers: PROVIDERS.map(({ id, name, status, capabilities }) => ({
      id,
      name,
      status,
      capabilities,
    })),
  }),
  START_PAIRING: (message) => startPairing(message.providerId),
  CANCEL_PAIRING: () => remove(KEYS.pairing),
  DISCONNECT: () => remove([KEYS.connection, KEYS.profile]),
  DISCOVER: (message) => discover(windowBoundsFrom(message)),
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
    .catch((error) => sendResponse({ ok: false, error: String(error?.message ?? error) }));
  return true; // keep the channel open for the async reply
});
