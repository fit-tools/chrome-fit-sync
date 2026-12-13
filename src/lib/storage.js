/**
 * chrome.storage.local accessors.
 *
 * Storage is the single source of truth, not the service worker's memory: MV3 can evict
 * the worker mid-run, and the popup — the only UI — closes every time the user clicks
 * away (which they must, to approve the pairing code). Everything the popup renders and
 * everything a resumed run needs is written here first.
 *
 * Shapes:
 *   connection           { providerId, apiKey, expiresAt, deviceName, connectedAt,
 *                          environment }  — environment is which API issued the key
 *   pairing              { providerId, linkCode, pollToken, expiresAt, redirectUrl,
 *                          deviceName, environment, expired } — pollToken is the
 *                          poll credential; linkCode identifies the pairing on screen
 *   profile              { timezone, fetchedAt }
 *   batch                { id, createdAt, mode, source, from, to, coverage,
 *                          order: [activityId], items }
 *   batch.items[id]      { activityId, name, typeKey, kind, startedAtGMT, startedAtLocal,
 *                          localDate, selected, discipline, disciplineSource, planned,
 *                          state, uploadId, workoutUuid, diveCount, deepestDepthM,
 *                          candidates, duplicate, associationPending, error }
 *                          — kind "depth" (Garmin freedive) or "pool" (Freediver app
 *                          session; see pool-session.js). disciplineSource: "user" once
 *                          picked here, "file" when read from Garmin's detail.
 *   run                  { phase, total, index, startedAt, finishedAt, stopRequested,
 *                          stopped, windowComplete, error, lease }
 *   run.lease            { token, workerId, startedAt, heartbeatAt } — see run-lease.js
 *   runCreatedWorkoutIds [uuid]  — workouts this run created; never counted as pre-existing
 *   syncedThrough        ISO instant — see KEYS below (syncedThroughApp: the same, for
 *                          Freediver app sessions)
 *   searchSource         "dives" | "app" — what the search screen looks for
 *   language             BCP-47 tag
 */

import { claimable, leaseState } from "./run-lease.js";
import { POOL_DISCIPLINES } from "./pool-session.js";
import { SEARCH_SOURCE } from "./activity-type.js";

export const KEYS = {
  connection: "connection",
  pairing: "pairing",
  profile: "profile",
  batch: "batch",
  run: "run",
  runCreatedWorkoutIds: "runCreatedWorkoutIds",
  /** ISO instant: the end of the last window synced to completion. Where the next starts. */
  syncedThrough: "syncedThrough",
  /**
   * The same marker for Freediver app sessions. Separate because the two are searched
   * separately: an app search covering a month says nothing about the Garmin dives in it.
   */
  syncedThroughApp: "syncedThroughApp",
  /** Which source the search screen is set to (`SEARCH_SOURCE`). A preference, like language. */
  searchSource: "searchSource",
  /**
   * Language for the names given to workouts this extension creates. A preference, not
   * account data — it deliberately survives disconnecting.
   */
  language: "language",
};

/** Item states, in the order one activity moves through them. */
export const ITEM_STATE = {
  discovered: "discovered",
  skipped: "skipped",
  fetching: "fetching",
  importing: "importing",
  imported: "imported",
  needsReview: "needs_review",
  associating: "associating",
  done: "done",
  failed: "failed",
};

/** Run phases the popup switches views on. */
export const RUN_PHASE = {
  idle: "idle",
  discovering: "discovering",
  reviewing: "reviewing", // discovery list shown, waiting for the user to approve
  uploading: "uploading",
  done: "done",
};

export async function read(key, fallback = null) {
  const stored = await chrome.storage.local.get(key);
  return stored[key] ?? fallback;
}

export async function write(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

export async function remove(keys) {
  await chrome.storage.local.remove(keys);
}

/** Everything the popup needs for one render, in a single round trip. */
export async function readAll() {
  const stored = await chrome.storage.local.get(Object.values(KEYS));
  return {
    connection: stored[KEYS.connection] ?? null,
    pairing: stored[KEYS.pairing] ?? null,
    profile: stored[KEYS.profile] ?? null,
    batch: stored[KEYS.batch] ?? null,
    run: stored[KEYS.run] ?? null,
    runCreatedWorkoutIds: stored[KEYS.runCreatedWorkoutIds] ?? [],
    syncedThrough: stored[KEYS.syncedThrough] ?? null,
    syncedThroughApp: stored[KEYS.syncedThroughApp] ?? null,
    searchSource: searchSourceOf(stored[KEYS.searchSource]),
    language: stored[KEYS.language] ?? null,
  };
}

/**
 * Runs `mutate` with no other serialized mutation in flight.
 *
 * Every function below is read-modify-write over a single stored object, and the run loop
 * works several dives at once. Without this, two dives finishing together both read the
 * batch, both patch their own item, and the second write puts back a copy that never saw
 * the first — silently losing an upload id, or a workout id from the created list, which
 * then makes a later dive treat that workout as pre-existing.
 *
 * A promise chain is enough: this only guards the one service worker, and everything it
 * guards is a short storage round trip. MV3 runs at most one worker, so there is nobody
 * else to race — what has to be ordered is this worker's own overlapping mutations.
 *
 * The rule that keeps it true: **every read-modify-write of a stored object goes through
 * this module.** The popup does write batch state (the discipline, the per-row selection),
 * so "the popup writes nothing a run also writes" was never the invariant — going through
 * here is.
 */
let mutations = Promise.resolve();
function serialize(mutate) {
  const done = mutations.then(mutate, mutate);
  // Keep the chain alive after a rejection so one failed mutation cannot wedge the rest.
  mutations = done.then(
    () => undefined,
    () => undefined,
  );
  return done;
}

/**
 * Read-modify-write one batch item. The batch is re-read every time rather than held in
 * a worker-local variable, so a run that resumes after an eviction still sees the truth.
 */
export function updateItem(activityId, patch) {
  return serialize(async () => {
    const batch = await read(KEYS.batch);
    if (!batch?.items?.[activityId]) return null;
    batch.items[activityId] = { ...batch.items[activityId], ...patch };
    await write(KEYS.batch, batch);
    return batch.items[activityId];
  });
}

/**
 * Start a run record. The one place a run may be created from nothing.
 *
 * Separate from `patchRun` so that creating is always deliberate — see the invariant on
 * `patchRun` below for what upserting by accident cost.
 */
export function beginRun(fields) {
  return serialize(async () => {
    const next = { ...fields };
    await write(KEYS.run, next);
    return next;
  });
}

/**
 * Patch the run record — and do nothing at all when there is no run to patch.
 *
 * This used to read `?? {}` and write the result, which made every late write a resurrection.
 * Disconnecting, resetting, or a revoked key all delete the run; anything still in flight
 * then patched the deleted record back into existence, and the popup — which decides its
 * whole view from `run.phase` — showed a finished run with no batch behind it on a brand-new
 * connection.
 *
 * The invariant, which `updateItem` already keeps by way of its batch check: **once the run
 * record is gone, the run's writers are no-ops.** Tearing down the run is how everything
 * else tells a run to stop mattering.
 */
export function patchRun(patch) {
  return serialize(async () => {
    const run = await read(KEYS.run);
    if (!run) return null;
    const next = { ...run, ...patch };
    await write(KEYS.run, next);
    return next;
  });
}

/**
 * Claim the run, or report that someone else holds it.
 *
 * The single atomic point in starting a run: reading the lease, deciding, and writing both
 * the claim and the run's opening fields happen inside one serialized mutation. Two upload
 * messages arriving together reach here in the same worker, one after the other, and the
 * second sees the first's lease.
 *
 * The token is per *attempt*, not per worker, for exactly that reason — anything keyed on
 * the worker would read as "mine" for both and let them both through.
 *
 * @returns the new run record, or null when a live run already owns it.
 */
export function acquireRun(token, workerId, fields) {
  return serialize(async () => {
    const run = await read(KEYS.run);
    if (!claimable(leaseState(run?.lease, { token, now: Date.now() }))) return null;
    const next = {
      ...run,
      ...fields,
      lease: { token, workerId, startedAt: Date.now(), heartbeatAt: Date.now() },
    };
    await write(KEYS.run, next);
    return next;
  });
}

/**
 * Re-stamp the lease — but only while it is still ours.
 *
 * An attempt whose lease was broken (it stalled past the TTL and another worker took over)
 * must not keep beating: it would hold the record of a run that has moved on, and the
 * worker actually doing the work would look dead.
 *
 * @returns true while the lease is still held by this token.
 */
export function renewRun(token) {
  return serialize(async () => {
    const run = await read(KEYS.run);
    if (run?.lease?.token !== token) return false;
    await write(KEYS.run, { ...run, lease: { ...run.lease, heartbeatAt: Date.now() } });
    return true;
  });
}

/** Give up the lease, if it is still ours. The run record itself stays. */
export function releaseRun(token) {
  return serialize(async () => {
    const run = await read(KEYS.run);
    if (run?.lease?.token !== token) return false;
    await write(KEYS.run, { ...run, lease: null });
    return true;
  });
}

/**
 * Set the discipline on one session, or on every session in the batch.
 *
 * The discipline lives on the item, not the batch: a diver's day is often a mix, and the
 * batch-wide picker made them choose one label for years of history. Every session starts
 * at the default and any row can be retagged in place, so nothing has to be answered before
 * an upload can start. `applyToAll` is the one press that covers a day that really was all
 * one discipline.
 *
 * Here rather than in the message handler because it is a read-modify-write of the same
 * stored object a run is patching item by item: done outside the chain it can put back a
 * batch that never saw an upload id, and a lost upload id means a re-download, a re-import,
 * and a 409 to recover from.
 */
export function setDiscipline({ activityId, discipline, applyToAll = false }) {
  return serialize(async () => {
    const batch = await read(KEYS.batch);
    if (!batch) return null;
    // A pool discipline only fits a pool session and a depth one only a depth session, so
    // "apply to all" means all of the same kind — never a static tag on a CWT dive.
    const kind = POOL_DISCIPLINES.includes(discipline) ? "pool" : "depth";
    const targets = applyToAll ? Object.keys(batch.items) : [activityId];
    for (const id of targets) {
      const item = batch.items[id];
      // A row already uploaded has had its discipline written to the server; changing the
      // label here would only make the popup disagree with the workout.
      if (item && itemIsRetaggable(item) && (item.kind ?? "depth") === kind) {
        item.discipline = discipline;
        item.disciplineSource = "user";
      }
    }
    await write(KEYS.batch, batch);
    return discipline;
  });
}

/** A stored or requested search source, falling back to dives for anything unknown. */
export function searchSourceOf(value) {
  return value === SEARCH_SOURCE.app ? SEARCH_SOURCE.app : SEARCH_SOURCE.dives;
}

/** Where the backfill marker for one search source lives. */
export function syncedThroughKey(source) {
  return searchSourceOf(source) === SEARCH_SOURCE.app ? KEYS.syncedThroughApp : KEYS.syncedThrough;
}

/** Whether a session's discipline can still be changed — i.e. it has not gone up yet. */
export function itemIsRetaggable(item) {
  return item.state === ITEM_STATE.discovered || item.state === ITEM_STATE.skipped;
}

/**
 * Mark a pairing expired, but only the one that is actually on screen.
 *
 * The code being polled and the code in storage can differ: the successful read is one-shot
 * on the server, so a second poll of a consumed code gets a 404 — and pressing "Start over"
 * replaces the record while the previous loop is still in flight. Writing the flag
 * unconditionally lets a dead code's 404 stamp `expired` onto the fresh code the user is
 * still reading off the screen.
 */
export function markPairingExpired(linkCode) {
  return serialize(async () => {
    const pairing = await read(KEYS.pairing);
    if (!pairing || pairing.linkCode !== linkCode) return null;
    const next = { ...pairing, expired: true };
    await write(KEYS.pairing, next);
    return next;
  });
}

/**
 * Record a workout this run created, so later activities do not treat it as pre-existing.
 *
 * Subject to the same rule as `patchRun`: with no run record there is no run, and writing
 * here anyway would leave a list of uuids belonging to a run nobody can see. The next
 * window would then read them as "created by this run" and hide those workouts from its own
 * candidates — so a dive would quietly create a second workout on a day that already had one.
 */
export function rememberCreatedWorkout(uuid) {
  return serialize(async () => {
    if (!(await read(KEYS.run))) return null;
    const ids = await read(KEYS.runCreatedWorkoutIds, []);
    if (!ids.includes(uuid)) {
      ids.push(uuid);
      await write(KEYS.runCreatedWorkoutIds, ids);
    }
    return ids;
  });
}

/** Items in display order, skipping ids that fell out of the map. */
export function itemsInOrder(batch) {
  if (!batch) return [];
  return batch.order.map((id) => batch.items[id]).filter(Boolean);
}

/** Subscribe to local-storage changes; returns an unsubscribe function. */
export function onChange(listener) {
  const handler = (changes, area) => {
    if (area === "local") listener(changes);
  };
  chrome.storage.onChanged.addListener(handler);
  return () => chrome.storage.onChanged.removeListener(handler);
}
