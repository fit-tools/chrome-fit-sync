# Fit Sync

A Chromium (MV3) extension that sends your **own** Garmin Connect dive activities to a
dive-log service, by uploading the original FIT file.

It runs inside the Garmin Connect session you are already signed into — it never asks for
or stores a Garmin password. Destinations sit behind a provider registry, so the extension
itself knows nothing about any particular service.

Not affiliated with, endorsed by, or supported by Garmin Ltd. See [PRIVACY.md](./PRIVACY.md)
for exactly what data it touches.

**Why a browser extension and not the Garmin API?** Garmin's partner Activity API does not
expose dive activities at all — Appendix A of the Activity API spec lists no DIVING, APNEA,
FREEDIVING or SCUBA type, and a pull with a valid token returns nothing for them. The
sanctioned server-to-server feed cannot carry this data. The FIT file behind Garmin
Connect's own "Export Original" button can.

## Install in developer mode

1. Clone the repo:
   ```bash
   git clone git@github.com:fit-tools/chrome-fit-sync.git
   ```
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the repository folder — the one containing
   `manifest.json`, not `src/`.
4. Pin it: puzzle-piece icon in the toolbar → pin **Fit Sync**.

The extension is now installed but cannot do anything until you sign in to a destination.

## Destinations

| Service | Status | Sign-in |
|---|---|---|
| [freediver.club](https://freediver.club) | Available | 6-digit link code, see below |

Adding another one is a self-contained job — see
[DESTINATIONS.md](./DESTINATIONS.md).

### freediver.club

Sign-in reuses the same pairing the Apple Watch app uses: the extension asks for a 6-digit
code, you approve it in the web app while signed in there, and the extension is handed a
long-lived key. It never sees your password, and the key is revocable at any time from the
device list in your profile.

1. Click the toolbar icon → **Connect** next to freediver.club.
2. A 6-digit code appears. Click **Open approval page** and confirm it while signed in to
   the web app. The code expires after 5 minutes; use **New code** if it lapses.
3. The extension polls in the background and flips to the connected state on its own — you
   can close the popup while this happens.

To revoke it later, either press **disconnect** in the popup (removes the local copy) or
delete the device from your freediver.club profile (kills the key server-side).

**Choosing an environment.** `src/config.js` has an `ENVIRONMENT` constant at the top —
`local`, `staging`, or `production`. It ships as `production` and is intentionally a source
constant rather than a setting: the popup never exposes it, so a user cannot be talked into
pointing their dives at some other host. Change it in the file, then reload the extension
(see [Developing](#developing)).

Running against `local` needs the API and the web app up:

```bash
cd path/to/freediver-club/web && ./dev.sh   # API on :3001, app on :3000
```

Pairing sends you to the URL the API composes from its own
`WEARABLE_CONNECTION_REDIRECT_URL`, which locally is
`http://app.local.home:3000/tools/workout-planner/profile/link-code/<code>`. That hostname
has to resolve to localhost — the same `/etc/hosts` entry the Apple Watch dev flow uses.

## Sync your dives

1. Open a `connect.garmin.com` tab and sign in.
2. Click the icon → **Find dives**. Review the list, untick anything you do not want, pick a
   discipline for the batch, and upload.
3. Dives on a day that already has a workout land in a review queue for you to resolve —
   attach to an existing workout, create a new one, or skip.

The sync runs in the service worker, so closing the popup does not stop it. Reopening shows
the run where it got to.

## Developing

**After editing code**, press the ↻ button on the extension's card in `chrome://extensions`.
For changes to `src/content.js`, also reload the Garmin tab — the previously injected copy
stays live until you do.

**Logs:**

| Where | How to open |
|---|---|
| Service worker (pairing, run loop, uploads) | the **service worker** link on the extension card |
| Content script (all Garmin traffic) | DevTools console of the `connect.garmin.com` tab |
| Popup | right-click the popup → **Inspect** |

**Stored state** lives in `chrome.storage.local`. Inspect or clear it from the service
worker console:

```js
await chrome.storage.local.get(null);   // everything
await chrome.storage.local.clear();     // full reset, including the API key
```

Disconnecting from the popup removes everything belonging to that account — the API key, the
profile, the current batch, and the backfill marker — since none of it means anything to a
different one. Your language preference survives. **Done** clears the current batch only. The
key is also revocable from the device list in your freediver.club profile.

## Icons

The PNGs are generated from the SVGs with [`rsvg-convert`](https://formulae.brew.sh/formula/librsvg):

```bash
cd icons
rsvg-convert -w 16  -h 16  icon-small.svg -o icon-16.png
rsvg-convert -w 32  -h 32  icon-small.svg -o icon-32.png
rsvg-convert -w 48  -h 48  icon.svg       -o icon-48.png
rsvg-convert -w 128 -h 128 icon.svg       -o icon-128.png
rsvg-convert -w 128 -h 128 store-icon.svg -o store-icon-128.png
```

Two sources on purpose. `icon.svg` has proportions that read well large; downscaled to 16px
its strokes land on fractional pixels and antialiasing turns the letters to mush, so
`icon-small.svg` redraws the same mark on a 16-unit grid with 2px strokes. The letterforms
are rectangles rather than `<text>` — F, I and T are entirely rectilinear, so there is no
font to be missing or substituted on whatever machine renders them.

`store-icon-128.png` is for the listing only and is not packaged; the store wants 96×96 of
artwork centred in a 128×128 canvas.

## Building the store package

```bash
npm run build      # → dist/ and fit-sync-<version>.zip
```

No dependencies; it needs Node and the `zip` command.

The checked-in `manifest.json` asks for the localhost and staging API hosts so that flipping
`ENVIRONMENT` is all a developer has to do. A published build must not carry them — they are
permissions the shipped extension never exercises, which store review flags and which no
honest justification covers. The build strips them, then refuses to produce a package if the
result does not actually resolve to `https://api.freediver.club`.

Upload the zip, not the folder. `dist/` and the zip are gitignored.

The build also fails if `package.json` and `manifest.json` disagree on the version, if a
module something imports did not make it into the package, and if any old `fit-sync-*.zip` is
left lying around — it deletes them all, because the danger is uploading the wrong one.

## Releasing

```bash
./bump-version.sh            # asks: patch / minor / major
./bump-version.sh patch      # non-interactive
npm run bump -- patch        # same, if the exec bit is missing
```

It bumps `manifest.json` and `package.json` together, runs the tests and the build, commits
as `chore(release): vX.Y.Z`, and creates an annotated tag. It **does not push** — the tag is
the point of no return, and untagging a published release is more work than tagging one. The
last line prints the two pushes to run.

It refuses to tag when the tests fail, the build fails, the tag already exists, either
version file has uncommitted changes, or `ENVIRONMENT` is not `production` — all of which
would otherwise produce a tag whose only outcome is a red workflow.

Pushing the tag is what publishes:

```bash
git push s master && git push s v0.3.0
```

`.github/workflows/release.yml` runs the tests, checks the tag against the manifest, builds
the package, and publishes a GitHub release with the zip attached and notes generated from
the commits since the last tag. Nothing is published if any of that fails — including the
build's own refusal to package a source pointed at a local or staging API, so tagging with
`ENVIRONMENT` left on staging fails in CI rather than shipping.

The tag may carry a prerelease suffix that the manifest cannot: `v0.3.0-beta.1` is checked
against manifest version `0.3.0` and published marked as a prerelease, since a Chrome
extension version is only ever dot-separated integers.

The release still has to be uploaded to the Chrome Web Store by hand; the workflow does not
touch the store.

> If the release step fails with a 403, the repository's **Settings → Actions → General →
> Workflow permissions** is set to read-only. That setting is a ceiling the workflow cannot
> raise on its own.

## Layout

```
manifest.json
icons/
  icon.svg                source for 48 and 128
  icon-small.svg          source for 16 and 32, drawn on a 16px grid
  store-icon.svg          96x96 of art in a 128x128 canvas, for the listing only
  *.png                   generated — see below
src/
  config.js               environment switch, provider settings, Garmin params
  lib/
    fit-import-logic.js   pure calculations, ported from the planner app
    workout-name.js       auto-naming for created workouts, in four languages
    run-lease.js          who owns the upload run, and whether they still exist
    run-progress.js       what is left to do, and when a window counts as covered
    activity-window.js    where an activity falls relative to the searched window
    storage.js            chrome.storage.local accessors and state enums
    errors.js             ProviderError
test/                     node --test; `npm test`
bump-version.sh           bump both version files, commit, tag
.github/workflows/
  release.yml             tag push → tests, build, GitHub release
  providers/
    provider.js           destination-provider interface and registry
    freediver.js          link-code pairing plus API client
  sources/
    garmin.js             service-worker side of the Garmin source
  content.js              isolated world on connect.garmin.com
  background.js           pairing, discovery, upload run, review resolution
  popup.html/js/css       the only UI
```

`background.js` is an ES module. **Content scripts cannot import**, so `src/content.js` is
self-contained; each duplicated helper is marked as a mirror of the canonical copy under
`src/lib/`. `test/activity-window.test.js` pulls one of those mirrors back out of the source
and runs it against the same cases as the original, so the two cannot drift silently.

`src/lib/fit-import-logic.js` is a port of the planner app's `fitImportLogic.ts`, itself a
1:1 port of Android's `FitImportLogic.kt`. Day windows, candidate filtering, duplicate
routing and the discipline rule are meant to be identical across every client — **if the
planner's copy changes, change this one too.**

## How it talks to Garmin

Two calls, both same-origin from the content script, both authenticated by the session
cookies your browser already holds. There is no access token involved — Garmin Connect's own
requests carry no `Authorization` header, so neither do these.

- `GET /gc-api/activitylist-service/activities/search/activities?limit&start`
- `GET /gc-api/download-service/files/activity/{id}` → a zip containing the FIT

Two details are load-bearing, and both present as `403` when missing — easy to mistake for an
auth problem, since the request is otherwise byte-identical to the web app's own:

- the **`/gc-api` prefix**; the bare service paths are refused
- the **`connect-csrf-token` header**, whose value comes from the
  `<meta name="csrf-token">` the server renders into the page. On a signed-in Connect page
  that tag is where it lives — not in local or session storage, not in IndexedDB, and never
  in a response body or header. `readCsrfToken` falls back to scanning the site's cookies
  for one, which is defensive rather than a path Garmin is known to use.

## Status

Working. Pairing, discovery, upload, association and the review queue have all run end to
end against a real freediver.club account and a real Garmin one.

`npm test` covers the pure logic — day windows, plural forms, run ownership, window
completeness, activity placement, and the ported import rules. What it cannot cover is the
part that only exists in a browser: service-worker eviction and resume, the Garmin content
script, and the popup. Those are checked by hand, so a release should include a run through
the flow rather than a green test suite alone.
