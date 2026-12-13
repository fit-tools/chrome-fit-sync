/**
 * Content script — isolated world on connect.garmin.com.
 *
 * Everything that touches Garmin runs here, same-origin, inside the session the
 * user already has open. Two jobs:
 *
 *   1. list the user's own dive activities
 *   2. download one activity's *original* FIT (the "Export Original" file)
 *
 * Both are the account owner reading their own data. Nothing Garmin-side ever
 * leaves this script except the FIT bytes and the activity metadata the popup
 * shows.
 *
 * Content scripts cannot import ES modules. Values shared with config.js therefore
 * either travel on the message (page size, page cap, the type allowlists) or are
 * duplicated below with a test pinning the copy to its original.
 */

const GARMIN_ORIGIN = "https://connect.garmin.com";

/**
 * Garmin Connect's own web app calls its services through a `/gc-api` prefix.
 * Hitting the bare service path (`/activitylist-service/...`) answers 403 even
 * with a valid session, which is what made this look like an auth problem.
 */
const GARMIN_API = `${GARMIN_ORIGIN}/gc-api`;

/* ------------------------------------------------------------------ *
 * Garmin API access
 * ------------------------------------------------------------------ */

/**
 * The CSRF token Garmin's services require, read from the `<meta name="csrf-token">`
 * the server renders into the page.
 *
 * Without this header every `/gc-api` call answers 403, which is easy to mistake for
 * an authentication problem: the request is otherwise byte-identical to the web app's
 * own, cookies and all. The value is stable per user and appears nowhere else — not in
 * a cookie, not in local or session storage, not in IndexedDB, and never in a response
 * — so the meta tag is the only place to get it.
 *
 * The selector matches any meta whose name mentions csrf, and a cookie of the same
 * shape is accepted as a fallback, so a rename on Garmin's side is survivable.
 */
function readCsrfToken() {
  const meta = document.querySelector('meta[name*="csrf" i]')?.content;
  if (meta) return meta;

  for (const part of document.cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (!/csrf/i.test(part.slice(0, separator).trim())) continue;
    const value = decodeURIComponent(part.slice(separator + 1).trim());
    if (value) return value;
  }
  return null;
}

/**
 * Fetches a Garmin service URL same-origin, on the session cookies the browser
 * already holds, plus the page's CSRF token.
 *
 * There is no bearer token involved: the web app's own requests carry no
 * `Authorization` header at all, so neither do these. Nothing patches `fetch`,
 * reads the page's JavaScript state, or observes its traffic.
 */
async function garminFetch(url) {
  const headers = {};
  const csrf = readCsrfToken();
  if (csrf) headers["connect-csrf-token"] = csrf;

  const response = await fetch(url, { credentials: "include", headers });
  return { response };
}

/**
 * Garmin writes `startTimeGMT` as `"YYYY-MM-DD HH:mm:ss"` — UTC, but with no zone marker,
 * so a bare `Date.parse` would read it as local time. Mirrored in sources/garmin.js.
 * @returns {number | null} epoch milliseconds
 */
function parseGarminUtc(value) {
  if (!value) return null;
  const normalised = String(value).trim().replace(" ", "T");
  const ms = Date.parse(
    /[zZ]|[+-]\d{2}:?\d{2}$/.test(normalised) ? normalised : `${normalised}Z`,
  );
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Where one activity falls relative to the window: "take", "skip", or "stop" walking.
 *
 * Mirrored from lib/activity-window.js, which is the canonical copy and the tested one — a
 * content script runs in an isolated world and cannot import ES modules. Keep the two in
 * step; the reasoning behind each branch is written out over there.
 */
function placeActivity(startedMs, { fromMs = null, toMs = null } = {}) {
  if (startedMs === null || startedMs === undefined || Number.isNaN(startedMs)) return "skip";
  if (fromMs !== null && startedMs < fromMs) return "stop";
  if (toMs !== null && startedMs >= toMs) return "skip";
  return "take";
}

/**
 * Whether one activity is a freedive we can import.
 *
 * The allowlist arrives on the message rather than being duplicated here — see
 * lib/activity-type.js for which keys are on it and why it is exact rather than a pattern.
 */
function isDiveActivity(activity, typeKeys) {
  const typeKey = activity?.activityType?.typeKey;
  return typeof typeKey === "string" && typeKeys.includes(typeKey);
}

/**
 * Whether an activity's detail carries Connect IQ developer fields.
 *
 * Mirrored from lib/activity-type.js (`hasConnectIqData`), the canonical and tested copy.
 */
function hasConnectIqData(measurements) {
  return Array.isArray(measurements) && measurements.length > 0;
}

/**
 * The Connect IQ fields Garmin shows for one activity, or null when it has none.
 *
 * The activity list does not carry them; only the detail does. A JSON read, where checking
 * the FIT instead would mean downloading every "other" activity — strength sessions and
 * all — and a Freediver session's file runs to megabytes.
 */
async function connectIqMeasurements(activityId) {
  const { response } = await garminFetch(`${GARMIN_API}/activity-service/activity/${activityId}`);
  if (!response.ok) {
    throw new Error(
      `Garmin activity details failed (${response.status}). ` +
        (response.status === 401
          ? "Open connect.garmin.com and sign in, then try again."
          : "Reload the Garmin Connect tab and try again."),
    );
  }
  const detail = await response.json();
  return detail?.connectIQMeasurements ?? null;
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping the input order. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(lanes);
  return results;
}

/** How many activity details are read at once while checking app candidates. */
const DETAIL_CONCURRENCY = 4;

/**
 * Walks the activity list newest-first and returns the dive activities inside a window.
 *
 * Garmin's list is ordered newest first with no date filter, so a window is reached by
 * skipping everything newer than `to` and stopping once we drop below `from`. Backfilling
 * an old window therefore costs a walk over everything more recent than it — which is why
 * running out of pages has to be reported rather than passed off as the end of the list.
 *
 * Two kinds come back. `depth`: a Garmin freedive (`typeKeys`). `pool`: an activity of one
 * of `appTypeKeys` whose detail carries Connect IQ data — a Freediver Garmin app session as
 * far as can be told without its file. The run downloads it and checks the bytes before
 * anything is uploaded (lib/pool-session.js).
 *
 * @param {{ from?: string, to?: string, pageSize: number, maxPages: number,
 *   typeKeys: string[], appTypeKeys: string[] }} options `from` and `to` are ISO instants;
 *   the window is half-open, `[from, to)`. Both type lists are sent by the background script.
 */
async function listDiveActivities({ from, to, pageSize, maxPages, typeKeys, appTypeKeys }) {
  const fromMs = from ? Date.parse(from) : null;
  const toMs = to ? Date.parse(to) : null;
  const dives = [];
  let scanned = 0;
  // Dive activities Garmin listed with no start time. They cannot be placed in any window,
  // so they are left out — and counted, because a list that quietly drops rows is the thing
  // this whole walk is careful not to produce.
  let undated = 0;
  // True when the walk stopped because it ran out of pages rather than out of activities.
  // The caller has to tell the user, or a partial list reads as a complete one.
  let reachedPageLimit = false;

  for (let page = 0; page < maxPages; page++) {
    const url =
      `${GARMIN_API}/activitylist-service/activities/search/activities` +
      `?limit=${pageSize}&start=${page * pageSize}`;
    const result = await garminFetch(url);

    if (!result.response.ok) {
      throw new Error(
        `Garmin activity list failed (${result.response.status}). ` +
          (result.response.status === 401
            ? "Open connect.garmin.com and sign in, then try again."
            : "Reload the Garmin Connect tab and try again."),
      );
    }

    const batch = await result.response.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    scanned += batch.length;

    let reachedCutoff = false;
    // In list order, so the page's rows come back newest first whatever the detail reads cost.
    const taken = [];
    for (const activity of batch) {
      const startedAtGMT = activity.startTimeGMT ?? null;
      const startedMs = parseGarminUtc(startedAtGMT);

      const placement = placeActivity(startedMs, { fromMs, toMs });
      if (placement === "stop") {
        reachedCutoff = true;
        break;
      }
      if (placement === "skip") {
        // Only dives are counted, so the number the popup shows means something to the user.
        if (startedMs === null && isDiveActivity(activity, typeKeys)) undated += 1;
        continue;
      }

      if (isDiveActivity(activity, typeKeys)) taken.push({ activity, kind: "depth" });
      else if (isDiveActivity(activity, appTypeKeys)) taken.push({ activity, kind: "candidate" });
    }

    const checked = await mapLimit(taken, DETAIL_CONCURRENCY, async (entry) => {
      if (entry.kind === "depth") return { ...entry, measurements: null };
      const measurements = await connectIqMeasurements(entry.activity.activityId);
      return hasConnectIqData(measurements) ? { ...entry, kind: "pool", measurements } : null;
    });

    for (const entry of checked) {
      if (!entry) continue;
      const { activity, kind, measurements } = entry;
      dives.push({
        activityId: String(activity.activityId),
        name: activity.activityName ?? null,
        typeKey: activity.activityType?.typeKey ?? null,
        kind,
        // Only the two session fields the popup reads (discipline, planned workout); the rest
        // of the app's measurements stay in Garmin.
        measurements:
          kind === "pool"
            ? measurements
                .filter((m) => m?.developerFieldNumber === 20 || m?.developerFieldNumber === 21)
                .map((m) => ({ developerFieldNumber: m.developerFieldNumber, value: m.value }))
            : null,
        /** UTC instant, but written without a zone marker — see parseGarminUtc. */
        startedAtGMT: activity.startTimeGMT ?? null,
        /** The dive computer's wall clock. Display only; never parsed as an instant. */
        startedAtLocal: activity.startTimeLocal ?? null,
      });
    }

    // A short page means Garmin has no more activities; the cutoff means we walked past
    // the requested window. Either is a real end. Running out of pages is not.
    if (reachedCutoff || batch.length < pageSize) break;
    if (page === maxPages - 1) reachedPageLimit = true;
  }

  return { dives, scanned, reachedPageLimit, undated };
}

/* ------------------------------------------------------------------ *
 * FIT download + zip extraction
 * ------------------------------------------------------------------ */

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // "PK\x03\x04"

function looksLikeZip(bytes) {
  return ZIP_MAGIC.every((byte, index) => bytes[index] === byte);
}

/** A FIT file carries the ASCII tag ".FIT" at offset 8 of its header. */
function looksLikeFit(bytes) {
  return (
    bytes[8] === 0x2e && bytes[9] === 0x46 && bytes[10] === 0x49 && bytes[11] === 0x54
  );
}

/**
 * Minimal zip reader: finds the first `.fit` member and returns its bytes.
 * Only the two methods Garmin's export uses are supported — stored (0) and
 * deflate (8), the latter via the platform's DecompressionStream.
 */
async function extractFitFromZip(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // End of central directory: scan back over the (max 64 KiB) comment field.
  let eocd = -1;
  const scanFloor = Math.max(0, bytes.length - 66_000);
  for (let i = bytes.length - 22; i >= scanFloor; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error("Garmin export is not a readable zip");

  const entryCount = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);

  for (let entry = 0; entry < entryCount; entry++) {
    if (view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("Corrupt zip central directory");
    }
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 46, offset + 46 + nameLength),
    );

    if (name.toLowerCase().endsWith(".fit")) {
      // The local header repeats the name and carries its own extra field.
      if (view.getUint32(localOffset, true) !== 0x04034b50) {
        throw new Error("Corrupt zip local header");
      }
      const localNameLength = view.getUint16(localOffset + 26, true);
      const localExtraLength = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const data = bytes.subarray(dataStart, dataStart + compressedSize);

      if (method === 0) return { name, bytes: data };
      if (method === 8) {
        const stream = new Blob([data])
          .stream()
          .pipeThrough(new DecompressionStream("deflate-raw"));
        const inflated = await new Response(stream).arrayBuffer();
        return { name, bytes: new Uint8Array(inflated) };
      }
      throw new Error(`Unsupported zip compression method ${method}`);
    }

    offset += 46 + nameLength + extraLength + commentLength;
  }

  throw new Error("Garmin export contained no .fit file");
}

/** base64 so the bytes survive chrome.runtime structured messaging. */
function toBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Downloads one activity's original export and returns the FIT inside it.
 * This is the same URL the "Export Original" button uses — plain cookie auth.
 */
async function fetchActivityFit(activityId) {
  const url = `${GARMIN_API}/download-service/files/activity/${activityId}`;
  const { response } = await garminFetch(url);
  if (!response.ok) {
    throw new Error(`Garmin export failed (${response.status})`);
  }

  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  if (looksLikeZip(bytes)) {
    const fit = await extractFitFromZip(buffer);
    return { fileName: fit.name, base64: toBase64(fit.bytes) };
  }
  if (looksLikeFit(bytes)) {
    return { fileName: `${activityId}.fit`, base64: toBase64(bytes) };
  }
  throw new Error("Garmin returned neither a zip nor a FIT file");
}

/* ------------------------------------------------------------------ *
 * Message bridge
 * ------------------------------------------------------------------ */

const handlers = {
  PING: async () => ({ ready: true }),
  LIST_DIVES: (message) =>
    listDiveActivities({
      from: message.from,
      to: message.to,
      pageSize: message.pageSize ?? 50,
      maxPages: message.maxPages ?? 60,
      typeKeys: message.typeKeys ?? ["apnea_diving"],
      appTypeKeys: message.appTypeKeys ?? [],
    }),
  FETCH_FIT: (message) => fetchActivityFit(message.activityId),
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) return false;

  handler(message)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: String(error?.message ?? error) }));
  return true; // keep the channel open for the async reply
});
