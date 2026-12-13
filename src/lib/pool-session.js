/**
 * Freediver Garmin app sessions — the pure rules.
 *
 * The Freediver Connect IQ app (freediver-garmin) records pool sessions as ordinary Garmin
 * activities of sport `generic`, which Garmin Connect lists as `other`. The API reads them
 * as `pool` uploads (cloud-api dive-import v17+): no dive rows, the efforts become laps of
 * the executed session, and the upload is associated on the fly with
 * `POST /dives/import?createWorkout=true`. Nothing about them goes through the depth path —
 * no day matching, no depth discipline, no workout this extension creates.
 *
 * How a row gets here, cheapest step first (see content.js and freediver-app-fit.js):
 *   1. the activity list says `other`;
 *   2. its activity detail carries Connect IQ developer fields (`connectIQMeasurements`) —
 *      measured on real accounts, every app session has them and Garmin's own `other`
 *      activities (strength, stretching…) do not;
 *   3. the downloaded FIT passes `isFreediverAppFit`. Only this step is proof, and only a
 *      file that passes it is ever uploaded.
 *
 * Pure and dependency-free so it can be tested directly.
 */

/** The pool disciplines a session can be tagged with, in the app's own order (field 20). */
export const POOL_DISCIPLINES = [
  "dynamic_apnea",
  "dynamic_apnea_with_bifins",
  "dynamic_apnea_no_fins",
  "static_apnea",
];

/**
 * What a Freediver app session is tagged with when the app recorded no discipline and no
 * planned workout supplies one: DYNB (bifins), the pool counterpart of the dives' CWTB.
 */
export const DEFAULT_POOL_DISCIPLINE = "dynamic_apnea_with_bifins";

/** Short code, full name, and a hue for each pool discipline. */
export const POOL_DISCIPLINE_LABELS = {
  dynamic_apnea: { code: "DYN", name: "dynamic", color: "#0EA5E9" },
  dynamic_apnea_with_bifins: { code: "DYNB", name: "dynamic bifins", color: "#8B5CF6" },
  dynamic_apnea_no_fins: { code: "DNF", name: "dynamic no fins", color: "#22C55E" },
  static_apnea: { code: "STA", name: "static", color: "#A855F7" },
};

// Session developer fields the app writes (freediver-garmin dive-logger spec, Data model;
// cloud-api dive-import spec, Freediver app files → Session fields).
const FIELD_DISCIPLINE = 20; // 0–3 in POOL_DISCIPLINES order; absent = unknown, never DYN
const FIELD_WORKOUT_UUID = 21; // the planned workout the watch ran; "" = free session

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What Garmin's activity detail already says about a session, before its FIT is fetched.
 *
 * Advisory only — the server reads the same fields from the file and is authoritative. It is
 * read here so the popup can show the recorded discipline, and ask for one only when the
 * session has neither a discipline nor a planned workout to take one from.
 *
 * @param {Array<{ developerFieldNumber?: number, value?: unknown }> | null | undefined} measurements
 *   Garmin's `connectIQMeasurements`. Values arrive as strings (`"2.0"`, a uuid).
 * @returns {{ discipline: string | null, planned: boolean }}
 */
export function appHintsFrom(measurements) {
  const byField = new Map();
  for (const entry of Array.isArray(measurements) ? measurements : []) {
    if (entry && typeof entry.developerFieldNumber === "number") {
      byField.set(entry.developerFieldNumber, entry.value);
    }
  }

  const code = Number(String(byField.get(FIELD_DISCIPLINE) ?? "").trim() || Number.NaN);
  const discipline =
    Number.isInteger(code) && code >= 0 && code < POOL_DISCIPLINES.length
      ? POOL_DISCIPLINES[code]
      : null;

  const uuid = String(byField.get(FIELD_WORKOUT_UUID) ?? "")
    .replace(/\0/g, "")
    .trim()
    .toLowerCase();

  return { discipline, planned: UUID_RE.test(uuid) };
}

/**
 * The tag a Freediver app session starts with.
 *
 * - The app recorded one: that, marked `file` — the server reads it from the bytes itself.
 * - None, but the session followed a planned workout: no tag (the popup shows "Plan"), so
 *   the plan decides. If the server cannot use the plan it asks, through the review card.
 * - Neither: `DEFAULT_POOL_DISCIPLINE`, marked `default`, and sent with the upload — the
 *   server has nothing else to file the session by.
 *
 * @param {{ discipline: string | null, planned: boolean }} hints from `appHintsFrom`
 * @returns {{ discipline: string | null, disciplineSource: "file" | "default" | null }}
 */
export function initialPoolTag(hints) {
  if (hints?.discipline) return { discipline: hints.discipline, disciplineSource: "file" };
  if (hints?.planned) return { discipline: null, disciplineSource: null };
  return { discipline: DEFAULT_POOL_DISCIPLINE, disciplineSource: "default" };
}

/**
 * Whether a pool row cannot go up until the user picks a discipline.
 *
 * Rare since rows start with `initialPoolTag` — kept as the guard for a row stored without
 * one (an older batch).
 *
 * The server refuses a session with neither a discipline nor a planned workout to take one
 * from (400 `discipline_required`). Asking in the list costs one tap; learning it from the
 * server costs a round trip and a review card. A planned session is not asked: the plan
 * decides, and the server falls back to asking (the review card) if the plan is not usable.
 */
export function needsDiscipline(item) {
  return item?.kind === "pool" && !item.discipline && !item.planned;
}

/**
 * Query options for importing one pool session.
 *
 * The discipline is sent when the user chose it, or when it is the default standing in for a
 * file that recorded none. A discipline read from Garmin's detail is the file's own value,
 * which the server reads from the bytes anyway — sending it back would turn the file's answer
 * into an explicit override of a planned workout's.
 */
export function poolImportOptions(item) {
  return {
    createWorkout: true,
    // Only a pool file is associated on the fly; anything else is imported plain, which the
    // run never sends here because the bytes were recognised first.
    createWorkoutKind: "pool",
    ...((item?.disciplineSource === "user" || item?.disciplineSource === "default") &&
    POOL_DISCIPLINES.includes(item.discipline)
      ? { discipline: item.discipline }
      : {}),
  };
}

/** The import's "needs a discipline" answer: the upload is stored, unassociated. */
export function isDisciplineRequired(error) {
  return error?.status === 400 && error?.details?.reason === "discipline_required";
}
