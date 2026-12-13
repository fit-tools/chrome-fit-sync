# Fit Sync — Privacy Policy

**Effective date:** 13 December 2026
**Extension:** Fit Sync (Chrome/Chromium browser extension)
**Contact:** [GitHub issues](https://github.com/fit-tools/chrome-fit-sync/issues)

Fit Sync copies dive activities out of your own Garmin Connect account and sends them to a
dive-log service that you connect it to. This policy describes every piece of data it
touches.

## What Fit Sync does with your data

**It runs in your own Garmin Connect session.** Fit Sync never asks for, sees, or stores
your Garmin username or password. When you press "Find dives", it uses the session you are
already signed into in your browser to:

- read the list of your dive activities — activity id, name, activity type, and start time;
- for each activity Garmin lists as "Other", read that activity's details to see whether it
  carries data from a Connect IQ app — the sign of a session recorded with the Freediver
  watch app. Of those details it keeps only the discipline and the planned-workout
  identifier the app recorded, to show you before upload; the rest is not stored;
- download the original FIT file of each activity you choose to sync, using the same export
  path as Garmin Connect's own "Export Original" button. The file of an "Other" activity is
  checked on your computer and is uploaded only if the Freediver app wrote it — any other
  file is discarded without leaving your computer.

**It sends those FIT files only to the service you connected.** Nothing else is uploaded,
and nothing is uploaded until you have reviewed the list of activities and pressed the
upload button. You can remove any activity from that list before it is sent.

**It sends nothing anywhere else.** Fit Sync has no analytics, no telemetry, no crash
reporting, and no servers of its own. No data is sent to the extension's developers.

## Data stored on your computer

Fit Sync stores the following in your browser's local extension storage
(`chrome.storage.local`). It never leaves your computer except as described above:

| Data | Why |
|---|---|
| The API key issued by the service you connected, and which of that service's environments issued it | To upload on your behalf |
| A pairing code and approval link, while you are connecting | To complete the pairing; discarded as soon as it succeeds or expires |
| Your athlete profile's time zone, read from that service | To match each dive to the right calendar day |
| The current batch: activity ids, names, types, dates, per-activity status, the discipline and planned-workout identifier of Freediver app sessions, and the upload and workout identifiers returned by the service | So the sync can resume if the browser closes mid-run, and so the same dive is not uploaded twice |
| The identifiers of workouts created during the current sync | So a second dive on the same day is not attached to the first dive's workout |
| How far back your dives, and separately your Freediver app sessions, have been synced | So "New dives" knows where to start |
| Your chosen language for workout names, and whether searches look for Garmin dives or Freediver app sessions | Preferences; they are kept when you disconnect |

Fit Sync authenticates to Garmin with the session cookies your browser already holds, plus
the CSRF token Garmin publishes in the page itself (`<meta name="csrf-token">`). If that tag
is absent it looks for the same token among the cookies for connect.garmin.com. It reads
nothing else from the page, does not intercept the page's network traffic, and never handles
a Garmin access token or password.

If no Garmin Connect tab is open when a sync starts, Fit Sync opens one in the background
and closes it again if it does not load.

## What Fit Sync does **not** collect

- Browsing history, page contents, or activity on any site other than Garmin Connect
- Passwords or credentials of any kind
- Location, contacts, financial information, or health data beyond the dive activities you
  explicitly choose to sync
- Anything at all for advertising

Fit Sync does not sell or transfer your data to third parties, does not use it for
advertising or credit assessment, and does not use it for any purpose other than the single
purpose described at the top of this policy.

## Retention and deletion

- **Local data:** removing the extension from your browser deletes everything it stored.
  Pressing "Disconnect" removes everything belonging to that account — the API key, the time
  zone, the current batch, and the record of how far back you have synced — because none of
  it is meaningful to a different account. Your language preference is kept. Pressing "Done"
  clears the current batch only.
- **Uploaded dives:** once a FIT file has been sent, it belongs to your account on the
  service you connected, and that service's own privacy policy and deletion controls apply.
  Fit Sync cannot delete it for you.
- **The API key:** it is issued by the connected service and can be revoked there at any
  time, from the device list in your account. Revoking it stops Fit Sync from uploading
  anything further.

## Permissions and why they are needed

| Permission | Reason |
|---|---|
| `https://connect.garmin.com/*` | Read your own dive activity list and download your own FIT exports |
| The connected service's API host | Upload FIT files and link them to your workouts |
| `storage` | Keep the API key and sync progress described above |
| `alarms` | Resume an interrupted sync |

Fit Sync does **not** request the `tabs` permission. Finding the Garmin Connect tab the sync
runs in is covered by the `https://connect.garmin.com/*` host permission above, which is
limited to that one site — so the extension has no way to see any other tab you have open.

The API key is stored unencrypted, like anything in `chrome.storage.local`. It is scoped to
uploading dives on your behalf and you can revoke it at any time from the device list in
your account on the connected service.

## Contact

Fit Sync is an open-source project ([MIT](LICENSE)) with no individual owner or support desk.
Questions about this policy, and anything else about the extension, go to
[GitHub issues](https://github.com/fit-tools/chrome-fit-sync/issues).

Issues are public, so do not post an API key, a Garmin credential, or anything else private
in one.

You do not need to contact anyone to exercise any right described here. Everything Fit Sync
holds about you is on your own computer and is removed by uninstalling the extension, and the
key it uses is revoked from the connected service's own device list — neither needs our
involvement, and neither is something we could do on your behalf.

## Changes

If this policy changes, the effective date above changes with it, and the new version
replaces this file in the extension's public repository.

## Not affiliated with Garmin

Fit Sync is an independent tool. It is not made, endorsed, or supported by Garmin Ltd. or
its subsidiaries. "Garmin" and "Garmin Connect" are used only to describe what the extension
works with.
