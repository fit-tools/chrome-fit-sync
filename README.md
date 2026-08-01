# Fit Sync

A Chromium (MV3) extension that sends your **own** Garmin Connect freedives to a dive-log
service, by uploading the original FIT file.

Only Garmin's **Apnea Diving** activity type is picked up. Scuba (single- and multi-gas,
gauge) and pool apnea are never listed, fetched or uploaded — scuba carries a depth profile
and would import as a freedive you never did, and pool apnea has no depth data for the
destination to read.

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
2. Click the icon and pick how far back to look: **New dives** (everything since the last
   sync), one of **1 week / 1 month / 1 year / 10 years**, or an exact date range.
3. Answer "How did you dive?" — a FIT file does not record which freediving discipline you
   did, so one is picked for the whole batch and tagged onto every session in it. It is
   editable per workout in the destination afterwards. Untick anything you do not want,
   and upload.
4. Dives on a day that already has a workout land in a review queue for you to resolve —
   attach to an existing workout, create a new one, or skip.

The sync runs in the service worker, so closing the popup does not stop it. Reopening shows
the run where it got to.






