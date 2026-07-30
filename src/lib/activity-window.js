/**
 * Where one activity falls relative to the window being searched.
 *
 * Garmin's list is newest first with no date filter, so a window is reached by skipping
 * everything newer than `to` and stopping once the walk drops below `from`. That makes three
 * outcomes, not two — and the third, "stop walking", is why this is a decision worth naming:
 * getting it wrong either truncates the window or walks the user's entire history.
 *
 * The canonical copy lives here so it can be tested. `content.js` mirrors it, because a
 * content script runs in an isolated world and cannot import ES modules — the same
 * arrangement `parseGarminUtc` and the dive type keys already use.
 *
 * @returns {"take"|"skip"|"stop"}
 */
export function placeActivity(startedMs, { fromMs = null, toMs = null } = {}) {
  // An activity with no start time cannot be placed in any window, so it is not in this one.
  //
  // It used to fall through both bounds — each was written to apply only when a time was
  // known — which put every undated activity in every window regardless of its dates. It
  // then reached the run with no day to match against, went to review, and from there
  // blocked the window from ever completing. `skip`, not `stop`: the list is ordered by
  // time whether or not this row has one, so the walk must carry on to reach the window.
  if (startedMs === null || startedMs === undefined || Number.isNaN(startedMs)) return "skip";

  // Older than the window. The list is newest first, so everything past here is older still.
  if (fromMs !== null && startedMs < fromMs) return "stop";

  // Newer than the window; keep walking back towards it. The bound is exclusive, matching
  // the half-open `[from, to)` interval the caller asked for.
  if (toMs !== null && startedMs >= toMs) return "skip";

  return "take";
}
