# Fit Sync

A Chromium (MV3) extension that sends your **own** Garmin Connect freedives to a dive-log
service, by uploading the original FIT file.

Two kinds of activity are picked up:

- Garmin's **Apnea Diving** activity type — freedives recorded by the watch itself.
- **Freediver app sessions** — pool sessions recorded with the Freediver Connect IQ app,
  which Garmin Connect lists as "Other". Most "Other" activities are not freediving
  (strength, stretching, circuits), so each one is checked twice: its Garmin details must
  carry Connect IQ data before its file is downloaded, and the file itself must be the
  Freediver app's before it is uploaded. Anything else stays in Garmin.

Scuba (single- and multi-gas, gauge) and Garmin's own pool apnea are never listed, fetched
or uploaded — scuba carries a depth profile and would import as a freedive you never did,
and Garmin's pool apnea has no data for the destination to read.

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

1. Download `fit-sync-<version>.zip` from the
   [releases page](https://github.com/fit-tools/chrome-fit-sync/releases) — the topmost
   release is the current one.
2. Unzip it **into its own folder**. Chrome loads a folder, not an archive, so this step is
   not optional. Double-clicking on macOS or *Extract All* on Windows already makes one;
   `unzip` on the command line does not, so give it a destination:
   ```bash
   unzip fit-sync-<version>.zip -d fit-sync
   ```
3. Open `chrome://extensions` and turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder — the one containing
   `manifest.json`, not `src/`.
5. Pin it: puzzle-piece icon in the toolbar → pin **Fit Sync**.

The extension is now installed but cannot do anything until you sign in to a destination.

Keep the folder where it is. Chrome reads the extension from that path every time it starts,
so moving or deleting it uninstalls the extension.

**Updating.** An extension loaded this way never updates itself. Download the new release,
unzip it over the same folder, and press ↻ on the extension's card in `chrome://extensions`.
Your connection and sync history survive — they are stored against the extension, not the
files.

Chrome will offer to disable developer-mode extensions each time it starts. That prompt is
about how the extension was loaded, not about the extension, and it stops once Fit Sync is
installed from the Chrome Web Store.

## Destinations

| Service | Status | Sign-in |
|---|---|---|
| [freediver.club](https://freediver.club) | Available | One-click approval, see below |

Adding another one is a self-contained job — see
[DESTINATIONS.md](./DESTINATIONS.md).

### freediver.club

Sign-in uses freediver.club's device-link pairing: the extension asks for a link code and a
private poll token, you approve the code in the web app while signed in there, and the
extension, polling with its token, is handed a long-lived key. It never sees your password, and the key is revocable at any time from the
device list in your profile.

The code itself is never shown. On the watch it has to be, because the code is read off one
device and typed into another; here the approval URL already carries it, so the button is the
whole interaction.

1. Click the toolbar icon → **Connect** next to freediver.club.
2. Click **Open freediver.club** and confirm while signed in to the web app. The link expires
   after a few minutes; use **New link** if it lapses.
3. The extension polls in the background and flips to the connected state on its own — you
   can close the popup while this happens.

To revoke it later, either press **Disconnect** on the popup's first screen (removes the
local copy) or delete the device from your freediver.club profile (kills the key
server-side).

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
2. Click the icon, choose what to search for — **Garmin dives** or **Freediver app**
   sessions — and pick how far back to look: **New dives** (everything since the last sync
   of that kind), one of **1 week / 1 month / 1 year / 10 years**, or an exact date range.
   A Freediver app search is slower: Garmin lists app sessions as "Other", so each "Other"
   activity has to be opened to check it.
3. Check the tags. A FIT file does not record which freediving discipline you did, so every
   session arrives as **CWTB**; click a tag to change that session, or use **Apply to all**
   in the picker for a day that was all one discipline. Tags are editable per workout in the
   destination afterwards too. Untick anything you do not want, and upload.
   Freediver app sessions are pool sessions and carry pool tags (DYN, DYNB, DNF, STA). The
   app records the discipline, so the tag usually arrives filled in; a session that followed
   a planned workout shows **Plan** and takes its discipline from the plan. A session with
   neither arrives as **DYNB**.
4. Dives on a day that already has a workout land in a review queue for you to resolve —
   attach to an existing workout, create a new one, or skip. Freediver app sessions are
   filed by the server instead — into the planned workout they followed, or a new pool
   workout — and only come back for review if it still needs a discipline.

The sync runs in the service worker, so closing the popup does not stop it. Reopening shows
the run where it got to.

## Design

The popup's look comes from a Claude Design canvas — [Freediver mobile app →
`fit-sync/Fit Sync - Popup Screens.html`](https://claude.ai/design/p/de3e16bf-a3ab-49ac-84ca-03fd795a78df?file=fit-sync%2FFit+Sync+-+Popup+Screens.html).
`src/popup.css` is a port of its stylesheet and tokens; when the canvas changes, change the
port rather than redesigning here.

`fonts/` holds the two Lexend subsets it calls for. They ship with the package because an
extension's content policy blocks a font CDN outright — same reason the lucide icons are an
inline sprite in `popup.html`. `scripts/build.mjs` fails the build if `popup.css` names an
asset the package does not contain.

Three things the canvas does not cover, decided here:

- **The tray never scrolls.** Chrome clips past 600px, so exactly one region per screen gives
  up height and scrolls inside it — the session list, or the review queue. Letting the tray
  scroll instead put the upload button below the fold on the busiest screen.
- **Discipline is per session, defaulted to CWT**, not one choice for the whole batch. A
  diver's day is often mixed, and a batch-wide pick had to be answered before anything could
  be uploaded. A session already uploaded cannot be retagged — its discipline is on the
  server.
- **The pairing code is never shown.** The canvas draws it as that screen's hero, which is
  right for the watch — read a code off one device, type it into another. In a browser the
  approval URL already carries it, so the button is the whole interaction.

[DESIGN-BRIEF.md](./DESIGN-BRIEF.md) predates the canvas and describes an earlier direction.






