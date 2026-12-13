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
import { DIVE_ACTIVITY_TYPE_KEYS, FREEDIVER_APP_TYPE_KEYS } from "./lib/activity-type.js";

const ENVIRONMENT = "production";

const API_BASES = {
  local: "http://localhost:3001",
  staging: "https://api-staging.freediver.club",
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
     * Garmin activity typeKeys we treat as freedives — an exact allowlist, not a
     * pattern. The reasoning, and what a substring match let through, is written out
     * in lib/activity-type.js; change it there.
     */
    diveTypeKeys: DIVE_ACTIVITY_TYPE_KEYS,
    /**
     * Garmin typeKeys a Freediver Garmin app session can carry. Listed, then checked twice
     * (Connect IQ data in the detail, then the FIT itself) — see lib/pool-session.js.
     */
    appTypeKeys: FREEDIVER_APP_TYPE_KEYS,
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
    concurrency: 4,
    // There is deliberately no cap on dives per run: whatever a window holds gets synced.
    // The only bound on a search is `garmin.maxPages` above, which limits how far back the
    // *activity* walk reads, and is reported when hit rather than truncating in silence.
    /**
     * Where "new dives only" starts from when the user has never synced. The popup's spans
     * ("1 year", "10 years") are relative to today and do not use this; it is only the floor
     * for the watermark search on a fresh install.
     */
    historyStart: "2024-01-01",
  },
};
