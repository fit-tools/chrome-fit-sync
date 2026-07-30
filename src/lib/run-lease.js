/**
 * Who owns the upload run.
 *
 * The run used to be owned by a boolean in the service worker. MV3 evicts the worker
 * whenever it likes, so that boolean went back to `false` while the stored run record still
 * said `uploading` — and every decision keyed on it then got the wrong answer. Stop became
 * a no-op that also erased the flag the resume path checks, so the alarm brought the run
 * the user had just stopped back to life. Two upload messages arriving together both passed
 * the guard, and the first to finish cleared it for the other.
 *
 * Ownership therefore lives in storage, next to the run it describes, and is proven the only
 * way a worker that may be gone can prove anything: by having written recently.
 *
 * MV3 runs at most one service worker, so this is not a lock — nobody is competing for the
 * write. It is a way to ask whether the worker recorded as running still exists.
 */

/**
 * How long a lease survives without a heartbeat.
 *
 * The asymmetry is deliberate. Too short is the dangerous direction: a live worker held up
 * on one slow download would be judged dead, a second run would start beside it, and the two
 * would create a duplicate workout for every dive they both reached. Too long only delays a
 * resume — and that is already bounded by the service alarm, which Chrome will not run more
 * often than once a minute. So: three missed beats, and err towards believing the run.
 */
export const LEASE_TTL_MS = 45_000;

/**
 * How often the holder re-stamps it. Must stay comfortably under 30s: the renewal is a
 * storage write, which also resets MV3's idle timer, so the heartbeat is what keeps the
 * worker alive through a long run. That is load-bearing, not a side effect.
 */
export const LEASE_RENEW_MS = 15_000;

/**
 * @param lease the `lease` field of the stored run record, if any
 * @param token the caller's own lease token, or null when it has none (the resume path asks
 *   about a run it does not own, and must never see "mine")
 * @returns {"free"|"mine"|"stale"|"held"}
 */
export function leaseState(lease, { token, now }) {
  if (!lease || !lease.token) return "free";
  if (token && lease.token === token) return "mine";
  // A heartbeat in the future means the clock moved, not that the worker is from the future.
  // Reading that as expiry would kill every healthy run the moment a laptop woke up or an
  // NTP correction landed, which is exactly when a long backfill is most likely mid-flight.
  if (now < lease.heartbeatAt) return "held";
  return now - lease.heartbeatAt > LEASE_TTL_MS ? "stale" : "held";
}

/** Whether a run may be claimed: nobody holds it, it is already ours, or its holder is gone. */
export function claimable(state) {
  return state === "free" || state === "mine" || state === "stale";
}
