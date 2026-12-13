/**
 * fit-import — the PURE calculations. No DOM, no network, no clock (except an
 * injectable `now`).
 *
 * Ported from `web/planner-plus100/src/components/fit-import/fitImportLogic.ts`, itself a
 * 1:1 port of client-v2 / Android `FitImportLogic.kt`. Preflight, device-local day windows
 * (incl. DST), candidate filtering/order, duplicate routing and the association-discipline
 * rule must stay identical across clients — when the planner's copy changes, change this
 * one in the same breath.
 *
 * Deliberately omitted here (UI-only in the planner): `FIT_ACCEPT`, `disciplineCodeKey`.
 */

/**
 * 30 MiB — the max FIT upload, enforced locally before upload (server stays authoritative).
 * The API raised it from 8 MiB (dive-import v34): a Freediver app session with native IMU is
 * about 10 MB an hour, and a real 45-minute one measured 7.8 MB.
 */
export const MAX_FIT_BYTES = 30 * 1024 * 1024;

/** Bytes of the FIT header needed for the local signature check (`.FIT` at offset 8). */
export const FIT_HEADER_BYTES = 12;

/** The depth disciplines a dive can carry, in the canonical picker order. */
export const DEPTH_DISCIPLINES = [
  "constant_weight",
  "constant_weight_with_bifins",
  "free_immersion",
  "constant_weight_no_fins",
  "hang",
  "other",
];

/**
 * What a session is tagged with until the user says otherwise.
 *
 * A FIT file does not record the discipline, and the alternative to a default is a question
 * that has to be answered before anything can be uploaded. CWTB (bifins) is the default the
 * product chose; every row shows its tag, and a tag can be changed here or in the destination
 * afterwards — so a default is honest as long as it is visible, which it is.
 */
export const DEFAULT_DISCIPLINE = "constant_weight_with_bifins";

/** Short code, full name, and the planner's hue for each discipline. */
export const DISCIPLINE_LABELS = {
  constant_weight: { code: "CWT", name: "constant weight", color: "#EF4444" },
  constant_weight_with_bifins: { code: "CWTB", name: "bifins", color: "#EC4899" },
  free_immersion: { code: "FIM", name: "free immersion", color: "#6366F1" },
  constant_weight_no_fins: { code: "CNF", name: "no fins", color: "#F59E0B" },
  hang: { code: "Hang", name: "hang", color: "#14B8A6" },
  other: { code: "Other", name: "other", color: "#6B7280" },
};

/** Map a wire discipline string to a depth discipline, or null when it is not one. */
export function depthDisciplineOf(name) {
  return name != null && DEPTH_DISCIPLINES.includes(name) ? name : null;
}

/**
 * Local FIT signature/size check: at least 12 bytes, ASCII `.FIT` at byte offsets 8–11,
 * and no bigger than `MAX_FIT_BYTES`. CRC + dive detection stay authoritative on the server.
 * @returns {{ valid: boolean, reason: "invalid" | "too_large" | null }}
 */
export function validateFitPreflight(size, header) {
  if (size > MAX_FIT_BYTES) return { valid: false, reason: "too_large" };
  if (size < FIT_HEADER_BYTES || header.length < FIT_HEADER_BYTES) {
    return { valid: false, reason: "invalid" };
  }
  const signature = [0x2e, 0x46, 0x49, 0x54]; // ".FIT"
  const valid = signature.every((b, i) => header[i + 8] === b);
  return valid ? { valid: true, reason: null } : { valid: false, reason: "invalid" };
}

// --- Device-local day window (half-open instant interval, DST-correct) ---

function zoneOffsetMs(timeZone, date) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const map = {};
  for (const p of dtf.formatToParts(date)) if (p.type !== "literal") map[p.type] = Number(p.value);
  const asUTC = Date.UTC(map.year, map.month - 1, map.day, map.hour, map.minute, map.second);
  return asUTC - date.getTime();
}

function zonedWallTimeToUtc(y, mo, d, h, mi, zone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  const off1 = zoneOffsetMs(zone, new Date(guess));
  const utc = guess - off1;
  const off2 = zoneOffsetMs(zone, new Date(utc));
  return off2 === off1 ? new Date(utc) : new Date(guess - off2);
}

function localHourMinute(instant, zone) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  });
  const map = {};
  for (const p of dtf.formatToParts(instant)) if (p.type !== "literal") map[p.type] = Number(p.value);
  return { hour: map.hour, minute: map.minute };
}

/** The local calendar date (`YYYY-MM-DD`) of an instant in `zone`. */
export function localDateOf(instant, zone) {
  const dtf = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return dtf.format(instant); // en-CA → YYYY-MM-DD
}

/** ISO instant without milliseconds (`YYYY-MM-DDTHH:mm:ssZ`). */
export function isoZ(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The exact device-local day as a half-open instant interval, including 23/25-hour DST days.
 * @returns {{ startInclusive: Date, endExclusive: Date, hours: number }}
 */
export function localDayWindow(date, zone) {
  const [y, mo, d] = date.split("-").map(Number);
  const startInclusive = zonedWallTimeToUtc(y, mo, d, 0, 0, zone);
  const next = new Date(Date.UTC(y, mo - 1, d + 1));
  const endExclusive = zonedWallTimeToUtc(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate(),
    0,
    0,
    zone,
  );
  const hours = Math.round((endExclusive.getTime() - startInclusive.getTime()) / 3_600_000);
  return { startInclusive, endExclusive, hours };
}

/** The last instant inside the window (used as the inclusive `endDate` query bound). */
export function windowQueryEnd(w) {
  return new Date(w.endExclusive.getTime() - 1);
}

/** Whether an instant falls in the half-open window `[start, endExclusive)`. */
export function windowContains(w, instant) {
  return instant.getTime() >= w.startInclusive.getTime() && instant.getTime() < w.endExclusive.getTime();
}

/** Parse an ISO instant / offset date-time (the API forms), or null when blank/invalid. */
export function parseFitInstant(value) {
  if (value == null || String(value).trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/**
 * Filter the API's safe superset to the exact device-local day, then order
 * chronologically and stably (instant asc, uuid tiebreaker).
 */
export function candidateWorkouts(workouts, date, zone) {
  const window = localDayWindow(date, zone);
  return workouts
    .map((w) => ({ w, at: parseFitInstant(w.scheduled_at) }))
    .filter((x) => x.at != null && windowContains(window, x.at))
    .sort((a, b) => a.at.getTime() - b.at.getTime() || (a.w.uuid < b.w.uuid ? -1 : a.w.uuid > b.w.uuid ? 1 : 0))
    .map((x) => x.w);
}

// --- Duplicate routing + association discipline ---

/** A 409 with a `workoutId` opens that workout; without one it resumes matching. */
export function duplicateRoute(workoutId) {
  return workoutId == null ? "matching" : "already_imported";
}

/**
 * Existing dominant depth discipline is inherited (null request field); else a selection
 * is required.
 * @returns {{ discipline: string | null, valid: boolean }}
 */
export function associationDiscipline(dominant, selected) {
  if (dominant != null) return { discipline: null, valid: true };
  if (selected != null) return { discipline: selected, valid: true };
  return { discipline: null, valid: false };
}

// --- Quick-create ---

/**
 * The FIT's local wall-time on the selected date (else the current local time), as an ISO
 * instant. The workout's TIME comes from the FIT — the user only picks the day.
 */
export function quickCreateSchedule(startedAt, selectedDate, zone, now = new Date()) {
  const fit = parseFitInstant(startedAt);
  const { hour, minute } = localHourMinute(fit ?? now, zone);
  const [y, mo, d] = selectedDate.split("-").map(Number);
  return isoZ(zonedWallTimeToUtc(y, mo, d, hour, minute, zone));
}

/** A create timeout/network/5xx is ambiguous and must never be auto-posted again. */
export function isAmbiguousCreateFailure(code) {
  return code == null || code >= 500 || code === 408 || code === 429;
}
