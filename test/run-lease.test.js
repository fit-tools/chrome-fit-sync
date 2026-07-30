import assert from "node:assert/strict";
import test from "node:test";

import { LEASE_RENEW_MS, LEASE_TTL_MS, claimable, leaseState } from "../src/lib/run-lease.js";

const NOW = 1_700_000_000_000;
const lease = (token, heartbeatAt) => ({ token, workerId: "w", startedAt: NOW, heartbeatAt });

test("no lease is free", () => {
  assert.equal(leaseState(null, { token: "t", now: NOW }), "free");
  assert.equal(leaseState(undefined, { token: "t", now: NOW }), "free");
  assert.equal(leaseState({ token: null }, { token: "t", now: NOW }), "free");
});

test("a live lease is mine only to the token that holds it", () => {
  const held = lease("t1", NOW);
  assert.equal(leaseState(held, { token: "t1", now: NOW }), "mine");
  assert.equal(leaseState(held, { token: "t2", now: NOW }), "held");
});

test("a second attempt in the same worker cannot steal a live lease", () => {
  // The failure this prevents: two START_UPLOAD messages arrive in the same worker
  // generation, so any identity keyed on the worker reads as "mine" for both and both
  // pipelines run over the same batch.
  const held = lease("attempt-1", NOW);
  assert.equal(claimable(leaseState(held, { token: "attempt-2", now: NOW })), false);
});

test("a lease goes stale only after the full TTL", () => {
  const held = lease("t1", NOW);
  const at = (elapsed) => leaseState(held, { token: null, now: NOW + elapsed });

  assert.equal(at(LEASE_TTL_MS - 1), "held");
  assert.equal(at(LEASE_TTL_MS), "held", "the boundary itself still counts as alive");
  assert.equal(at(LEASE_TTL_MS + 1), "stale");
});

test("the TTL leaves room for several missed beats", () => {
  // Too short is the dangerous direction: a live worker held up on one slow download gets
  // judged dead, a second run starts beside it, and both create a workout for every dive
  // they reach. Too long only delays a resume.
  assert.ok(LEASE_TTL_MS >= LEASE_RENEW_MS * 3, "at least three heartbeats of slack");
  assert.ok(LEASE_RENEW_MS < 30_000, "must beat before MV3's idle timeout, which it also resets");
});

test("a heartbeat in the future reads as alive, not expired", () => {
  // A laptop waking up or an NTP correction moves the clock backwards relative to a stamp
  // already written. Reading that as expiry would kill healthy runs at exactly the moment a
  // long backfill is most likely to be mid-flight.
  const fromTheFuture = lease("t1", NOW + 60_000);
  assert.equal(leaseState(fromTheFuture, { token: null, now: NOW }), "held");
});

test("the resume path, which carries no token, never sees its own lease as mine", () => {
  const held = lease("t1", NOW);
  assert.equal(leaseState(held, { token: null, now: NOW }), "held");
});

test("claimable covers free, mine and stale — and nothing else", () => {
  assert.deepEqual(
    ["free", "mine", "stale", "held"].map(claimable),
    [true, true, true, false],
  );
});
