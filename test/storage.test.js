import assert from "node:assert/strict";
import test from "node:test";

import { installChromeStub } from "./helpers/chrome-stub.js";

// storage.js reads `chrome` at call time, not import time, so the stub has to be installed
// before the module is imported but only needs to be re-installed per test to reset state.
installChromeStub();
const {
  KEYS,
  acquireRun,
  beginRun,
  releaseRun,
  renewRun,
  markPairingExpired,
  patchRun,
  read,
  rememberCreatedWorkout,
  searchSourceOf,
  setDiscipline,
  syncedThroughKey,
  updateItem,
  write,
} = await import("../src/lib/storage.js");

const batchWith = (items) => ({
  id: "b1",
  order: Object.keys(items),
  items,
});

test("updateItem serializes concurrent read-modify-writes", async () => {
  const store = installChromeStub({
    [KEYS.batch]: batchWith({
      a: { activityId: "a", state: "discovered" },
      b: { activityId: "b", state: "discovered" },
    }),
  });

  // Both patch a different item of the same stored object. Unserialized, the second write
  // puts back a copy that never saw the first and one of the two updates vanishes.
  await Promise.all([
    updateItem("a", { uploadId: "up-a" }),
    updateItem("b", { uploadId: "up-b" }),
  ]);

  const batch = store.peek(KEYS.batch);
  assert.equal(batch.items.a.uploadId, "up-a");
  assert.equal(batch.items.b.uploadId, "up-b");
});

test("updateItem returns the merged item, and null when the batch is gone", async () => {
  installChromeStub({
    [KEYS.batch]: batchWith({ a: { activityId: "a", diveCount: null } }),
  });
  assert.equal((await updateItem("a", { diveCount: 12 })).diveCount, 12);
  assert.equal(await updateItem("nope", { diveCount: 1 }), null);

  installChromeStub();
  assert.equal(await updateItem("a", { diveCount: 12 }), null);
});

test("markPairingExpired only marks the code that is still on screen", async () => {
  const store = installChromeStub({
    [KEYS.pairing]: { linkCode: "111111", expiresAt: Date.now() + 60_000 },
  });

  // The code being polled is the one in storage: mark it, and say so by returning it.
  const marked = await markPairingExpired("111111");
  assert.equal(marked.expired, true);
  assert.equal(store.peek(KEYS.pairing).expired, true);
});

test("markPairingExpired leaves a replacement code alone", async () => {
  const store = installChromeStub({
    [KEYS.pairing]: { linkCode: "222222", expiresAt: Date.now() + 60_000 },
  });

  // "Start over" replaced 111111 with 222222 while the old loop was still in flight. The
  // old code's 404 must not expire the fresh code the user is reading off the screen.
  const marked = await markPairingExpired("111111");
  assert.equal(marked, null, "a superseded code reports that it wrote nothing");
  assert.equal(store.peek(KEYS.pairing).expired, undefined);
  assert.equal(store.peek(KEYS.pairing).linkCode, "222222");
});

test("markPairingExpired is a no-op once pairing succeeded and the record was removed", async () => {
  const store = installChromeStub();
  assert.equal(await markPairingExpired("111111"), null);
  assert.equal(store.has(KEYS.pairing), false, "never resurrects a consumed pairing");
});

test("patchRun does not resurrect a run that was torn down", async () => {
  const store = installChromeStub();

  // Disconnect, reset and a revoked key all delete the run. Anything still in flight then
  // patched it back, and the popup decides its entire view from run.phase — so a brand-new
  // connection opened onto a finished run with no batch behind it.
  assert.equal(await patchRun({ phase: "done", finishedAt: 1 }), null);
  assert.equal(store.has(KEYS.run), false);
});

test("patchRun merges into a run that exists", async () => {
  const store = installChromeStub();
  await beginRun({ phase: "discovering", error: null });

  const next = await patchRun({ phase: "uploading", total: 4 });
  assert.deepEqual(next, { phase: "uploading", error: null, total: 4 });
  assert.equal(store.peek(KEYS.run).total, 4);
});

test("rememberCreatedWorkout writes nothing once the run is gone", async () => {
  const store = installChromeStub();

  // A uuid recorded against a run nobody can see is worse than a lost one: the next window
  // reads it as "created by this run" and hides that workout from its own candidates, so a
  // dive silently creates a second workout on a day that already had one.
  assert.equal(await rememberCreatedWorkout("w-1"), null);
  assert.equal(store.has(KEYS.runCreatedWorkoutIds), false);

  await beginRun({ phase: "uploading" });
  assert.deepEqual(await rememberCreatedWorkout("w-1"), ["w-1"]);
  assert.deepEqual(await rememberCreatedWorkout("w-1"), ["w-1"], "ids do not duplicate");
});

test("setDiscipline goes through the same chain as the run's item writes", async () => {
  const store = installChromeStub({
    [KEYS.batch]: batchWith({
      a: { activityId: "a", state: "discovered", discipline: "constant_weight" },
      b: { activityId: "b", state: "discovered", discipline: "constant_weight" },
    }),
  });

  // The popup retags a session while a run patches rows. Outside the chain, this whole-
  // object write puts back a batch that never saw the upload ids.
  await Promise.all([
    setDiscipline({ activityId: "a", discipline: "free_immersion" }),
    updateItem("a", { uploadId: "up-a" }),
    updateItem("b", { uploadId: "up-b" }),
  ]);

  const batch = store.peek(KEYS.batch);
  assert.equal(batch.items.a.discipline, "free_immersion");
  assert.equal(batch.items.b.discipline, "constant_weight", "only the named row changes");
  assert.equal(batch.items.a.uploadId, "up-a");
  assert.equal(batch.items.b.uploadId, "up-b");
});

test("applyToAll retags every session that has not gone up yet", async () => {
  const store = installChromeStub({
    [KEYS.batch]: batchWith({
      a: { activityId: "a", state: "discovered", discipline: "constant_weight" },
      b: { activityId: "b", state: "skipped", discipline: "constant_weight" },
      // Already uploaded: its discipline is on the server now, so changing the label here
      // would only make the popup disagree with the workout.
      c: { activityId: "c", state: "done", discipline: "constant_weight" },
    }),
  });

  await setDiscipline({ discipline: "hang", applyToAll: true });

  const batch = store.peek(KEYS.batch);
  assert.equal(batch.items.a.discipline, "hang");
  assert.equal(batch.items.b.discipline, "hang");
  assert.equal(batch.items.c.discipline, "constant_weight", "a synced row keeps its tag");
});

test("acquireRun lets exactly one of two concurrent attempts through", async () => {
  const store = installChromeStub();
  await beginRun({ phase: "reviewing" });

  // Two START_UPLOAD messages landing together — a second popup, or a click racing the
  // alarm's resume. Both used to pass, because the guard they tested was set three awaits
  // later, and then the first to finish cleared it for the one still running.
  const [first, second] = await Promise.all([
    acquireRun("attempt-1", "worker", { phase: "uploading", total: 3 }),
    acquireRun("attempt-2", "worker", { phase: "uploading", total: 3 }),
  ]);

  const winners = [first, second].filter(Boolean);
  assert.equal(winners.length, 1, "exactly one claim succeeds");
  assert.equal(store.peek(KEYS.run).lease.token, winners[0].lease.token);
});

test("acquireRun claims a run whose holder stopped beating", async () => {
  const store = installChromeStub();
  await beginRun({
    phase: "uploading",
    lease: { token: "gone", workerId: "old", startedAt: 0, heartbeatAt: 0 },
  });

  const claimed = await acquireRun("fresh", "new-worker", { phase: "uploading" });
  assert.equal(claimed.lease.token, "fresh", "an evicted worker's run can be taken over");
  assert.equal(store.peek(KEYS.run).lease.workerId, "new-worker");
});

test("acquireRun refuses while the holder is alive", async () => {
  await beginRun({
    phase: "uploading",
    lease: { token: "live", workerId: "w", startedAt: Date.now(), heartbeatAt: Date.now() },
  });
  assert.equal(await acquireRun("other", "w2", { phase: "uploading" }), null);
});

test("acquireRun starts from nothing when there is no run at all", async () => {
  installChromeStub();
  const claimed = await acquireRun("t", "w", { phase: "uploading", total: 1 });
  assert.equal(claimed.total, 1);
});

test("renew and release only work while the lease is ours", async () => {
  installChromeStub();
  await acquireRun("mine", "w", { phase: "uploading" });

  assert.equal(await renewRun("mine"), true);
  // A dispossessed attempt must not keep beating: it would hold the record of a run that
  // has moved on, and the worker actually doing the work would look dead.
  assert.equal(await renewRun("someone-else"), false);
  assert.equal(await releaseRun("someone-else"), false);

  assert.equal(await releaseRun("mine"), true);
  assert.equal((await read(KEYS.run)).lease, null);
  assert.equal((await read(KEYS.run)).phase, "uploading", "releasing keeps the run itself");
});

test("renewRun moves the heartbeat forward", async () => {
  installChromeStub();
  await acquireRun("t", "w", { phase: "uploading" });
  const before = (await read(KEYS.run)).lease.heartbeatAt;

  await new Promise((r) => setTimeout(r, 2));
  await renewRun("t");
  assert.ok((await read(KEYS.run)).lease.heartbeatAt > before);
});

test("write and read round-trip through the stub", async () => {
  installChromeStub();
  await write(KEYS.syncedThrough, "2024-05-01T00:00:00.000Z");
  assert.equal(await read(KEYS.syncedThrough), "2024-05-01T00:00:00.000Z");
  assert.equal(await read(KEYS.profile), null);
  assert.equal(await read(KEYS.profile, "fallback"), "fallback");
});

test("apply to all stays within the session's kind", async () => {
  const store = installChromeStub({
    [KEYS.batch]: batchWith({
      dive: { activityId: "dive", state: "discovered", discipline: "constant_weight" },
      legacy: { activityId: "legacy", state: "discovered", discipline: "constant_weight" },
      pool1: { activityId: "pool1", kind: "pool", state: "discovered", discipline: null },
      pool2: { activityId: "pool2", kind: "pool", state: "discovered", discipline: "dynamic_apnea", disciplineSource: "file" },
      sent: { activityId: "sent", kind: "pool", state: "done", discipline: "dynamic_apnea" },
    }),
  });

  await setDiscipline({ discipline: "static_apnea", applyToAll: true });
  let items = store.peek(KEYS.batch).items;
  assert.equal(items.pool1.discipline, "static_apnea");
  assert.equal(items.pool1.disciplineSource, "user");
  assert.equal(items.pool2.discipline, "static_apnea");
  assert.equal(items.sent.discipline, "dynamic_apnea", "an uploaded session is never retagged");
  assert.equal(items.dive.discipline, "constant_weight", "a pool discipline never lands on a dive");
  assert.equal(items.legacy.discipline, "constant_weight", "a row with no kind is a dive");

  await setDiscipline({ discipline: "free_immersion", applyToAll: true });
  items = store.peek(KEYS.batch).items;
  assert.equal(items.dive.discipline, "free_immersion");
  assert.equal(items.legacy.discipline, "free_immersion");
  assert.equal(items.pool1.discipline, "static_apnea", "a depth discipline never lands on a pool session");
});

test("a single pick refuses a discipline of the other kind", async () => {
  const store = installChromeStub({
    [KEYS.batch]: batchWith({
      pool: { activityId: "pool", kind: "pool", state: "discovered", discipline: null },
    }),
  });
  await setDiscipline({ activityId: "pool", discipline: "constant_weight" });
  assert.equal(store.peek(KEYS.batch).items.pool.discipline, null);
});

test("each search source keeps its own synced-through marker", () => {
  assert.equal(syncedThroughKey("dives"), KEYS.syncedThrough);
  assert.equal(syncedThroughKey("app"), KEYS.syncedThroughApp);
  // A batch from before sources existed was a dive search.
  assert.equal(syncedThroughKey(undefined), KEYS.syncedThrough);
  assert.notEqual(KEYS.syncedThrough, KEYS.syncedThroughApp);
  assert.equal(searchSourceOf("app"), "app");
  assert.equal(searchSourceOf("anything"), "dives");
  assert.equal(searchSourceOf(null), "dives");
});
