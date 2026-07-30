/**
 * What a run has left to do, and when a window counts as covered.
 *
 * These predicates used to live in three places — the queue builder, the completeness check
 * and the popup's "how many are left" — each computing its own version, and they disagreed.
 * That disagreement was the bug: the completeness check counted every row, while the queue
 * builder skipped the ones the user had unticked, so a single unticked dive left a row
 * stuck in `discovered` that the window could never satisfy. The backfill marker then never
 * advanced, and "New dives only" re-offered the same window forever.
 *
 * The sentence they all have to agree on:
 *
 *   `syncedThrough` means every dive up to here has been offered to the user and disposed
 *   of — uploaded, skipped, or unticked. Not: failed, awaiting review, or never fetched.
 *
 * The tempting alternative reading, "everything up to here is in the log", is what produced
 * the bug, because under it a deliberate untick is indistinguishable from a gap.
 *
 * Pure and dependency-free so it can be tested directly; `ITEM_STATE` values are passed in
 * as the plain strings storage holds.
 */

/** A row still worth working on: kept by the user, and not yet finished or stuck. */
export function itemIsPending(item) {
  if (!item?.selected) return false;
  return (
    item.state === "discovered" ||
    item.state === "fetching" ||
    item.state === "importing" ||
    item.state === "imported" ||
    // Genuinely pending, and deliberately so: an item that died between creating its
    // workout and linking it has an upload the server is holding, a workout that exists,
    // and nothing joining them. Excluding it would strand it with no route back.
    item.state === "associating"
  );
}

/** A row that has been dealt with, one way or another — including by being unticked. */
export function itemIsSettled(item) {
  if (!item?.selected) return true;
  return item.state === "done" || item.state === "skipped";
}

/** A row waiting on a person: it failed, or the run could not decide for them. */
export function itemNeedsUser(item) {
  return Boolean(item?.selected) && (item.state === "failed" || item.state === "needs_review");
}

/**
 * Whether this window was covered end to end, so the backfill marker may move past it.
 *
 * A window that was stopped, or whose activity list ran out before reaching the start of
 * the window, has not been seen in full whatever its rows say.
 */
export function windowIsComplete(items, { stopped = false, reachedPageLimit = false } = {}) {
  if (stopped || reachedPageLimit) return false;
  return items.every(itemIsSettled);
}

/**
 * Where the marker should sit after completing a window, or null to leave it alone.
 *
 * Two rules, both about the marker meaning "history is covered *up to* here", which is only
 * true if what it covers is a continuous run from the beginning:
 *
 *  - it never moves backwards, so finishing an old range after a newer one cannot re-offer
 *    months that are already synced;
 *  - it does not jump over a gap. A window that starts after the marker leaves the stretch
 *    between them unseen, so the union is no longer a prefix of history and the marker has
 *    to stay where it is, however recent the window was.
 */
export function nextSyncedThrough(current, { from, to, createdAt }) {
  // An open-ended search has no end date, so what it covered is everything up to the moment
  // Garmin was asked. Using "now" instead would claim the minutes the run itself took, and
  // silently skip any dive logged while it was working.
  const coveredTo = to ?? (createdAt ? new Date(createdAt).toISOString() : null);
  if (!coveredTo) return null;
  if (!current) return coveredTo;

  // `from` is absent only for a window with no start bound, which by definition starts at
  // the beginning of history and therefore cannot leave a gap.
  if (from && from > current) return null;
  return coveredTo > current ? coveredTo : null;
}

/**
 * The workouts a dive may be linked to.
 *
 * Workouts this run created are hidden, so the second dive of an empty day does not see the
 * first dive's workout and get sent to review as though the day were already planned. The
 * one exception is the dive's *own* workout: hiding that from the dive that created it is
 * what turned a stalled association into a duplicate workout.
 */
export function visibleCandidates(candidates, createdHere, keepUuid = null) {
  const created = new Set(createdHere ?? []);
  return (candidates ?? []).filter((w) => w.uuid === keepUuid || !created.has(w.uuid));
}
