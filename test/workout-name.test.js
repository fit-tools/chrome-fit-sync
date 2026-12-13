/**
 * A workout this extension creates has to be indistinguishable from one the web app
 * creates — same format, same rounding, same words, same plurals. These pin the output, and
 * the last test pins it against the web app's own locale files so a change on that side
 * shows up here rather than in a hundred oddly-named workouts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";

import { DEFAULT_LANGUAGE, LANGUAGES, autoWorkoutName, resolveLanguage } from "../src/lib/workout-name.js";

const name = (over = {}) =>
  autoWorkoutName({
    deepestDepthM: 42,
    diveCount: 12,
    discipline: "constant_weight",
    language: "en",
    ...over,
  });

test("the format matches the web app's", () => {
  assert.equal(name(), "42m CWT · 12 dives");
});

test("depth is rounded, not truncated", () => {
  assert.equal(name({ deepestDepthM: 41.6 }), "42m CWT · 12 dives");
  assert.equal(name({ deepestDepthM: 41.4 }), "41m CWT · 12 dives");
});

test("every discipline code is the same in every language", () => {
  const codes = {
    constant_weight: "CWT",
    constant_weight_with_bifins: "CWTB",
    free_immersion: "FIM",
    constant_weight_no_fins: "CNF",
  };
  for (const [discipline, code] of Object.entries(codes)) {
    for (const { code: language } of LANGUAGES) {
      assert.ok(
        name({ discipline, language }).includes(` ${code} · `),
        `${discipline} in ${language}`,
      );
    }
  }
});

test("hang and other are words, so they are translated", () => {
  assert.ok(name({ discipline: "hang", language: "en" }).startsWith("42m Hang"));
  // The web app keeps the English loanword in Polish.
  assert.ok(name({ discipline: "hang", language: "pl" }).startsWith("42m Hang"));
  assert.ok(name({ discipline: "other", language: "pl" }).startsWith("42m Inne"));
  assert.ok(name({ discipline: "other", language: "de" }).startsWith("42m Sonstiges"));
  assert.ok(name({ discipline: "other", language: "ko" }).startsWith("42m 기타"));
});

test("an unknown depth or discipline leaves the workout unnamed", () => {
  // The web app does the same rather than invent half a name, and a half-named workout is
  // worse than an unnamed one: it looks deliberate.
  assert.equal(name({ deepestDepthM: null }), null);
  assert.equal(name({ discipline: null }), null);
  assert.equal(name({ deepestDepthM: undefined, discipline: undefined }), null);
});

test("English pluralises on one", () => {
  assert.equal(name({ diveCount: 1 }), "42m CWT · 1 dive");
  assert.equal(name({ diveCount: 2 }), "42m CWT · 2 dives");
});

test("Polish uses all four of its plural categories", () => {
  const dives = (count) => name({ diveCount: count, language: "pl" }).split(" · ")[1];

  assert.equal(dives(1), "1 nurkowanie", "one");
  assert.equal(dives(2), "2 nurkowania", "few");
  assert.equal(dives(4), "4 nurkowania", "few");
  // The category that a two-form fallback gets wrong: 5+ and the teens take "many".
  assert.equal(dives(5), "5 nurkowań", "many");
  assert.equal(dives(12), "12 nurkowań", "many");
  assert.equal(dives(22), "22 nurkowania", "few again above twenty");
});

test("German pluralises on one, Korean not at all", () => {
  assert.equal(name({ diveCount: 1, language: "de" }), "42m CWT · 1 Tauchgang");
  assert.equal(name({ diveCount: 3, language: "de" }), "42m CWT · 3 Tauchgänge");
  assert.equal(name({ diveCount: 1, language: "ko" }), "42m CWT · 다이브 1회");
  assert.equal(name({ diveCount: 7, language: "ko" }), "42m CWT · 다이브 7회");
});

test("resolveLanguage takes a region tag down to a shipped language", () => {
  assert.equal(resolveLanguage("pl-PL"), "pl");
  assert.equal(resolveLanguage("de-AT"), "de");
  assert.equal(resolveLanguage("fr-FR"), DEFAULT_LANGUAGE, "unshipped falls back");
  assert.equal(resolveLanguage(undefined), DEFAULT_LANGUAGE);
  assert.equal(resolveLanguage(""), DEFAULT_LANGUAGE);
});

test("the strings still match the web app's locale files", () => {
  // The one thing that cannot be checked from inside this repo alone. Skipped rather than
  // failed when the sibling checkout is not there, so the suite still runs standalone (CI).
  // The web app is client-v2; the planner these strings first came from was retired.
  const localeDir = new URL("../../client-v2/web/src/locales/", import.meta.url);
  if (!existsSync(new URL("pl.json", localeDir))) {
    console.log("  (client-v2 checkout not present — skipping cross-repo check)");
    return;
  }

  for (const { code } of LANGUAGES) {
    const locale = JSON.parse(readFileSync(new URL(`${code}.json`, localeDir), "utf8"));
    const fitImport = locale.fitImport ?? {};
    const disciplines = locale.disciplines ?? {};

    assert.ok(name({ language: code }).includes(" CWT · "), `${code}: CWT code`);
    assert.equal(disciplines.cwt, "CWT", `${code}: web app's CWT`);

    if (fitImport.other) {
      assert.ok(
        name({ discipline: "other", language: code }).startsWith(`42m ${fitImport.other}`),
        `${code}: other matches the web app`,
      );
    }

    if (fitImport.hang) {
      assert.ok(
        name({ discipline: "hang", language: code }).startsWith(`42m ${fitImport.hang}`),
        `${code}: hang matches the web app`,
      );
    }

    // i18next suffixes plural forms with the Intl.PluralRules category, so the keys line up
    // one for one with what this module holds.
    for (const [category, expected] of Object.entries({
      one: fitImport.diveCount_one,
      few: fitImport.diveCount_few,
      many: fitImport.diveCount_many,
      other: fitImport.diveCount_other,
    })) {
      if (!expected) continue;
      const count = { one: 1, few: 2, many: 5, other: 12 }[category];
      const rendered = new Intl.PluralRules(code).select(count);
      if (rendered !== category) continue;
      assert.equal(
        name({ diveCount: count, language: code }).split(" · ")[1],
        expected.replace("{{count}}", String(count)),
        `${code}: ${category}`,
      );
    }
  }
});
