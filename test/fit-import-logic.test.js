/**
 * `fit-import-logic.js` is a hand-port of the planner's `fitImportLogic.ts`, which is itself
 * a port of the Android client's `FitImportLogic.kt`. The three are meant to be identical,
 * and nothing was checking that. These tests pin the behaviour that a future edit to any one
 * of them would have to consciously break.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_FIT_BYTES,
  associationDiscipline,
  candidateWorkouts,
  depthDisciplineOf,
  duplicateRoute,
  isAmbiguousCreateFailure,
  localDateOf,
  localDayWindow,
  validateFitPreflight,
  windowContains,
  windowQueryEnd,
} from "../src/lib/fit-import-logic.js";

const fitHeader = (magic = ".FIT") => {
  const bytes = new Uint8Array(12);
  bytes.set([...magic].map((c) => c.charCodeAt(0)), 8);
  return bytes;
};

test("validateFitPreflight checks the magic at offset 8", () => {
  assert.deepEqual(validateFitPreflight(1024, fitHeader()), { valid: true, reason: null });
  assert.equal(validateFitPreflight(1024, fitHeader("XXXX")).reason, "invalid");
  assert.equal(validateFitPreflight(4, fitHeader()).reason, "invalid", "too short to hold one");
});

test("validateFitPreflight reports size before content", () => {
  // An oversized file with a broken header is rejected for being too large: the size is the
  // thing the user can act on, and the header may simply be the tail of a truncated read.
  const oversize = validateFitPreflight(MAX_FIT_BYTES + 1, fitHeader("XXXX"));
  assert.equal(oversize.reason, "too_large");
});

test("the size limit is the API's 30 MiB, not the old 8", () => {
  // A real 45-minute Freediver app session measured 7.8 MB; the old 8 MiB cap would have
  // refused anything a little longer before the server ever saw it.
  assert.equal(MAX_FIT_BYTES, 30 * 1024 * 1024);
  assert.equal(validateFitPreflight(9 * 1024 * 1024, fitHeader()).valid, true);
});

test("depthDisciplineOf keeps depth disciplines and drops everything else", () => {
  assert.equal(depthDisciplineOf("constant_weight"), "constant_weight");
  assert.equal(depthDisciplineOf("free_immersion"), "free_immersion");
  assert.equal(depthDisciplineOf("dynamic_apnea"), null, "pool disciplines are not inheritable");
  assert.equal(depthDisciplineOf("static_apnea"), null);
  assert.equal(depthDisciplineOf(null), null);
});

test("a pool workout's dominant does not swallow the chosen depth discipline", () => {
  // The regression this pins: passing a raw `dominant_discipline` through means any non-null
  // value reads as "the workout already knows what it is", and the discipline the user
  // picked for the batch is dropped on the floor. Normalising first is what the web app
  // does at the same point.
  assert.deepEqual(associationDiscipline("dynamic_apnea", "constant_weight"), {
    valid: true,
    discipline: null,
  });
  assert.deepEqual(
    associationDiscipline(depthDisciplineOf("dynamic_apnea"), "constant_weight"),
    { valid: true, discipline: "constant_weight" },
  );
});

test("associationDiscipline inherits a real depth dominant and needs one of the two", () => {
  assert.deepEqual(associationDiscipline("free_immersion", "constant_weight"), {
    valid: true,
    discipline: null,
  });
  assert.equal(associationDiscipline(null, null).valid, false);
});

test("duplicateRoute separates an already-linked upload from a loose one", () => {
  assert.equal(duplicateRoute("some-uuid"), "already_imported");
  assert.equal(duplicateRoute(null), "matching");
});

test("isAmbiguousCreateFailure covers the outcomes that may have created a workout anyway", () => {
  for (const status of [null, 500, 502, 408, 429]) {
    assert.equal(isAmbiguousCreateFailure(status), true, `status ${status}`);
  }
  for (const status of [400, 401, 403, 404, 409]) {
    assert.equal(isAmbiguousCreateFailure(status), false, `status ${status}`);
  }
});

test("localDateOf buckets by the athlete's timezone, not the browser's", () => {
  // 23:30 UTC is already the next day in Warsaw and still the same day in New York.
  const instant = new Date("2024-06-15T23:30:00Z");
  assert.equal(localDateOf(instant, "Europe/Warsaw"), "2024-06-16");
  assert.equal(localDateOf(instant, "America/New_York"), "2024-06-15");
  assert.equal(localDateOf(instant, "UTC"), "2024-06-15");
});

test("localDayWindow spans a 23-hour spring-forward day", () => {
  // Poland loses an hour at 02:00 on 2024-03-31.
  const window = localDayWindow("2024-03-31", "Europe/Warsaw");
  const hours = (window.endExclusive - window.startInclusive) / 3_600_000;
  assert.equal(hours, 23);
});

test("localDayWindow spans a 25-hour fall-back day", () => {
  const window = localDayWindow("2024-10-27", "Europe/Warsaw");
  const hours = (window.endExclusive - window.startInclusive) / 3_600_000;
  assert.equal(hours, 25);
});

test("the day window is half-open, and the query end sits inside it", () => {
  const window = localDayWindow("2024-06-15", "Europe/Warsaw");
  assert.equal(windowContains(window, window.startInclusive), true);
  assert.equal(windowContains(window, window.endExclusive), false, "end is exclusive");
  assert.equal(
    windowQueryEnd(window).getTime(),
    window.endExclusive.getTime() - 1,
    "the endpoint filter is inclusive, so the query end is one ms inside",
  );
});

test("candidateWorkouts re-filters the server's superset to the real local day", () => {
  // The endpoint snaps to UTC days, so it returns workouts either side of the local one.
  const listed = [
    { uuid: "before", scheduled_at: "2024-06-14T21:00:00Z" },
    { uuid: "inside-late", scheduled_at: "2024-06-15T20:00:00Z" },
    { uuid: "inside-early", scheduled_at: "2024-06-15T05:00:00Z" },
    { uuid: "after", scheduled_at: "2024-06-15T23:00:00Z" },
  ];
  const kept = candidateWorkouts(listed, "2024-06-15", "Europe/Warsaw");
  assert.deepEqual(
    kept.map((w) => w.uuid),
    ["inside-early", "inside-late"],
    "kept in time order, and the neighbouring days dropped",
  );
});
