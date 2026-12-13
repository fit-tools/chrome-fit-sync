/**
 * Garmin Connect source — the service-worker half.
 *
 * All Garmin traffic happens in `content.js`, same-origin inside the session the user
 * already has open; this module only finds that tab, talks to it, and normalises what
 * comes back. Keeping the seam here means a second source (another watch vendor, a file
 * drop) only has to expose `listDives` / `fetchFit`.
 */

import { config } from "../config.js";
import { searchTypeKeys } from "../lib/activity-type.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One ping. Resolves false rather than throwing when nothing is listening. */
async function isAlive(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: "PING" });
    return pong?.ok === true;
  } catch {
    return false;
  }
}

/**
 * A Garmin Connect tab with a live content script.
 *
 * Every open Garmin tab is tried, not just the first: a stale tab left in another window
 * would otherwise be picked and then waited on for twenty seconds while a perfectly good
 * one sat next to it.
 *
 * A tab whose content script does not answer is usually not a broken tab — reloading the
 * extension orphans the scripts already injected into open tabs, and the old copy cannot
 * reply. That needs a tab reload, which is a different instruction from "sign in", so the
 * two cases report differently.
 */
export async function ensureTab() {
  const open = await openGarminTabs();

  for (const tab of open) {
    if (await isAlive(tab.id)) return tab.id;
  }

  if (open.length > 0) {
    throw new Error(
      open.length === 1
        ? "The Garmin Connect tab is running an old copy of the extension. Reload that tab and try again."
        : `None of the ${open.length} open Garmin Connect tabs answered. Reload one and try again.`,
    );
  }

  // No Garmin tab at all — open one and wait for it to come up.
  const tab = await chrome.tabs.create({ url: config.garmin.activitiesUrl, active: false });
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await isAlive(tab.id)) return tab.id;
      await sleep(500);
    }
  } catch (error) {
    await closeQuietly(tab.id);
    throw error;
  }
  // Left open, the tab accumulates: this is reached whenever the user is signed out, and
  // every retry would add another one behind whatever they are actually doing.
  await closeQuietly(tab.id);
  throw new Error(
    "Opened connect.garmin.com but it never responded. Check that you are signed in.",
  );
}

/**
 * Garmin Connect tabs the extension can talk to.
 *
 * Filtering by url needs either the `tabs` permission or a host permission covering those
 * URLs, and the manifest declares the host permission — which is the narrower of the two,
 * and avoids the "read your browsing history" warning that `tabs` puts on the install
 * dialog. If a browser ever disagrees, an empty list is the safe answer: the caller opens
 * its own tab, which costs the user a duplicate tab rather than a broken sync.
 */
async function openGarminTabs() {
  try {
    return await chrome.tabs.query({ url: `${config.garmin.origin}/*` });
  } catch {
    return [];
  }
}

async function closeQuietly(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // Already gone, or the user closed it. Nothing to do either way.
  }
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
 * The user's dive activities inside a window, newest first: Garmin freedives (`kind: "depth"`)
 * and likely Freediver app sessions (`kind: "pool"`, with their `measurements`).
 *
 * @param {{ tabId: number, from?: string, to?: string, source?: string }} options ISO
 *   instants; the window is half-open, `[from, to)`. `source`: "dives" (Garmin freedives,
 *   the default) or "app" (Freediver app sessions) — see `searchTypeKeys`.
 * @returns {Promise<{ dives: object[], scanned: number, reachedPageLimit: boolean,
 *   undated: number }>} Both of the last two mean the list is not the whole window, and the
 *   caller must say so: `reachedPageLimit` that the walk ran out of pages before reaching
 *   `from`, and `undated` that Garmin listed dives with no start time, which cannot be
 *   placed in a window at all.
 */
export async function listDives({ tabId, from, to, source }) {
  const result = await ask(tabId, {
    type: "LIST_DIVES",
    from: from || undefined,
    to: to || undefined,
    pageSize: config.garmin.pageSize,
    maxPages: config.garmin.maxPages,
    ...searchTypeKeys(source, config.garmin),
  });
  return {
    ...result,
    dives: result.dives.map((dive) => ({
      ...dive,
      // A content script from before pool sessions existed sends no kind; everything it
      // listed was a Garmin freedive.
      kind: dive.kind === "pool" ? "pool" : "depth",
      startedAt: parseGarminUtc(dive.startedAtGMT ?? dive.startedAt),
    })),
  };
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
