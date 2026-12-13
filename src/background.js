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
  acquireRun,
  beginRun,
  itemsInOrder,
  markPairingExpired,
  onChange,
  patchRun,
  read,
  releaseRun,
  rememberCreatedWorkout,
  remove,
  renewRun,
  searchSourceOf,
  setDiscipline,
  syncedThroughKey,
  updateItem,
  write,
  readAll,
} from "./lib/storage.js";
import { LEASE_RENEW_MS, leaseState } from "./lib/run-lease.js";
import {
  itemIsPending,
  nextSyncedThrough,
  visibleCandidates,
  windowIsComplete,
} from "./lib/run-progress.js";
import {
  DEFAULT_DISCIPLINE,
  associationDiscipline,
  candidateWorkouts,
  depthDisciplineOf,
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
import { isFreediverAppFit } from "./lib/freediver-app-fit.js";
import {
  POOL_DISCIPLINES,
  appHintsFrom,
  initialPoolTag,
  isDisciplineRequired,
  poolImportOptions,
} from "./lib/pool-session.js";
import { PROVIDERS, getProvider } from "./providers/provider.js";
import { ensureTab, fetchFit, listDives, parseGarminUtc } from "./sources/garmin.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Which worker generation this is. Diagnostics only — nothing branches on it, because a
 * lease from another generation is not automatically dead (an extension update can have
 * two alive for a moment) and the heartbeat already answers that question properly. It is
 * here so a dump of storage says which worker wrote what.
 */
const WORKER_ID = crypto.randomUUID();

/**
 * Whether a search is running in *this* worker. See `resumeIfInterrupted` for why worker-
 * local is the honest answer for a search and was the wrong one for a run.
 */
let searching = false;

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
    // The poll credential, returned once. Kept in storage rather than worker memory so an
    // evicted worker's alarm-started loop can carry on polling the same pairing.
    pollToken: pairing.pollToken,
    expiresAt: pairing.expiresAt,
    // Composed by the API that issued the code, so it points at that environment's web app.
    redirectUrl: pairing.redirectUrl,
    // Which API this came from — see `pairingIsCurrent`. Without it, switching ENVIRONMENT
    // left the previous host's approval URL on screen behind a live-looking button.
    environment: config.environment,
  });
  void pollPairing();
  return pairing;
}

/**
 * At most one polling loop per worker.
 *
 * Worker-local state is the right shape here, unlike the run's ownership: the loop *is* an
 * object in this worker's memory, so a guard with exactly that lifetime describes it
 * truthfully. If the worker is evicted the loop dies and the flag dies with it, and the
 * service alarm starts a fresh one — which is the intended recovery, not a leak.
 *
 * Without it the loop had three starters (pairing, startup, and every alarm tick) and no
 * arbiter, so a code left unapproved accumulated one concurrent loop per minute, each
 * polling every two seconds.
 */
let polling = null;

function pollPairing() {
  if (polling) return polling;
  polling = pollPairingLoop().finally(() => {
    polling = null;
  });
  return polling;
}

/**
 * Poll until the user approves, the code expires, or pairing is cancelled.
 *
 * The successful read is one-shot on the server — the link code is cleared the moment the
 * key is handed over — so the key is persisted before anything else happens, and the
 * pairing record is only dropped afterwards.
 */
async function pollPairingLoop() {
  for (;;) {
    const pairing = await read(KEYS.pairing);
    if (!pairing || pairing.expired) return;
    // A pairing stored before the device-link flow has no token and can never be served;
    // retire it so the popup offers a new link instead of polling a dead code.
    if (Date.now() > pairing.expiresAt || !pairing.pollToken) {
      await markPairingExpired(pairing.linkCode);
      return;
    }

    const provider = getProvider(pairing.providerId);
    try {
      const result = await provider.auth.poll(pairing.pollToken);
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
      // A 404 here means the pairing was consumed or reaped (or the token expired); anything
      // else is transient. It is
      // marked against the code this loop was polling, not against whatever is in storage
      // now — by the time a 404 comes back the user may already be looking at a new code.
      if (error instanceof ProviderError && error.status === 404) {
        // Stop only if that really was the code on screen. `markPairingExpired` says so by
        // returning what it wrote: a 404 for a code "Start over" has already replaced is
        // just the previous round retiring, and the loop must carry on to the new one —
        // there is only one loop, so returning here would leave the fresh code unpolled.
        if (await markPairingExpired(pairing.linkCode)) return;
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
async function discover({ mode, source, from, to }) {
  // Refuse while a run is genuinely in flight: a new search wipes the batch the run is
  // writing into, leaving it patching items that no longer exist. A phase left at
  // `uploading` by a worker that no longer exists must not block searching forever, though,
  // so the lease decides — and starting a new search is a deliberate abandonment of the old
  // window, which the removal below carries out.
  const active = await read(KEYS.run);
  if (
    active?.phase === RUN_PHASE.uploading &&
    leaseState(active.lease, { token: null, now: Date.now() }) === "held"
  ) {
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

  // `beginRun`, not `patchRun`: the record was just deleted a line above, and patching no
  // longer creates. This is the one place a run is brought into being from nothing.
  await beginRun({ phase: RUN_PHASE.discovering, error: null });
  searching = true;
  try {
    const timezone = await refreshTimezone(provider, connection);
    const tabId = await ensureTab();
    const { dives, scanned, reachedPageLimit, undated } = await listDives({
      tabId,
      from,
      to,
      source,
    });

    // Every dive the window holds is kept. The one way this list can still be incomplete is
    // the activity walk running out of pages, which is recorded and shown — a truncated list
    // that looks complete is worse than a smaller window, because the user would believe a
    // stretch of history was synced when part of it was never even seen.
    const items = {};
    const order = [];
    for (const dive of dives) {
      order.push(dive.activityId);
      const pool = dive.kind === "pool";
      // A Freediver app session: its discipline and planned workout as Garmin's detail
      // shows them. The server reads both from the file; this is only what to display, and
      // whether to ask for a discipline before the upload.
      const hints = pool ? appHintsFrom(dive.measurements) : null;
      const poolTag = pool ? initialPoolTag(hints) : null;
      items[dive.activityId] = {
        activityId: dive.activityId,
        name: dive.name,
        typeKey: dive.typeKey,
        kind: pool ? "pool" : "depth",
        planned: hints?.planned ?? false,
        startedAtGMT: dive.startedAtGMT ?? null,
        startedAtLocal: dive.startedAtLocal ?? null,
        localDate: dive.startedAt ? localDateOf(dive.startedAt, timezone) : null,
        selected: true,
        // Every session arrives tagged, so an upload is never blocked on a question: CWTB for
        // a dive, and for a pool session what the app recorded, else the plan, else DYNB. The
        // row says so plainly, which is a better starting point than an empty picker.
        discipline: pool ? poolTag.discipline : DEFAULT_DISCIPLINE,
        disciplineSource: pool ? poolTag.disciplineSource : null,
        state: ITEM_STATE.discovered,
        uploadId: null,
        workoutUuid: null,
        diveCount: null,
        deepestDepthM: null,
        candidates: [],
        error: null,
      };
    }

    // Cancelling (or disconnecting, or starting another search) during the walk removes the
    // run record. Writing the results anyway would put back a batch the user discarded —
    // and worse, an empty one would move the backfill marker over a window they cancelled.
    // Nothing here is worth keeping if nobody is waiting for it.
    if ((await read(KEYS.run))?.phase !== RUN_PHASE.discovering) {
      return { found: dives.length, reachedPageLimit, cancelled: true };
    }

    const batch = {
      id: `${Date.now()}`,
      createdAt: Date.now(),
      mode,
      // Which marker a complete window may move — see advanceSyncedThrough.
      source,
      from: from ?? null,
      to: to ?? null,
      order,
      items,
      coverage: {
        found: dives.length,
        scanned,
        reachedPageLimit,
        undated: undated ?? 0,
      },
    };
    await write(KEYS.batch, batch);
    // A window with no dives in it is covered by definition — there was nothing to upload
    // and nothing to decide. Only `startUpload` could move the marker before, and it cannot
    // run with an empty batch, so a quiet stretch of history blocked the backfill at it
    // permanently. Going to `done` rather than `reviewing` also gives the user a screen that
    // says so, instead of an empty list under a disabled button.
    const empty = order.length === 0 && !reachedPageLimit;
    if (empty) await advanceSyncedThrough(batch);

    await patchRun({
      phase: empty ? RUN_PHASE.done : RUN_PHASE.reviewing,
      total: order.length,
      index: 0,
      finishedAt: empty ? Date.now() : null,
      windowComplete: empty,
      stopped: false,
      error: null,
    });
    return { found: dives.length, reachedPageLimit };
  } catch (raw) {
    // Patch first, translate second: `asUserFacing` deletes the run along with the rest of
    // the account on a revoked key, and patching after that wrote the deleted record back.
    await patchRun({ phase: RUN_PHASE.idle, error: String(raw?.message ?? raw) });
    throw await asUserFacing(raw);
  } finally {
    searching = false;
  }
}

/* ------------------------------------------------------------------ *
 * Upload run
 * ------------------------------------------------------------------ */

/**
 * Start uploading the kept rows. `resume` keeps the ids this run already created.
 *
 * The order matters. Everything that can cheaply refuse happens first, then the run is
 * claimed in one atomic step, and only then the slow setup. The claim used to be a boolean
 * set three awaits after it was tested, which is a wide enough gap for two upload messages
 * to both get through — and the first pipeline to finish would then clear the flag for the
 * one still running.
 */
async function startUpload({ resume = false } = {}) {
  const batch = await read(KEYS.batch);
  if (!batch) throw new Error("Nothing to upload — find dives first");

  const connection = await requireConnection();
  const provider = getProvider(connection.providerId);

  const pending = itemsInOrder(batch).filter(itemIsPending);
  const token = crypto.randomUUID();
  const claimed = await acquireRun(token, WORKER_ID, {
    phase: RUN_PHASE.uploading,
    total: pending.length,
    index: 0,
    startedAt: Date.now(),
    finishedAt: null,
    stopped: false,
    stopRequested: false,
    windowComplete: false,
    error: null,
  });
  if (!claimed) return { alreadyRunning: true };

  if (!resume) await write(KEYS.runCreatedWorkoutIds, []);

  // The heartbeat is not only how other workers know this one is alive: it is a storage
  // write every fifteen seconds, which is also what stops MV3 idling the worker out from
  // under a long run.
  const heartbeat = setInterval(() => void renewRun(token), LEASE_RENEW_MS);

  try {
    const timezone = await refreshTimezone(provider, connection);
    const tabId = await ensureTab();
    const context = {
      provider,
      connection,
      timezone,
      tabId,
      runToken: token,
      language: await currentLanguage(),
    };

    const { stopped, handled } = await runPipeline(context, pending);

    // Advance the backfill only when the window was covered end to end — where "covered"
    // means every row was disposed of, including the ones the user unticked. See
    // run-progress.js for what the marker is actually claiming.
    const complete = windowIsComplete(itemsInOrder(await read(KEYS.batch)), {
      stopped,
      reachedPageLimit: batch.coverage?.reachedPageLimit,
    });
    if (complete) await advanceSyncedThrough(batch);

    await patchRun({
      phase: RUN_PHASE.done,
      index: handled,
      finishedAt: Date.now(),
      windowComplete: complete,
      stopped,
      stopRequested: false,
    });
    return { uploaded: handled, stopped };
  } catch (raw) {
    // Patch first, translate second. `asUserFacing` deletes the whole account on a revoked
    // key — including this run — and patching afterwards wrote the deleted record back.
    await patchRun({
      phase: RUN_PHASE.done,
      finishedAt: Date.now(),
      windowComplete: false,
      stopRequested: false,
      error: String(raw?.message ?? raw),
    });
    throw await asUserFacing(raw);
  } finally {
    clearInterval(heartbeat);
    await releaseRun(token);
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

  /**
   * Serialises Garmin downloads and spaces them, whoever asks.
   *
   * Two promises, deliberately: the caller gets the FIT the moment it lands, while the
   * *lock* moves on only after the throttle. Returning one promise that resolved after the
   * sleep made every worker wait out the pause holding a file it could already have been
   * uploading — with five of them the whole pipeline degenerated to one dive per
   * download-plus-throttle, which is the serial behaviour the concurrency exists to escape.
   *
   * A failed download still pays the throttle. A Garmin that is refusing should be backed
   * off from, not hammered at the rate its own errors come back.
   */
  const download = (item) => {
    // An item with an upload id already needs no bytes, so it must not queue behind the
    // downloads or pay the pause — a resumed run of a hundred imported dives would
    // otherwise spend eighty seconds waiting for files it is not going to fetch.
    if (!needsDownload(item)) return Promise.resolve(null);

    const fit = downloads.then(() => downloadFit(context, item));
    downloads = fit.then(
      () => sleep(config.sync.throttleMs),
      () => sleep(config.sync.throttleMs),
    );
    return fit;
  };

  async function worker() {
    for (;;) {
      if (fatal) return;

      // Everything that can call this run off is asked at once, from storage rather than
      // from this worker's memory: the popup sets the stop flag, MV3 may have evicted and
      // restarted the worker since the run began, and disconnecting removes both the run
      // record and the key that `context` is still holding.
      if (!(await runShouldContinue(context.runToken))) {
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

/**
 * Whether this run still has any business doing the next dive.
 *
 * Three ways it does not, all read together because they all mean the same thing to a
 * worker: the user asked it to stop, the run record is gone (disconnect, reset), or this
 * attempt no longer holds the lease — it stalled past the TTL and something else took over.
 *
 * A dispossessed worker stands down within one dive. The dive it is on may still finish and
 * write its result, which is safe: those writes are per-item facts (an upload id, a workout
 * uuid) that are true regardless of who recorded them, and `processItem` reads them before
 * doing anything that could duplicate.
 */
async function runShouldContinue(token) {
  const [run, connection] = await Promise.all([read(KEYS.run), read(KEYS.connection)]);
  if (!run || run.stopRequested || !connection) return false;
  return leaseState(run.lease, { token, now: Date.now() }) === "mine";
}

/**
 * Ask the run to stop after the dive it is on.
 *
 * The current dive is allowed to finish rather than being torn out mid-flight: its FIT may
 * already be uploaded, and abandoning it between import and association would leave an
 * upload the server holds but nothing references.
 *
 * This used to ask a worker-local boolean whether anything was running, and on "no" — which
 * is what an evicted worker always answers — it *cleared* `stopRequested`. That is the one
 * flag the resume path checks before bringing a run back, so pressing Stop after an eviction
 * did not merely fail: it guaranteed the run would start again on the next alarm.
 */
async function stopSync() {
  const run = await read(KEYS.run);
  // Nothing to stop. Say so and write nothing — a write here is what caused the bug above.
  if (!run || run.phase !== RUN_PHASE.uploading) return { running: false };

  const state = leaseState(run.lease, { token: null, now: Date.now() });
  if (state === "held") {
    // Someone is working. The flag is the instruction; the pipeline checks it each dive.
    await patchRun({ stopRequested: true });
    return { running: true };
  }

  // The run is recorded as uploading but its holder is gone, so nobody will ever read the
  // flag. Finish it here instead, or the popup waits forever on a worker that is not coming
  // back — and the alarm would otherwise resume a run the user has just stopped.
  await patchRun({
    phase: RUN_PHASE.done,
    stopped: true,
    stopRequested: false,
    finishedAt: Date.now(),
    lease: null,
  });
  return { running: false };
}

/**
 * Put the failed rows back in the queue and run again.
 *
 * A failure used to be terminal: `itemIsPending` excludes `failed`, and the finished screen
 * only offered rows still in `discovered`. So one dropped connection on one activity failed
 * that dive for good — and because a failed row also blocks the window from completing, it
 * pinned the backfill marker behind it permanently.
 *
 * An explicit action rather than simply treating `failed` as pending: that would retry on
 * every resume tick, and an activity Garmin genuinely will not hand over would be attempted
 * forever. Retrying is the user saying they think the cause has passed.
 *
 * The upload id survives the reset. A dive that failed *after* its FIT was accepted does not
 * need the bytes again — `processItem` sees the id and goes straight to matching.
 */
async function retryFailed() {
  const batch = await read(KEYS.batch);
  const failed = itemsInOrder(batch).filter(
    (item) => item.selected && item.state === ITEM_STATE.failed,
  );
  if (failed.length === 0) return { retried: 0 };

  for (const item of failed) {
    // Back to `discovered` rather than a new state: it already means "queued", every
    // predicate already accepts it, and the popup already knows how to label it.
    await updateItem(item.activityId, { state: ITEM_STATE.discovered, error: null });
  }

  // `resume` is load-bearing. Without it the ids of workouts this run created are wiped, and
  // a retried dive's day-mates stop being hidden — so it would attach to the workout an
  // earlier dive of the same day created instead of getting its own.
  return startUpload({ resume: true });
}

/**
 * Move the backfill marker to the end of a window that was covered in full.
 *
 * Shared by the two places a window can complete: a run finishing every row, and a search
 * that found nothing at all — an empty window is covered by definition, and having no way
 * to say so made it impossible to backfill across a quiet stretch of history.
 */
async function advanceSyncedThrough(batch) {
  // Each source has its own marker: a window searched for one source was never searched for
  // the other. A batch from before sources existed was a dive search.
  const key = syncedThroughKey(batch.source);
  const next = nextSyncedThrough(await read(key), batch);
  if (next) await write(key, next);
  return next;
}

/**
 * Ask the run to stop, then wait for whoever is running it to actually let go.
 *
 * Separate from `stopSync` because the two want opposite things. The Stop button wants to
 * return at once and let the popup show "stopping"; tearing the account down wants to know
 * the run is *finished*, because until it is, the pipeline is still holding the key in its
 * `context` and still writing results into a batch that is about to be deleted.
 *
 * Waiting is done by polling storage rather than awaiting a promise, for the reason
 * everything else here reads from storage: the run may be owned by a worker generation this
 * one never met, where no such promise exists.
 *
 * Best effort, deliberately. On timeout it proceeds anyway — the user asked to disconnect
 * and must not be refused because a download is wedged. What covers the gap is
 * `runShouldContinue`, which the pipeline consults before every dive and which sees the
 * cleared connection.
 */
async function drainRun({ timeoutMs = 15_000, pollMs = 250 } = {}) {
  await stopSync();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await read(KEYS.run);
    if (!run || leaseState(run.lease, { token: null, now: Date.now() }) !== "held") return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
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
/**
 * Whether this item still needs bytes from Garmin.
 *
 * Mirrored by `downloadFit`'s own guard below. The duplication is deliberate and the two
 * are not the same decision: this one is about pacing — whether to take the download lock
 * and pay the throttle at all — and it has to be answerable without doing any work. The
 * other is about correctness, and belongs next to the fetch it guards.
 */
function needsDownload(item) {
  // A pool session is associated in the same request that uploads it, so a retry always
  // re-sends the bytes — the server resumes a stored, unassociated upload from them.
  return item.kind === "pool" || !item.uploadId;
}

async function downloadFit(context, item) {
  if (!needsDownload(item)) return null;

  await updateItem(item.activityId, { state: ITEM_STATE.fetching, error: null });
  const fit = await fetchFit({ tabId: context.tabId, activityId: item.activityId });

  const preflight = validateFitPreflight(fit.bytes.length, fit.bytes.subarray(0, 12));
  if (!preflight.valid) {
    await updateItem(item.activityId, {
      state: ITEM_STATE.failed,
      error:
        preflight.reason === "too_large"
          ? "The FIT file is larger than 30 MB"
          : "Garmin did not return a valid FIT file",
    });
    return null;
  }
  return fit;
}

async function processItem(context, item, fit) {
  if (item.kind === "pool") return processPoolItem(context, item, fit);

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

    // A workout already exists for this dive, so the only step still outstanding is the
    // link. Without this, a run resuming an item that died between creating its workout and
    // associating it would look for the day's candidates, find none — `candidatesForDay`
    // filters out everything this run created, including this dive's own workout — and
    // create a second one, orphaning the first. Nothing may ever create a workout for a
    // dive that has one.
    if (current.workoutUuid) {
      await attach(context, { ...current, uploadId }, current.workoutUuid, dominantOf(
        (current.candidates ?? []).find((w) => w.uuid === current.workoutUuid),
      ));
      return;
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
    // `keepUuid` is always null here — the branch above returns whenever this dive has a
    // workout. It is passed anyway so `candidatesForDay` states the rule at both of its
    // call sites rather than depending on this one having checked first.
    const candidates = await candidatesForDay(context, localDate, {
      keepUuid: current.workoutUuid ?? null,
    });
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
 * One Freediver app session: check the bytes, then upload and associate in one request.
 *
 * Nothing of the depth path applies. The server picks the target — the planned workout the
 * file names when the athlete owns it, else a new pool workout keyed by the upload id — and
 * reads the discipline from the file, the plan, or the one the user picked here
 * (dive-import, *Associate on the fly*). A retry converges on the same workout.
 */
async function processPoolItem(context, item, fit) {
  try {
    // No FIT means the download already failed and said so.
    if (!fit) return;

    // The detail's Connect IQ data made this a candidate; only the file can make it an app
    // session. Anything else stays in Garmin — it was never the user's freediving.
    if (!isFreediverAppFit(fit.bytes)) {
      return void (await updateItem(item.activityId, {
        state: ITEM_STATE.skipped,
        error: "Not a Freediver app session — it was not uploaded",
      }));
    }

    await updateItem(item.activityId, { state: ITEM_STATE.importing, error: null });
    let result;
    try {
      result = await context.provider.api.importFit(
        context.connection,
        new Blob([fit.bytes], { type: "application/octet-stream" }),
        fit.fileName,
        poolImportOptions(item),
      );
    } catch (error) {
      if (error instanceof ProviderError && error.status === 409) {
        // With createWorkout an unassociated duplicate resumes instead of answering 409, so a
        // 409 here is an upload already on a workout: done, wherever it is.
        const details = error.details ?? {};
        return void (await updateItem(item.activityId, {
          state: ITEM_STATE.done,
          duplicate: true,
          uploadId: details.uploadId ?? null,
          workoutUuid: details.workoutId ?? null,
          diveCount: details.diveCount ?? null,
          error: null,
        }));
      }
      if (isDisciplineRequired(error)) {
        // Stored but not linked: neither the file nor a plan said what was trained. The
        // review card asks, and its answer re-sends the bytes with the discipline.
        return void (await updateItem(item.activityId, {
          state: ITEM_STATE.needsReview,
          uploadId: error.details?.uploadId ?? null,
          error: "Pick a discipline for this session",
        }));
      }
      throw error;
    }

    await updateItem(item.activityId, {
      state: ITEM_STATE.done,
      uploadId: result?.uploadId ?? null,
      workoutUuid: result?.workoutUUID ?? null,
      diveCount: result?.diveCount ?? null,
      discipline: item.discipline ?? result?.discipline ?? null,
      // 202: the laps, heart rate and sensor data land shortly after, server-side.
      associationPending: Boolean(result?.associationPending),
      error: null,
    });
  } catch (error) {
    // Same rule as the depth path: a dead key fails everything, so it stops the run.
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
 *
 * `keepUuid` is the exception that exclusion was never meant to cover — a dive's *own*
 * workout. Hiding it from the dive that created it is what turned a stalled association
 * into a duplicate workout, and on the review screen it left a row whose only offered
 * action was "New workout" when the right one was to link the workout already there.
 */
async function candidatesForDay(context, localDate, { keepUuid = null } = {}) {
  const window = localDayWindow(localDate, context.timezone);
  const listed = await context.provider.api.listCandidateWorkouts(
    context.connection,
    isoZ(window.startInclusive),
    isoZ(windowQueryEnd(window)),
  );
  const createdHere = await read(KEYS.runCreatedWorkoutIds, []);
  return visibleCandidates(
    candidateWorkouts(listed, localDate, context.timezone),
    createdHere,
    keepUuid,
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
      discipline: item.discipline,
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

  // Written to the item before anything else, and before `rememberCreatedWorkout`, because
  // the two protect different things: that list stops *other* dives treating this workout
  // as pre-existing, while this field is the only thing stopping *this* dive from creating
  // a second one. Losing it is the failure that duplicates.
  //
  // A window one storage write wide remains, between the POST returning and this landing.
  // Closing it needs an idempotency key the API does not offer; what it costs is a single
  // empty workout the user can delete — the same outcome `isAmbiguousCreateFailure` already
  // accepts for a create that may or may not have happened.
  await updateItem(item.activityId, { workoutUuid });
  await rememberCreatedWorkout(workoutUuid);
  await attach(context, item, workoutUuid, null);
}

/**
 * A candidate workout's own discipline, but only when it is one a dive can inherit.
 *
 * `associationDiscipline` reads *any* non-null dominant as "the workout already knows what
 * it is, send nothing and let the server inherit" — so a workout whose dominant is a pool
 * or static discipline would silently drop the depth discipline the user picked for the
 * batch. `depthDisciplineOf` is what the web app normalises with at the same point, and it
 * is why this must happen here rather than in `candidateWorkouts`, which is the ported copy
 * that has to stay identical to the planner's.
 */
function dominantOf(candidate) {
  return depthDisciplineOf(candidate?.dominant_discipline ?? null);
}

/**
 * Associate an upload with a workout.
 * @param dominantDiscipline the target's own discipline, inherited when it has one.
 */
async function attach(context, item, workoutUuid, dominantDiscipline) {
  const choice = associationDiscipline(dominantDiscipline, item.discipline);
  if (!choice.valid) {
    return void (await updateItem(item.activityId, {
      state: ITEM_STATE.needsReview,
      error: "Pick a discipline for this dive",
    }));
  }

  // `workoutUuid` is not written here. It is a record that a workout exists for this dive,
  // and until the association comes back the only thing known is which workout was *tried*.
  // `createAndAttach` has already recorded the one it created, which is the case where the
  // claim is true.
  await updateItem(item.activityId, { state: ITEM_STATE.associating });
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
      // Already linked — and not necessarily to the workout just tried. An upload belongs to
      // one workout for good, so this is a statement about the server's record rather than
      // ours: take the uuid if the error carries one, otherwise keep whatever was already
      // known and record no guess.
      return void (await updateItem(item.activityId, {
        state: ITEM_STATE.done,
        duplicate: true,
        workoutUuid: error.details?.workoutId ?? item.workoutUuid ?? null,
        error: null,
      }));
    }
    // The uuid is left as it was: if a workout was created for this dive, the review row
    // needs it to offer re-linking instead of creating another.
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
 * @param action "attach" (to `workoutUuid`), "create" (a new workout), "skip", or "pool"
 *   (a Freediver app session, re-sent with the pool `discipline` the user picked).
 */
async function resolveReview({ activityId, action, workoutUuid, discipline }) {
  const batch = await read(KEYS.batch);
  const item = batch?.items?.[activityId];
  if (!item) throw new Error("That dive is no longer in the list");

  if (action === "skip") {
    return updateItem(activityId, { state: ITEM_STATE.skipped, error: null });
  }
  if (action === "pool") {
    if (item.kind !== "pool") throw new Error("That session is not a Freediver app session");
    if (!POOL_DISCIPLINES.includes(discipline)) throw new Error("Pick a pool discipline");
    // Back in the queue with the answer. The upload is stored but unassociated, and the
    // import resumes it from the same bytes — so this is a retry, not a second upload.
    await updateItem(activityId, {
      discipline,
      disciplineSource: "user",
      state: ITEM_STATE.discovered,
      error: null,
    });
    return startUpload({ resume: true });
  }
  if (!item.uploadId) throw new Error("That dive was never uploaded");

  const connection = await requireConnection();
  const provider = getProvider(connection.providerId);
  const context = {
    provider,
    connection,
    timezone: (await read(KEYS.profile))?.timezone ?? "UTC",
    language: await currentLanguage(),
  };

  if (action === "attach") {
    const target = (item.candidates ?? []).find((w) => w.uuid === workoutUuid);
    return attach(context, item, workoutUuid, dominantOf(target));
  }
  if (action === "create") {
    // A dive that already has a workout gets that workout linked, whatever the button said.
    // This is reachable from a stale popup, and the worker has to be safe against any
    // message it is sent — not only the ones the current UI can produce.
    if (item.workoutUuid) {
      return attach(context, item, item.workoutUuid, dominantOf(
        (item.candidates ?? []).find((w) => w.uuid === item.workoutUuid),
      ));
    }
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
 * Search windows
 * ------------------------------------------------------------------ */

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
async function windowForMode({ mode, source, from, to }) {
  if (mode === "since") return { from: atUtcMidnight(from), to: undefined };
  if (mode === "lastSync") {
    const syncedThrough = await read(syncedThroughKey(source));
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

/**
 * A pending pairing is only usable against the API that issued it, for the same reason.
 *
 * Its `redirectUrl` is composed by that API from its own configured web-app base, so a
 * pairing started under one ENVIRONMENT carries the *other* environment's approval URL. The
 * connection was already filtered this way and the pairing was not, which is how switching
 * to staging left a localhost approval link on screen behind a live-looking button. The
 * poll loop would eventually 404 and mark it expired, but not before the user pressed it.
 */
function pairingIsCurrent(pairing) {
  return pairing?.environment === config.environment;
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
    KEYS.syncedThroughApp,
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
  const run = await read(KEYS.run);

  // A search cannot be resumed — it holds nothing durable, and re-running it would silently
  // re-walk the whole activity list. But it must not be left either: the popup renders a
  // phase of `discovering` as a spinner, and a worker evicted mid-search never comes back to
  // move it on, so the user was left watching it forever.
  //
  // `searching` is worker-local on purpose, and is not the mistake `busy` was. A run
  // outlives its worker, so asking this worker's memory about it gave the wrong answer. A
  // search does not: it holds nothing durable and dies with the worker that started it. So
  // a `discovering` phase with no search in this worker's memory is abandoned by definition.
  if (run?.phase === RUN_PHASE.discovering && !searching) {
    await patchRun({
      phase: RUN_PHASE.idle,
      error: "The search stopped before it finished. Try again.",
    });
    return;
  }

  if (run?.phase !== RUN_PHASE.uploading) return;
  // Passing no token means a live lease reads as "held" whether or not this worker owns it,
  // which is what should stop a resume: either someone else is working, or we are, and
  // neither wants a second pipeline over the same batch.
  if (leaseState(run.lease, { token: null, now: Date.now() }) === "held") return;
  // A run the user stopped must not come back to life on the next alarm.
  if (run.stopRequested) {
    await patchRun({ phase: RUN_PHASE.done, stopped: true, stopRequested: false });
    return;
  }
  try {
    await startUpload({ resume: true });
  } catch {
    // Swallowed because there is nobody to tell: an alarm has no caller. `startUpload` has
    // already written the failure onto the run and moved it to `done`, so the popup shows
    // the reason and the rows it never reached are still pending — "Upload remaining" picks
    // them back up. It deliberately does not stay `uploading` and keep retrying: a resume
    // that fails because the Garmin tab is closed would then wake the worker every minute
    // for as long as it stayed closed.
  }
}

/* ------------------------------------------------------------------ *
 * Lifecycle + message bridge
 * ------------------------------------------------------------------ */

const SERVICE_ALARM = "service";

/**
 * Keep the service alarm alive exactly as long as there is something for it to service.
 *
 * The alarm's job is not to keep the worker awake — a run does that itself by writing
 * storage as it goes. Its job is to *notice*: to wake a worker that no longer exists and
 * have it pick up a run or a pairing that was left mid-flight. So it should exist when one
 * of those is outstanding and not otherwise. Left unconditional it woke the worker every
 * minute for the life of the browser, for a user who may never have connected anything.
 *
 * Derived from storage rather than toggled at each call site, for the same reason the popup
 * is: there are several ways a run or a pairing can start and end, and any one of them
 * forgetting to toggle leaves the alarm wrong in one direction or the other.
 */
async function reconcileAlarm() {
  const [pairing, run] = await Promise.all([read(KEYS.pairing), read(KEYS.run)]);
  // `discovering` counts: a search that its worker was evicted out of leaves the phase set
  // with nothing to move it on, and the alarm is what notices and clears it.
  const needed =
    Boolean(pairing && !pairing.expired) ||
    run?.phase === RUN_PHASE.uploading ||
    run?.phase === RUN_PHASE.discovering;
  const existing = await chrome.alarms.get(SERVICE_ALARM);

  // Creating an alarm that already exists resets its schedule, so an extension that
  // reconciled on every storage write would push the next tick out indefinitely and the
  // alarm would never fire during the very run it exists to rescue.
  if (needed && !existing) await chrome.alarms.create(SERVICE_ALARM, { periodInMinutes: 1 });
  if (!needed && existing) await chrome.alarms.clear(SERVICE_ALARM);
}

chrome.runtime.onStartup.addListener(() => {
  void resumeIfInterrupted();
  void pollPairing();
  // onChanged does not fire for state that was already there across a restart.
  void reconcileAlarm();
});
chrome.runtime.onInstalled.addListener(() => {
  void reconcileAlarm();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== SERVICE_ALARM) return;
  void resumeIfInterrupted();
  void pollPairing();
  void reconcileAlarm();
});

// A run writes storage several times per dive, so the reconcile is gated on the two keys
// that decide the answer — and further on their presence and phase, not their contents.
let lastAlarmSignal = null;
onChange(async (changes) => {
  if (!changes[KEYS.pairing] && !changes[KEYS.run]) return;
  const [pairing, run] = await Promise.all([read(KEYS.pairing), read(KEYS.run)]);
  const signal = `${Boolean(pairing && !pairing.expired)}:${run?.phase ?? "none"}`;
  if (signal === lastAlarmSignal) return;
  lastAlarmSignal = signal;
  await reconcileAlarm();
});

const handlers = {
  GET_STATE: async () => ({
    ...(await readAll()),
    // A connection from another environment is shown as no connection at all, so the popup
    // offers Connect instead of a Sync button that can only ever 401.
    connection: connectionIsCurrent(await read(KEYS.connection))
      ? await read(KEYS.connection)
      : null,
    // Likewise a pairing left over from another environment: hiding it sends the popup back
    // to Connect, which starts a fresh code against the API actually configured.
    pairing: pairingIsCurrent(await read(KEYS.pairing)) ? await read(KEYS.pairing) : null,
    language: await currentLanguage(),
    languages: LANGUAGES,
    providers: PROVIDERS.map(({ id, name, tagline, status, capabilities }) => ({
      id,
      name,
      tagline,
      status,
      capabilities,
    })),
  }),
  START_PAIRING: (message) => startPairing(message.providerId),
  CANCEL_PAIRING: () => remove(KEYS.pairing),
  DISCONNECT: async () => {
    // Drain, not just stop: a run mid-flight holds the key in its context and keeps writing
    // into a batch that is about to be deleted. `stopSync` only asks — it returns before
    // anyone has acted on it, which is right for the Stop button and wrong here.
    await drainRun();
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
    // The popup sends what its toggle shows; the stored preference covers anything that
    // does not (an older popup, a resumed message).
    const source = searchSourceOf(message.source ?? (await read(KEYS.searchSource)));
    return discover({ mode, source, ...(await windowForMode({ ...message, mode, source })) });
  },
  SET_SEARCH_SOURCE: async (message) => {
    const source = searchSourceOf(message.source);
    await write(KEYS.searchSource, source);
    return source;
  },
  SET_SELECTION: async (message) =>
    updateItem(message.activityId, { selected: message.selected }),
  SET_DISCIPLINE: (message) => setDiscipline(message),
  START_UPLOAD: () => startUpload(),
  RETRY_FAILED: () => retryFailed(),
  RESOLVE_REVIEW: (message) => resolveReview(message),
  RESET: async () => {
    // Same reason as DISCONNECT: discarding the batch out from under a live run leaves it
    // downloading, importing and creating workouts against rows that no longer exist.
    await drainRun();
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
