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
    /** Hard stop so a bad filter can never walk the user's whole history. */
    maxPages: 20,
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
    /** Pause between activities. A first sync can be dozens of downloads; do not hammer. */
    throttleMs: 800,
    /** Refuse to start a run larger than this — a runaway filter should not upload a history. */
    maxActivitiesPerRun: 100,
  },
};
