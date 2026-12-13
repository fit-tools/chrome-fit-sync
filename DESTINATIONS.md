# Adding a destination

A **destination** is a dive-log service Fit Sync can push FIT files to. The extension has no
knowledge of any particular service: the popup renders whatever the registry lists, and the
run loop in `src/background.js` only ever calls the interface below.

Adding one means writing a single file and registering it. Nothing in `background.js`,
`popup.js`, `content.js`, or `sources/garmin.js` should need to change.

## The five steps

1. Write `src/providers/<your-service>.js` exporting one provider object (shape below).
2. Add it to the `PROVIDERS` array in `src/providers/provider.js`.
3. Add any settings it needs under `providers` in `src/config.js`.
4. Add its API host to `host_permissions` in `manifest.json`. Note that `scripts/build.mjs`
   strips any host that looks like a development one — anything on `http://`, or with
   `staging.` in it — so a production host containing either would be **silently dropped
   from the shipped build**. The build asserts the hosts it requires; add yours to
   `REQUIRED_HOSTS` there so a mistake fails the build instead of the extension.
5. Reload the extension. It appears in the popup's service list on its own.

## The provider object

```js
export const yourProvider = {
  id: "your-service",          // stable key; stored in connection.providerId
  name: "Your Service",        // shown in the popup's service list
  status: "available",         // or "coming-soon" — listed but not connectable
  capabilities: { needsDiscipline: true, canCreateWorkout: true },

  auth: {
    async begin(deviceName) { /* → { linkCode, pollToken, expiresAt, redirectUrl } */ },
    async poll(pollToken)   { /* → { apiKey, expiresAt, deviceName } | null */ },
  },

  api: {
    async getProfile(cred)                              { /* → { timezone } */ },
    async listCandidateWorkouts(cred, startISO, endISO) { /* → [workout] */ },
    async createWorkout(cred, scheduledAtISO, name)     { /* → uuid */ },
    async importFit(cred, blob, fileName, options)      { /* → { uploadId, … } */ },
    async associate(cred, uploadId, workoutUuid, discipline) { /* → void */ },
  },
};
```

`cred` is the stored connection record — `{ providerId, apiKey, expiresAt, deviceName,
connectedAt, environment }`. Every method receives it; how you turn it into a request header
is yours. `environment` records which API issued the key: a key minted by a staging or local
host is meaningless to production, and the rejection looks exactly like a revoked key, so
the extension refuses to use a connection whose environment is not the one it is built for.

## Errors are part of the interface

Throw `ProviderError` from `src/lib/errors.js` on any non-2xx:

```js
throw new ProviderError(response.status, message, errorBody?.details ?? null);
```

The run loop branches on `status`, so getting these right matters more than the messages:

| Where | Status | What the run loop does |
|---|---|---|
| `importFit` | `409` | Treats it as **already uploaded**. Reads `error.details.uploadId`; if `details.workoutId` is also set the row is finished, otherwise it resumes at the day-matching step. |
| `importFit` | anything else | Row fails, message shown verbatim. |
| `createWorkout` | `null`, `≥500`, `408`, `429` | **Ambiguous** — the workout may exist. Never re-posted; the row goes to the review queue. |
| `associate` | `409` | Already linked — possibly to a different workout. Row is done, and marked a duplicate. If `error.details.workoutId` is set the row records that workout; otherwise it records nothing rather than guessing. |
| `associate` | anything else | Row goes to the review queue with the message shown verbatim. |

The `409`-with-`details` contract on `importFit` is the important one. Fit Sync stores the
`uploadId` locally, but if that is ever lost, re-uploading the same bytes and reading the id
back off the 409 is the only recovery. A service that cannot do that will make duplicate
uploads after any interruption.

## What each method must return

**`getProfile`** → `{ timezone }`, an IANA name like `"Europe/Warsaw"`. Every calendar-day
bucket depends on it. Return `"UTC"` if the service has no such concept.

**`listCandidateWorkouts`** → `[{ uuid, name, scheduled_at, dominant_discipline }]`.
`scheduled_at` must be a parseable instant. A **superset is fine and expected** — the run
loop re-filters to the exact local day with `candidateWorkouts()` in
`src/lib/fit-import-logic.js`, so an API that only filters on UTC days still works.

**`createWorkout`** → the new workout's id, as a string.

**`importFit`** → `{ uploadId, diveCount, startedAt, deepestDepthM }`. `options` is only
sent for Freediver app (pool) sessions: `{ createWorkout: true, createWorkoutKind: "pool",
discipline? }` — upload and file it in one call; a destination without pool sessions can
ignore it, as those rows are only found for freediver.club's own watch app. Only `uploadId` is
load-bearing; the rest is shown in the popup and may be `null`. The FIT arrives as a `Blob`
— note that the `file` field name and any size cap live inside your provider, not in the
run loop.

**`associate`** → nothing. Omitting `discipline` means "inherit whatever the target
workout already has", which is what the run loop sends when the target has its own.

## Sign-in

`auth.begin` / `auth.poll` are shaped around a **code-and-approve** flow: the extension asks
for a code, shows it, opens `redirectUrl` in a tab for the user to confirm, then polls until
`poll()` stops returning `null`. `poll()` gets the `pollToken` that `begin` returned, which
the pairing record keeps: a service whose code alone fetches the credential lets anyone who
guesses a code take the key, so freediver.club's poll is authenticated by a separate token
(`X-Link-Poll-Token`) only the extension holds. A destination with no such token can return
its code as `pollToken`. `expiresAt` is epoch milliseconds; the popup counts down to
it and offers a fresh code once passed.

This is the only sign-in shape the popup renders today. A destination using a redirect-based
OAuth flow would additionally need a branch in the popup's `pairing` view and probably the
`identity` permission in the manifest — the provider seam allows it, the UI does not yet.

If `poll()` can only ever return the credential **once** (as freediver.club's does — the
server clears the pairing as it hands the key over), persist it before doing anything else.
`background.js` already writes the connection before clearing the pairing record.

## Capabilities

- **`needsDiscipline`** — when true, the popup requires a discipline to be chosen before the
  upload button enables, and that value is passed to `associate`.
- **`canCreateWorkout`** — declared but **not yet consulted** by the run loop, which always
  attempts `createWorkout` when a day has no candidates. A destination that cannot create
  workouts needs this honoured first: the correct behaviour is to send those rows to the
  review queue instead. Fix it in `processItem()` in `src/background.js` when you hit it.

## Known coupling to be honest about

The run loop assumes a service that models **uploads**, **workouts**, and **depth
disciplines**, and that lets one upload attach to exactly one workout. That is not a
universal shape. A destination that just accepts FIT files with no notion of a session can
be made to work by having `listCandidateWorkouts` return `[]`, `createWorkout` return a
synthetic id, and `associate` be a no-op — but that is a workaround, not a design. If a
second real destination disagrees on this shape, the honest fix is to lift the
create-or-review decision into the provider rather than bend the service to fit.

## Checklist

- [ ] `src/providers/<name>.js` written, no imports from `background.js` or `popup.js`
- [ ] Registered in `PROVIDERS`
- [ ] Settings under `config.providers.<id>`
- [ ] API host in `manifest.json` → `host_permissions`
- [ ] `ProviderError` thrown with a real `status` on every failure path
- [ ] `importFit` surfaces `details.uploadId` on 409
- [ ] Never sends `credentials: "include"` unless the API actually sets
      `Access-Control-Allow-Credentials` — a wildcard `Allow-Origin` plus credentials fails
      CORS outright
- [ ] Appears in the popup, connects, and completes one dive end to end
- [ ] Listed in the README's Destinations table
