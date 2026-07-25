/**
 * Auto-naming for workouts the extension creates.
 *
 * Ported from `autoWorkoutName` in the planner's `useFitImport.ts` so a workout created
 * here is indistinguishable from one created by the web app:
 *
 *   `{depth}m {CODE} · {N} dives`   e.g.  "42m CWT · 12 dives"
 *
 * Returns null when the depth or the discipline is unknown — the planner leaves the
 * workout unnamed in that case rather than inventing a partial name, and so do we.
 *
 * The strings come from the planner's locale files, with one deliberate correction.
 * Polish needs three plural forms and the planner's locale defines only `_one` and
 * `_other`, so i18next falls back to `_other` for 2–4 and renders "2 nurkowań" where the
 * language wants "2 nurkowania". Counts of 5+ happen to land right, which is why it went
 * unnoticed. Plural category selection here is delegated to `Intl.PluralRules`, so each
 * language gets the forms it actually has rather than the two English has.
 *
 * This is a knowing divergence: for a session of 2–4 dives the extension names a workout
 * correctly and the web app does not. Correcting `pl.json` in the planner would close it.
 */

/** Languages the planner ships, in the order the picker shows them. */
export const LANGUAGES = [
  { code: "en", label: "English" },
  { code: "pl", label: "Polski" },
  { code: "de", label: "Deutsch" },
  { code: "ko", label: "한국어" },
];

export const DEFAULT_LANGUAGE = "en";

/** Discipline codes are the same everywhere; only `hang` and `other` are words. */
const DISCIPLINE_CODES = {
  constant_weight: "CWT",
  constant_weight_with_bifins: "CWTB",
  free_immersion: "FIM",
  constant_weight_no_fins: "CNF",
};

const STRINGS = {
  en: {
    hang: "Hang",
    other: "Other",
    // Keys are Intl.PluralRules categories. English has two.
    diveCount: { one: "{{count}} dive", other: "{{count}} dives" },
  },
  pl: {
    hang: "Zwis",
    other: "Inne",
    // Polish has four: 1; 2–4; 5+ and the teens; and a fractional "other".
    diveCount: {
      one: "{{count}} nurkowanie",
      few: "{{count}} nurkowania",
      many: "{{count}} nurkowań",
      other: "{{count}} nurkowania",
    },
  },
  de: {
    hang: "Hang",
    other: "Andere",
    diveCount: { one: "{{count}} Tauchgang", other: "{{count}} Tauchgänge" },
  },
  ko: {
    hang: "행",
    other: "기타",
    // Korean does not inflect for number: one form covers every count.
    diveCount: { other: "다이브 {{count}}회" },
  },
};

/**
 * The right plural form for `count` in `language`.
 *
 * `Intl.PluralRules` knows each language's categories, so this cannot drift the way a
 * hand-written `count === 1 ? a : b` does. Falling back through `other` keeps a missing
 * category readable rather than undefined.
 */
function plural(language, count, forms) {
  const category = new Intl.PluralRules(language).select(count);
  const template = forms[category] ?? forms.other ?? forms.one;
  return template.replace("{{count}}", String(count));
}

/** A supported language for a browser tag like "pl-PL", or the default. */
export function resolveLanguage(tag) {
  const base = String(tag ?? "").toLowerCase().split("-")[0];
  return STRINGS[base] ? base : DEFAULT_LANGUAGE;
}

/**
 * @param {{ deepestDepthM: number|null, diveCount: number|null,
 *           discipline: string|null, language?: string }} input
 * @returns {string|null} the workout name, or null to leave it unnamed
 */
export function autoWorkoutName({ deepestDepthM, diveCount, discipline, language }) {
  if (discipline == null) return null;
  if (deepestDepthM == null) return null;

  const resolved = STRINGS[language] ? language : DEFAULT_LANGUAGE;
  const strings = STRINGS[resolved];
  const code = DISCIPLINE_CODES[discipline] ?? strings[discipline];
  if (!code) return null;

  const depth = Math.round(deepestDepthM);
  const count = diveCount ?? 0;
  return `${depth}m ${code} · ${plural(resolved, count, strings.diveCount)}`;
}
