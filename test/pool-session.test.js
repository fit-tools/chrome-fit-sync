import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_POOL_DISCIPLINE,
  POOL_DISCIPLINES,
  POOL_DISCIPLINE_LABELS,
  appHintsFrom,
  initialPoolTag,
  isDisciplineRequired,
  needsDiscipline,
  poolImportOptions,
} from "../src/lib/pool-session.js";

const UUID = "9b2f4e0a-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
const m = (developerFieldNumber, value) => ({
  appID: "00000000-0000-0000-0000-000000000000",
  developerFieldNumber,
  value,
});

test("the discipline code is read in the app's order, as Garmin's strings", () => {
  assert.equal(appHintsFrom([m(20, "0.0")]).discipline, "dynamic_apnea");
  assert.equal(appHintsFrom([m(20, "1.0")]).discipline, "dynamic_apnea_with_bifins");
  assert.equal(appHintsFrom([m(20, "2")]).discipline, "dynamic_apnea_no_fins");
  assert.equal(appHintsFrom([m(20, 3)]).discipline, "static_apnea");
});

test("an absent or out-of-range discipline is unknown, never DYN", () => {
  const cases = [[], null, undefined, [m(20, "255.0")], [m(20, "")], [m(20, "1.5")], [m(12, "0.0")]];
  for (const measurements of cases) {
    assert.equal(appHintsFrom(measurements).discipline, null, JSON.stringify(measurements));
  }
});

test("a session is planned only when field 21 is a uuid", () => {
  assert.equal(appHintsFrom([m(21, UUID)]).planned, true);
  assert.equal(appHintsFrom([m(21, UUID.toUpperCase() + "\x00")]).planned, true);
  assert.equal(appHintsFrom([m(21, "")]).planned, false);
  assert.equal(appHintsFrom([m(21, "not-a-uuid")]).planned, false);
  assert.equal(appHintsFrom([m(25, UUID)]).planned, false, "other fields do not count");
});

test("only a pool session with neither a discipline nor a plan has to be asked", () => {
  assert.equal(needsDiscipline({ kind: "pool", discipline: null, planned: false }), true);
  assert.equal(needsDiscipline({ kind: "pool", discipline: "static_apnea", planned: false }), false);
  assert.equal(needsDiscipline({ kind: "pool", discipline: null, planned: true }), false);
  assert.equal(needsDiscipline({ kind: "depth", discipline: null, planned: false }), false);
  assert.equal(needsDiscipline({ discipline: null }), false, "rows from before pool sessions are depth");
});

test("the import associates on the fly, and sends only a discipline the user chose", () => {
  assert.deepEqual(poolImportOptions({ discipline: "static_apnea", disciplineSource: "user" }), {
    createWorkout: true,
    createWorkoutKind: "pool",
    discipline: "static_apnea",
  });
  // Read from the file via Garmin: the server reads the file itself, and sending it would
  // override a planned workout's discipline.
  assert.deepEqual(poolImportOptions({ discipline: "static_apnea", disciplineSource: "file" }), {
    createWorkout: true,
    createWorkoutKind: "pool",
  });
  assert.deepEqual(
    poolImportOptions({ discipline: "constant_weight", disciplineSource: "user" }),
    { createWorkout: true, createWorkoutKind: "pool" },
    "never a depth discipline on a pool upload",
  );
});

test("discipline_required is recognised from the error envelope", () => {
  const required = { status: 400, details: { reason: "discipline_required", uploadId: "u" } };
  assert.equal(isDisciplineRequired(required), true);
  assert.equal(isDisciplineRequired({ status: 400, details: null }), false);
  assert.equal(isDisciplineRequired({ status: 409, details: { reason: "discipline_required" } }), false);
  assert.equal(isDisciplineRequired(null), false);
});

test("every pool discipline has a label", () => {
  for (const discipline of POOL_DISCIPLINES) assert.ok(POOL_DISCIPLINE_LABELS[discipline]?.code);
});

test("a session with no recorded discipline and no plan arrives as DYNB, and says so on upload", () => {
  assert.equal(DEFAULT_POOL_DISCIPLINE, "dynamic_apnea_with_bifins");
  const tag = initialPoolTag({ discipline: null, planned: false });
  assert.deepEqual(tag, { discipline: "dynamic_apnea_with_bifins", disciplineSource: "default" });
  // The server has nothing else to file it by, so the default goes up with the bytes.
  assert.equal(poolImportOptions(tag).discipline, "dynamic_apnea_with_bifins");
  assert.equal(needsDiscipline({ kind: "pool", ...tag, planned: false }), false);
});

test("a recorded discipline wins, and a plan is left to decide", () => {
  assert.deepEqual(initialPoolTag({ discipline: "static_apnea", planned: true }), {
    discipline: "static_apnea",
    disciplineSource: "file",
  });
  assert.deepEqual(initialPoolTag({ discipline: null, planned: true }), {
    discipline: null,
    disciplineSource: null,
  });
  assert.equal(poolImportOptions({ discipline: null, disciplineSource: null }).discipline, undefined);
});
