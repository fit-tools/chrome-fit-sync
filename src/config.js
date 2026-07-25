/**
 * Extension configuration.
 *
 * Fit Sync is a bridge: a *source* (Garmin Connect today) hands over the user's own
 * original FIT files, and a *destination provider* takes them. Nothing here is
 * destination-specific beyond the API base URLs — provider behaviour lives in
 * `providers/`.
 *
 * ENVIRONMENT selects which freediver.club API the extension talks to. It ships as
 * "production" and is deliberately a source constant, not a setting: the local and staging
 * endpoints are for developers editing this file, and are never surfaced in the popup. A
 * user must not be able to be talked into pointing their dives at another host.
 */
const ENVIRONMENT = "production";

const API_BASES = {
  local: "http://localhost:3001",
  staging: "https://api.staging.freediver.club",
  production: "https://api.freediver.club",
};

export const config = {
  environment: ENVIRONMENT,

  /** Shown in the service's device list, so the user can recognise and revoke it. */
  deviceName: "Fit Sync (Chrome)",

  providers: {
    freediver: {
      apiBase: API_BASES[ENVIRONMENT],
      /** Poll cadence while waiting for the user to approve a link code (matches the watch). */
      pairingPollIntervalMs: 2000,
    },
  },

  garmin: {
    origin: "https://connect.garmin.com",
    /** Where we send the user when no Garmin Connect tab is open. */
    activitiesUrl: "https://connect.garmin.com/modern/activities",
    /** Page size when walking the Garmin Connect activity list. */
    pageSize: 50,
    /**
     * How many pages of *activities* (not dives) the walk will read before stopping.
     * A diver with years of history has plenty of non-dive activities in between, so
     * this is deliberately generous; hitting it is reported rather than silently
     * treated as the end of the list.
     */
    maxPages: 60,
    /**
     * Garmin activity typeKeys we treat as dives. Connect nests these under the
     * "diving" parent; the list call returns the leaf typeKey, so match on
     * substrings rather than an exact enum we would have to chase.
     *
     * Mirrored in content.js — content scripts cannot import ES modules.
     */
    diveTypeKeyPatterns: ["diving", "apnea", "freedive"],
  },

  sync: {
    /** Pause between Garmin downloads. A first sync can be dozens of them; do not hammer. */
    throttleMs: 800,
    /**
     * How many dives may be in flight at once.
     *
     * Only the download is serialised — the upload and the workout matching that follow it
     * are the slow part and run concurrently, so a dive can be linking while the next is
     * still coming down from Garmin. Also bounds memory: at most this many FIT files are
     * held at a time.
     */
    concurrency: 5,
    /**
     * Most dives one run will handle. Backfilling years of history is done a window at a
     * time rather than in one enormous run, so this is a ceiling on a single window — and
     * when a window exceeds it the popup says so instead of presenting a truncated list
     * as the whole picture.
     */
    maxDivesPerRun: 100,
    /**
     * Width of one backfill window. The popup steps through history this much at a time.
     * 120 days from the history start below lands the first window on 2024-04-30.
     */
    windowDays: 120,
    /** Where a backfill starts when the user has never synced before. */
    historyStart: "2024-01-01",
  },
};
