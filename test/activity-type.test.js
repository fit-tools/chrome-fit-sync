import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import {
  DIVE_ACTIVITY_TYPE_KEYS,
  FREEDIVER_APP_TYPE_KEYS,
  SEARCH_SOURCE,
  hasConnectIqData,
  isDiveActivity,
  searchTypeKeys,
} from "../src/lib/activity-type.js";

const activity = (typeKey) => ({ activityId: 1, activityType: { typeKey, parentTypeId: 60 } });

test("a freedive is taken", () => {
  assert.equal(isDiveActivity(activity("apnea_diving")), true);
});

test("scuba is not a freedive", () => {
  // The reason this list is an allowlist. A watch on default settings starts one of these on
  // any pressure change, and they carry a real depth profile — so nothing downstream rejects
  // them. They would import as freedive workouts the user never did.
  for (const typeKey of ["single_gas_diving", "multi_gas_diving", "gauge_diving", "ccr_diving"]) {
    assert.equal(isDiveActivity(activity(typeKey)), false, typeKey);
  }
});

test("pool apnea is not a freedive", () => {
  // No depth records, so the server answers 400 after the file has already been downloaded
  // and uploaded. Pool disciplines are not supported by this path.
  assert.equal(isDiveActivity(activity("pool_apnea")), false);
});

test("everything else is left alone", () => {
  for (const typeKey of ["lap_swimming", "open_water_swimming", "running", "diving", ""]) {
    assert.equal(isDiveActivity(activity(typeKey)), false, typeKey);
  }
});

test("a malformed activity is not a freedive", () => {
  // Garmin's list is not a schema we control; a missing type must read as "not a dive"
  // rather than throw halfway through a walk over sixty pages.
  for (const value of [null, undefined, {}, { activityType: {} }, { activityType: null }]) {
    assert.equal(isDiveActivity(value), false, JSON.stringify(value) ?? String(value));
  }
  assert.equal(isDiveActivity({ activityType: { typeKey: 60 } }), false, "non-string typeKey");
});

test("a caller may narrow the list but the default is the canonical one", () => {
  assert.deepEqual(DIVE_ACTIVITY_TYPE_KEYS, ["apnea_diving"]);
  assert.equal(isDiveActivity(activity("apnea_diving"), []), false);
});

test("the fallback inside content.js matches this list", () => {
  // content.js runs in an isolated world and cannot import ES modules, so the list travels to
  // it on the LIST_DIVES message. It keeps a literal fallback for the case where an older
  // background script sends none — and a fallback that drifts is a fallback that silently
  // widens what gets imported. This is what pins it.
  const source = readFileSync(new URL("../src/content.js", import.meta.url), "utf8");
  const match = source.match(/typeKeys:\s*message\.typeKeys\s*\?\?\s*(\[[^\]]*\])/);
  assert.ok(match, "content.js still defaults typeKeys");
  assert.deepEqual(JSON.parse(match[1].replace(/'/g, '"')), DIVE_ACTIVITY_TYPE_KEYS);
});

test("Freediver app sessions are looked for among Garmin's \"other\" activities only", () => {
  // Measured on a real account: every app session was listed as `other`, and so were 200-odd
  // strength and stretching sessions — which is why the type is only the first of three checks.
  assert.deepEqual(FREEDIVER_APP_TYPE_KEYS, ["other"]);
  assert.equal(isDiveActivity(activity("other"), FREEDIVER_APP_TYPE_KEYS), true);
  assert.equal(isDiveActivity(activity("apnea_diving"), FREEDIVER_APP_TYPE_KEYS), false);
});

test("only an activity with Connect IQ data is an app candidate", () => {
  assert.equal(hasConnectIqData([{ developerFieldNumber: 3, value: "2.0" }]), true);
  for (const value of [null, undefined, [], {}, "[]"]) {
    assert.equal(hasConnectIqData(value), false, JSON.stringify(value) ?? String(value));
  }
});

test("the copy of hasConnectIqData inside content.js agrees with this one", () => {
  const source = readFileSync(new URL("../src/content.js", import.meta.url), "utf8");
  const match = source.match(/function hasConnectIqData\(measurements\) \{[\s\S]*?\n\}/);
  assert.ok(match, "content.js still defines hasConnectIqData");
  const mirrored = new Function(`${match[0]}; return hasConnectIqData;`)();
  for (const value of [null, undefined, [], {}, "[]", [{}], [{ developerFieldNumber: 3 }]]) {
    assert.equal(mirrored(value), hasConnectIqData(value), JSON.stringify(value) ?? String(value));
  }
});

test("a search looks for one source at a time", () => {
  const keys = { diveTypeKeys: DIVE_ACTIVITY_TYPE_KEYS, appTypeKeys: FREEDIVER_APP_TYPE_KEYS };
  // A dive search must never pay for the per-activity detail reads the app check needs.
  assert.deepEqual(searchTypeKeys(SEARCH_SOURCE.dives, keys), {
    typeKeys: ["apnea_diving"],
    appTypeKeys: [],
  });
  assert.deepEqual(searchTypeKeys(SEARCH_SOURCE.app, keys), {
    typeKeys: [],
    appTypeKeys: ["other"],
  });
  assert.deepEqual(searchTypeKeys(undefined, keys), searchTypeKeys("dives", keys), "dives by default");
});
