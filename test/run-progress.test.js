import assert from "node:assert/strict";
import test from "node:test";

import {
  itemIsPending,
  itemIsSettled,
  itemNeedsUser,
  nextSyncedThrough,
  visibleCandidates,
  windowIsComplete,
} from "../src/lib/run-progress.js";

const row = (state, selected = true) => ({ state, selected });

test("pending covers every state the run can still act on", () => {
  for (const state of ["discovered", "fetching", "importing", "imported", "associating"]) {
    assert.equal(itemIsPending(row(state)), true, state);
  }
  for (const state of ["done", "skipped", "failed", "needs_review"]) {
    assert.equal(itemIsPending(row(state)), false, state);
  }
});

test("an unticked row is never pending, whatever state it is in", () => {
  assert.equal(itemIsPending(row("discovered", false)), false);
  assert.equal(itemIsPending(row("imported", false)), false);
});

test("an item stalled between creating its workout and linking it is still pending", () => {
  // It has an upload the server is holding, a workout that exists, and nothing joining
  // them. Excluding `associating` would look tidier and strand it with no route back.
  assert.equal(itemIsPending(row("associating")), true);
});

test("unticking a dive does not block the window", () => {
  // The bug this pins: the completeness check counted every row while the queue skipped
  // unticked ones, so an unticked dive sat in `discovered` forever and the backfill marker
  // could never move past that window again.
  const items = [row("done"), row("discovered", false), row("done")];
  assert.equal(windowIsComplete(items), true);
});

test("a failed or unresolved row does block the window", () => {
  assert.equal(windowIsComplete([row("done"), row("failed")]), false);
  assert.equal(windowIsComplete([row("done"), row("needs_review")]), false);
});

test("skipped counts as disposed of, because the user disposed of it", () => {
  assert.equal(windowIsComplete([row("done"), row("skipped")]), true);
});

test("stopping or running out of activity pages leaves the window incomplete", () => {
  const allDone = [row("done"), row("done")];
  assert.equal(windowIsComplete(allDone, { stopped: true }), false);
  assert.equal(windowIsComplete(allDone, { reachedPageLimit: true }), false);
  assert.equal(windowIsComplete(allDone), true);
});

test("an empty window is complete", () => {
  // Nothing to upload and nothing to decide. Without this a quiet stretch of history
  // blocked the backfill permanently, because only a run could move the marker and a run
  // cannot start with no rows.
  assert.equal(windowIsComplete([]), true);
});

test("settled is the exact complement of what still blocks a window", () => {
  assert.deepEqual(
    ["done", "skipped"].map((s) => itemIsSettled(row(s))),
    [true, true],
  );
  assert.deepEqual(
    ["discovered", "fetching", "importing", "imported", "associating", "failed", "needs_review"]
      .map((s) => itemIsSettled(row(s))),
    [false, false, false, false, false, false, false],
  );
  assert.equal(itemIsSettled(row("discovered", false)), true, "unticked is disposed of");
});

test("itemNeedsUser is the review queue's membership test", () => {
  assert.deepEqual(
    ["failed", "needs_review", "done", "discovered"].map((s) => itemNeedsUser(row(s))),
    [true, true, false, false],
  );
  assert.equal(itemNeedsUser(row("failed", false)), false, "unticked rows ask nothing");
});

test("the marker takes the window's end date", () => {
  assert.equal(
    nextSyncedThrough(null, { from: "2024-01-01T00:00:00Z", to: "2024-04-30T00:00:00Z" }),
    "2024-04-30T00:00:00Z",
  );
});

test("an open-ended window is covered up to the moment Garmin was asked", () => {
  // Not "now": that would claim the minutes the run itself took, and any dive logged while
  // it was working would be skipped for good.
  const createdAt = Date.parse("2024-06-01T10:00:00Z");
  assert.equal(
    nextSyncedThrough(null, { from: "2024-01-01T00:00:00Z", to: null, createdAt }),
    "2024-06-01T10:00:00.000Z",
  );
});

test("the marker never moves backwards", () => {
  // Completing an older range after a newer one would otherwise rewind it and re-offer
  // months of history that is already synced.
  const current = "2024-06-01T00:00:00Z";
  const older = { from: "2024-01-01T00:00:00Z", to: "2024-03-01T00:00:00Z" };
  assert.equal(nextSyncedThrough(current, older), null);
});

test("the marker does not jump over a gap", () => {
  // A window starting after the marker leaves the stretch between them unseen. Moving the
  // marker to its end would claim history nobody has looked at.
  const current = "2024-03-01T00:00:00Z";
  const disjoint = { from: "2024-06-01T00:00:00Z", to: "2024-09-01T00:00:00Z" };
  assert.equal(nextSyncedThrough(current, disjoint), null);
});

test("the marker advances for a window that starts at or before it", () => {
  const current = "2024-06-01T00:00:00Z";
  assert.equal(
    nextSyncedThrough(current, { from: "2024-05-01T00:00:00Z", to: "2024-09-01T00:00:00Z" }),
    "2024-09-01T00:00:00Z",
  );
  assert.equal(
    nextSyncedThrough(current, { from: current, to: "2024-09-01T00:00:00Z" }),
    "2024-09-01T00:00:00Z",
    "a window starting exactly at the marker is contiguous",
  );
});

test("a window with no start bound cannot leave a gap", () => {
  assert.equal(
    nextSyncedThrough("2024-06-01T00:00:00Z", { from: null, to: "2024-09-01T00:00:00Z" }),
    "2024-09-01T00:00:00Z",
  );
});

test("a window with no end and no creation time moves nothing", () => {
  assert.equal(nextSyncedThrough("2024-06-01T00:00:00Z", { from: null, to: null }), null);
});

test("candidates hide workouts this run created", () => {
  const listed = [{ uuid: "existing" }, { uuid: "made-earlier" }];
  assert.deepEqual(
    visibleCandidates(listed, ["made-earlier"]).map((w) => w.uuid),
    ["existing"],
    "the second dive of an empty day must not see the first dive's workout",
  );
});

test("candidates never hide a dive's own workout from it", () => {
  // Hiding it is what turned a stalled association into a duplicate: the dive saw an empty
  // candidate list and created a second workout beside the one it already had.
  const listed = [{ uuid: "existing" }, { uuid: "mine" }];
  assert.deepEqual(
    visibleCandidates(listed, ["mine"], "mine").map((w) => w.uuid),
    ["existing", "mine"],
  );
});

test("visibleCandidates tolerates the empty cases", () => {
  assert.deepEqual(visibleCandidates(null, null), []);
  assert.deepEqual(visibleCandidates([{ uuid: "a" }], null).map((w) => w.uuid), ["a"]);
});
