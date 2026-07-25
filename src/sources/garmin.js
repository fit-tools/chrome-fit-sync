/**
 * Garmin Connect source — the service-worker half.
 *
 * All Garmin traffic happens in `content.js`, same-origin inside the session the user
 * already has open; this module only finds that tab, talks to it, and normalises what
 * comes back. Keeping the seam here means a second source (another watch vendor, a file
 * drop) only has to expose `listDives` / `fetchFit`.
 */

import { config } from "../config.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A Garmin Connect tab with a live content script.
 *
 * An existing tab is reused so the user's own navigation is not disturbed; otherwise one
 * is opened in the background. The ping loop matters because a freshly created tab has no
 * content script until the document is ready.
 */
export async function ensureTab() {
  const [existing] = await chrome.tabs.query({ url: `${config.garmin.origin}/*` });
  const tab =
    existing ??
    (await chrome.tabs.create({ url: config.garmin.activitiesUrl, active: false }));

  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { type: "PING" });
      if (pong?.ok) return tab.id;
    } catch {
      // Content script not injected yet — keep waiting.
    }
    await sleep(500);
  }
  throw new Error(
    "Could not reach connect.garmin.com. Open it, sign in, and try again.",
  );
}

/** sendMessage + unwrap the content script's {ok, data, error} envelope. */
async function ask(tabId, message) {
  const reply = await chrome.tabs.sendMessage(tabId, message);
  if (!reply?.ok) throw new Error(reply?.error ?? "The Garmin page did not respond");
  return reply.data;
}

/**
 * Garmin's list gives `startTimeGMT` as `"YYYY-MM-DD HH:mm:ss"` — UTC, but with no zone
 * marker, so `Date.parse` would read it as *local* time. Normalise explicitly.
 *
 * `startTimeLocal` is the dive computer's wall clock with no offset at all and is only
 * ever shown to the user, never parsed as an instant.
 */
export function parseGarminUtc(value) {
  if (!value) return null;
  const normalised = String(value).trim().replace(" ", "T");
  const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(normalised) ? normalised : `${normalised}Z`);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/**
 * The user's dive activities, newest first.
 * @param {{ tabId: number, since?: string }} options `since` is an ISO date; older
 *   activities stop the walk.
 */
export async function listDives({ tabId, since }) {
  const { dives } = await ask(tabId, {
    type: "LIST_DIVES",
    since: since || undefined,
    pageSize: config.garmin.pageSize,
    maxPages: config.garmin.maxPages,
  });
  return dives.map((dive) => ({
    ...dive,
    startedAt: parseGarminUtc(dive.startedAtGMT ?? dive.startedAt),
  }));
}

/**
 * One activity's original FIT.
 * @returns {Promise<{ fileName: string, bytes: Uint8Array }>}
 */
export async function fetchFit({ tabId, activityId }) {
  const { fileName, base64 } = await ask(tabId, { type: "FETCH_FIT", activityId });
  return { fileName, bytes: base64ToBytes(base64) };
}

/** The content script hands bytes over as base64 — structured messaging cannot carry a buffer. */
function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
