import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { placeActivity } from "../src/lib/activity-window.js";

const at = (iso) => Date.parse(iso);
const WINDOW = { fromMs: at("2024-01-01T00:00:00Z"), toMs: at("2024-04-30T00:00:00Z") };

test("an activity inside the window is taken", () => {
  assert.equal(placeActivity(at("2024-03-01T12:00:00Z"), WINDOW), "take");
});

test("the start bound is inclusive and the end bound is not", () => {
  // The window is half-open, [from, to) — so the last day of a range is not searched, which
  // is what the popup's date fields have to mean when they say "to".
  assert.equal(placeActivity(WINDOW.fromMs, WINDOW), "take");
  assert.equal(placeActivity(WINDOW.toMs, WINDOW), "skip");
  assert.equal(placeActivity(WINDOW.toMs - 1, WINDOW), "take");
});

test("older than the window stops the walk, newer only skips", () => {
  // Garmin's list is newest first, so "older" means there is nothing left worth reading —
  // but "newer" is just the walk still on its way back to the window.
  assert.equal(placeActivity(at("2023-12-31T23:59:59Z"), WINDOW), "stop");
  assert.equal(placeActivity(at("2024-06-01T00:00:00Z"), WINDOW), "skip");
});

test("an undated activity is skipped, never taken and never a stop", () => {
  // Both bounds used to be written to apply only when a time was known, so an activity with
  // no start time fell through both and landed in every window whatever its dates. It then
  // reached the run with no day to match on, went to review, and blocked the window from
  // ever completing.
  //
  // `skip` rather than `stop`: the list is ordered by time whether or not this row carries
  // one, so the walk still has to reach the window.
  for (const missing of [null, undefined, Number.NaN]) {
    assert.equal(placeActivity(missing, WINDOW), "skip", String(missing));
  }
});

test("an open-ended window takes everything at or after its start", () => {
  const openEnded = { fromMs: at("2024-01-01T00:00:00Z"), toMs: null };
  assert.equal(placeActivity(at("2026-01-01T00:00:00Z"), openEnded), "take");
  assert.equal(placeActivity(at("2023-01-01T00:00:00Z"), openEnded), "stop");
});

test("an unbounded window takes any dated activity", () => {
  assert.equal(placeActivity(at("1999-01-01T00:00:00Z"), {}), "take");
  assert.equal(placeActivity(at("2030-01-01T00:00:00Z"), {}), "take");
  assert.equal(placeActivity(null, {}), "skip", "still not placeable without a time");
});

test("the copy inside content.js matches this one branch for branch", () => {
  // content.js runs in an isolated world and cannot import ES modules, so the function is
  // duplicated there by hand. This is what stops the two drifting: the mirror is pulled out
  // of the source file and run against the same cases as the original.
  const source = readFileSync(new URL("../src/content.js", import.meta.url), "utf8");
  const match = source.match(/function placeActivity\(startedMs, \{[\s\S]*?\n\}/);
  assert.ok(match, "content.js still defines placeActivity");

  const mirrored = new Function(`${match[0]}; return placeActivity;`)();

  const cases = [
    [at("2024-03-01T12:00:00Z"), WINDOW],
    [WINDOW.fromMs, WINDOW],
    [WINDOW.toMs, WINDOW],
    [at("2023-06-01T00:00:00Z"), WINDOW],
    [at("2025-06-01T00:00:00Z"), WINDOW],
    [null, WINDOW],
    [Number.NaN, WINDOW],
    [at("2024-03-01T12:00:00Z"), {}],
  ];
  for (const [startedMs, window] of cases) {
    assert.equal(
      mirrored(startedMs, window),
      placeActivity(startedMs, window),
      `mirror disagrees for ${startedMs}`,
    );
  }
});
