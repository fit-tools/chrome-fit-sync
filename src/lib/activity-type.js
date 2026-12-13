/**
 * Which Garmin activity types are freedives this extension can import.
 *
 * An allowlist of exact leaf `typeKey`s, deliberately, and deliberately just one.
 *
 * This used to be a substring match over `["diving", "apnea", "freedive"]`, which read as
 * generous and was in fact dangerous. Garmin's dive family is wider than freediving:
 *
 *   - `single_gas_diving` / `multi_gas_diving` / `gauge_diving` — scuba. A watch left on
 *     default settings starts one of these on any pressure change, so a diver who has never
 *     opened the freedive app still accumulates dozens of them. They carry a real depth
 *     profile, so nothing downstream rejects them: they import cleanly and become plausible
 *     freedive workouts that the user never did. A silent wrong import is the worst failure
 *     available here — worse than an error, which at least says something happened.
 *   - `pool_apnea` — DYN/STA. No depth records at all, so the server answers 400
 *     ("FIT file does not contain any depth data") after the file has been downloaded and
 *     uploaded. Listing these promises an import that cannot happen. Pool disciplines are
 *     not supported by this path and are not planned.
 *
 * Both were offered pre-ticked. Matching the exact key instead means neither is listed,
 * fetched, or uploaded. Adding a type here is a decision to make, not a pattern to widen:
 * anything added must produce a depth profile that is genuinely a freedive.
 *
 * The canonical copy lives here so it can be tested. `content.js` receives the list over the
 * `LIST_DIVES` message rather than mirroring it, because a content script runs in an isolated
 * world and cannot import ES modules.
 */

/** Garmin leaf `typeKey`s that are freedives. */
export const DIVE_ACTIVITY_TYPE_KEYS = ["apnea_diving"];

/**
 * Garmin leaf `typeKey`s a Freediver Garmin app session can carry.
 *
 * The app records sport `generic`, which Connect lists as `other` — and so is most of what
 * a watch logs that is not a named sport (strength, stretching, circuits). Unlike the dive
 * allowlist above, this type is therefore never enough on its own: an `other` activity is a
 * candidate only when its detail carries Connect IQ data (`hasConnectIqData`), and its FIT
 * is uploaded only when the bytes prove it (`isFreediverAppFit`). See lib/pool-session.js.
 */
export const FREEDIVER_APP_TYPE_KEYS = ["other"];

/** What one search looks for: Garmin's own freedives, or Freediver app sessions. */
export const SEARCH_SOURCE = { dives: "dives", app: "app" };

/**
 * The two type lists one search sends to the content script.
 *
 * One source at a time, because they cost very different amounts: dives are found from the
 * list alone, while every `other` activity costs a detail read before it can be ruled out —
 * and on a watch that logs strength or stretching sessions, most activities are `other`.
 * A search for dives therefore never pays for the app check.
 *
 * @param {string} source a `SEARCH_SOURCE` value; anything else searches dives
 * @param {{ diveTypeKeys: string[], appTypeKeys: string[] }} keys
 */
export function searchTypeKeys(source, { diveTypeKeys, appTypeKeys }) {
  return source === SEARCH_SOURCE.app
    ? { typeKeys: [], appTypeKeys }
    : { typeKeys: diveTypeKeys, appTypeKeys: [] };
}

/**
 * Whether an activity's detail carries Connect IQ developer fields.
 *
 * The cheap pre-filter for `FREEDIVER_APP_TYPE_KEYS`: a JSON read instead of a FIT
 * download (an app session's FIT runs to megabytes). Mirrored in content.js, which cannot
 * import it; a test pins the copy.
 *
 * @param {unknown} measurements Garmin's `connectIQMeasurements`
 */
export function hasConnectIqData(measurements) {
  return Array.isArray(measurements) && measurements.length > 0;
}

/**
 * Whether one Garmin activity-list entry is a freedive.
 *
 * Matches the leaf `activityType.typeKey` only. `parentTypeId` is a number in Garmin's
 * payload, so the old matcher's attempt to read it as a name never contributed anything.
 *
 * @param {{ activityType?: { typeKey?: string } } | null | undefined} activity
 * @param {string[]} typeKeys
 */
export function isDiveActivity(activity, typeKeys = DIVE_ACTIVITY_TYPE_KEYS) {
  const typeKey = activity?.activityType?.typeKey;
  return typeof typeKey === "string" && typeKeys.includes(typeKey);
}
