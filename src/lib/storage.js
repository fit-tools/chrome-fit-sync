/**
 * chrome.storage.local accessors.
 *
 * Storage is the single source of truth, not the service worker's memory: MV3 can evict
 * the worker mid-run, and the popup — the only UI — closes every time the user clicks
 * away (which they must, to approve the pairing code). Everything the popup renders and
 * everything a resumed run needs is written here first.
 *
 * Shapes:
 *   connection           { providerId, apiKey, expiresAt, deviceName, connectedAt }
 *   pairing              { providerId, linkCode, expiresAt, redirectUrl, deviceName }
 *   profile              { timezone, fetchedAt }
 *   batch                { id, createdAt, since, discipline, order: [activityId], items }
 *   batch.items[id]      { activityId, name, typeKey, startedAtGMT, startedAtLocal,
 *                          localDate, selected, state, uploadId, workoutUuid, diveCount,
 *                          deepestDepthM, candidates, error }
 *   run                  { batchId, phase, index, total, startedAt, finishedAt, cancelled }
 *   runCreatedWorkoutIds [uuid]  — workouts this run created; never counted as pre-existing
 */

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
 * guards is a short storage round trip. It is not a lock across the extension — the popup
 * writes nothing that a run also writes.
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

export function patchRun(patch) {
  return serialize(async () => {
    const run = (await read(KEYS.run)) ?? {};
    const next = { ...run, ...patch };
    await write(KEYS.run, next);
    return next;
  });
}

/** Record a workout this run created, so later activities do not treat it as pre-existing. */
export function rememberCreatedWorkout(uuid) {
  return serialize(async () => {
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
