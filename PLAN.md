# Fit Sync — Plan

Chromium (MV3) extension that sends a user's **own** Garmin Connect dive activities to a
dive-log service by uploading the original FIT file. It runs inside the user's already
authenticated Garmin session — no Garmin password is ever stored anywhere.

Fit Sync is deliberately service-neutral: the popup lists **destination providers**, and
freediver.club is the first one implemented. Garmin sits behind a **source** seam for the
same reason.

## Why this exists

Garmin's partner **Activity API** does not expose apnea/dive activities at all: Appendix A
of `Activity_API-1.2.5.pdf` lists no DIVING / APNEA / FREEDIVING / SCUBA activity type
(WATER_SPORTS has only SNORKELING), and a 60-day pull with a valid token returned 0
activities. The sanctioned server-to-server feed can never carry this data. The dive detail
lives only behind Garmin Connect's own web app, and the underlying FIT is downloadable by
the account owner.

## Core decision: upload the FIT, don't scrape gcsalt JSON

Fetch the **original FIT** through Garmin's own export path and POST it to the dive-import
API that already exists. Rationale:

- Reuses `fit-parser.ts` + `dive-import-service` + the `/dives/import` contract. No new
  mapping code, no new response spec.
- The gcsalt JSON is *derived* from this FIT — the file is the superset.
- Survives Garmin changing internal JSON shapes.
- It is the user's own "Export Original" button, automated.

## Auth: the Apple Watch link-code flow, reused

No OAuth in the extension. The same pairing the watch uses:

1. `POST /connections/link-code {device_name}` (no auth) → 6-digit code + `redirect_url`,
   5-minute TTL.
2. The user opens that URL and approves while signed in to the web app.
3. The extension polls `GET /connections/link-code/{code}/api-key` every 2 s until
   `api_key` appears. **The read is one-shot** — the server clears the code as it hands the
   key over, so the key is persisted before anything else happens.
4. Every later call carries `x-api-key: <key>`. Key TTL is 1 year and it is revocable from
   the web app's device list.

Never send `credentials: "include"` to the API: it answers `Access-Control-Allow-Origin: *`
without `Allow-Credentials`, so a credentialed request fails CORS outright. The default
`cors()` is otherwise permissive enough for a `chrome-extension://` origin doing a
multipart POST — **no backend CORS change was needed**.

## Backend change (done)

`POST /user/workouts` was `@Security("Bearer")` only — the one route in this flow that
rejected `x-api-key`, which blocked creating a workout for a dive on a day the athlete has
none. Now accepts both (`features/workouts/spec.md` v10). `clone`, `DELETE`, and
create-for-an-athlete stay Bearer-only on purpose: a device holding a year-long key must not
act as a coach or destroy a workout (a delete cascades its dive uploads away).

## Flow

1. **Services** — pick a destination. freediver.club connects; the rest say "coming soon".
2. **Pairing** — code + "Open approval page"; the worker polls until approved.
3. **Discovery** — on "Find dives" the extension enumerates dive activities and shows them.
   Nothing is uploaded yet: the user unticks rows and picks one **discipline for the batch**.
4. **Upload** — sequentially, one activity at a time, throttled.
5. **Association — one workout per activity**:
   - the day has **no pre-existing workout** → create a `depth-training` workout and attach;
   - the day **has** one → do not attach; the row goes to the **review queue**, because an
     upload belongs to one workout permanently and picking the wrong one is not undoable.
   - Workouts created *by this run* are tracked in `runCreatedWorkoutIds` and never counted
     as pre-existing, or the second dive of an empty day would land in review behind the
     first dive's own workout.

## Architecture

```
manifest.json
src/
  config.js               env switch, provider settings, Garmin params, throttle
  lib/
    fit-import-logic.js   PORT of planner fitImportLogic.ts — pure, no imports
    storage.js            chrome.storage.local accessors, item/run state enums
    errors.js             ProviderError (status + error-envelope details)
  providers/
    provider.js           destination-provider interface + registry
    freediver.js          link-code pairing + API client
  sources/
    garmin.js             service-worker side: tab discovery, message wrappers
  content.js              isolated world @ connect.garmin.com (no ES modules)
  background.js           pairing poll, discovery, upload run, review resolution
  popup.html/js/css       the only UI
```

`background.js` is `type: "module"`. **Content scripts cannot import**, so `content.js` is
self-contained and its one duplicated helper (`parseGarminUtc`) is marked as a mirror.

`lib/fit-import-logic.js` is a port of
`web/planner-plus100/src/components/fit-import/fitImportLogic.ts`, itself a 1:1 port of
client-v2 / Android `FitImportLogic.kt`. Day windows, candidate filtering, duplicate
routing and the discipline rule must stay identical across clients — **when the planner's
copy changes, change this one in the same breath.**

## Popup-only, so storage is the truth

The popup closes whenever the user clicks away — which they must, to approve the pairing
code. So no work lives in the popup: the service worker runs everything and writes each
step to `chrome.storage.local`, and the popup is a pure view that re-renders on change. A
run interrupted by an MV3 eviction or a browser restart resumes from storage
(`resumeIfInterrupted`, plus a one-minute alarm as the net).

## Per-activity state machine

1. Fetch the FIT from the Garmin tab.
2. Local preflight — `.FIT` at offset 8, ≤ 8 MiB.
3. `POST /dives/import`
   - `201` → persist `uploadId`.
   - `409` → the same bytes are already stored; `error.details.uploadId` comes back. With a
     `workoutId` the row is finished; without one it resumes at step 4. **This is the only
     way to recover an upload whose id was lost — an unassociated upload is invisible to
     every read endpoint.**
   - `400` (no dives / no depth data) / `413` → failed, reason shown on the row.
4. Bucket the day in the athlete's timezone, list that day's depth workouts, re-filter
   locally, drop this run's own creations.
5. No candidates → create + attach. An ambiguous create failure (timeout / 5xx / 408 / 429)
   is **never** re-posted; the row goes to review.
6. Candidates → review.
7. Associate: `200` done · `409` already linked, done · `403`/`404` → review.

## Timezone

`startTimeGMT` is `"YYYY-MM-DD HH:mm:ss"` — UTC but with **no zone marker**, so a bare
`Date.parse` would read it as local time. `parseGarminUtc` normalises it. `startTimeLocal`
is the dive computer's wall clock with no offset and is display-only.

Day buckets use the athlete's profile timezone from `GET /user/me`. `GET /user/workouts`
filters on UTC days, so its answer is a safe superset that is always re-filtered with
`candidateWorkouts()`.

Known caveat: a dive computer set to a different zone than the profile can bucket a
late-evening dive on the neighbouring day. The list shows the resolved date so the user can
catch it.

## v0 scope

In: manual discover → approve → upload → associate/review, one provider, one source,
sequential uploads, local dedup by activityId with the server 409 as backstop.

Out: background auto-sync, retry/backoff, multi-account, i18n, Chrome Web Store packaging
(privacy policy + listing).

## Open — verify in the browser before trusting the sync

Neither Garmin call has been exercised in a real session yet:

1. Does `GET /activitylist-service/activities/search/activities?limit=5&start=0` answer on
   cookies alone, and do dive activities carry a `diving|apnea|freedive` typeKey?
2. Does `GET /download-service/files/activity/{id}` return a zip (or raw FIT) that the
   extractor parses?

If (1) needs a Bearer, `content.js` falls back to the token Garmin's own SPA stores in
same-origin `localStorage` — read once, used for that request, never sent anywhere.

## Risks / constraints

- Garmin Connect's ToS restricts automated access even client-side. Scope stays strictly the
  user's own data via their own export; nothing touches the partner-key infra. The realistic
  downside is a takedown or Cloudflare breakage.
- Rate limiting on a large first sync — hence the throttle and the per-run cap.
- The API key sits in `chrome.storage.local` in plaintext.
- A crash between approval and the one-shot key read strands the pairing; recover with a new
  code.
- A discarded activity simply reappears in the next discovery; nothing marks it permanently
  skipped.

## Status

- [x] `manifest.json`, `config.js`
- [x] backend: apiKey on `POST /user/workouts` (spec v10, swagger regenerated, tests)
- [x] `lib/fit-import-logic.js` port (asserted against DST, filtering, discipline rules)
- [x] `lib/storage.js`, `lib/errors.js`
- [x] `providers/provider.js`, `providers/freediver.js`
- [x] `sources/garmin.js`, `content.js`
- [x] `background.js`
- [x] `popup.html` / `popup.js` / `popup.css`
- [ ] in-browser verification of the two Garmin calls
- [ ] end-to-end run against the local API
