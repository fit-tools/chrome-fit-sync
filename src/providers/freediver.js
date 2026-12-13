/**
 * freediver.club destination provider.
 *
 * Pairing is the API's device-link flow (connections v7) rather than a browser OAuth round
 * trip: we ask for a 6-digit code plus a signed poll token, the user approves the code while
 * signed in to the web app, and we poll with the token until the API hands us a long-lived
 * key. The code alone can no longer fetch the key — only the token this extension holds can.
 * Nothing here ever sees the user's password, and the key is revocable from the web app's
 * device list.
 *
 * Wire shapes mirror `cloud-api/apps/api` and `planner-plus100/src/lib/api/fit-import.ts`.
 */

import { config } from "../config.js";
import { ProviderError } from "../lib/errors.js";

const settings = config.providers.freediver;

/**
 * One API call.
 *
 * Never `credentials: "include"` — the API answers `Access-Control-Allow-Origin: *`
 * without `Allow-Credentials`, so a credentialed request fails the CORS check outright.
 * Auth is the header, nothing else. Multipart bodies must not carry a hand-set
 * Content-Type; the browser writes the boundary.
 */
async function call(path, { method = "GET", body, apiKey, pollToken } = {}) {
  const isMultipart = body instanceof FormData;
  const headers = {};
  if (apiKey) headers["x-api-key"] = apiKey;
  if (pollToken) headers["X-Link-Poll-Token"] = pollToken;
  if (!isMultipart && body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(`${settings.apiBase}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : isMultipart ? body : JSON.stringify(body),
  });

  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const envelope = payload?.error;
    const message =
      (typeof envelope === "object" ? envelope?.message : envelope) ??
      `${response.status} ${response.statusText}`;
    throw new ProviderError(
      response.status,
      message,
      typeof envelope === "object" ? (envelope?.details ?? null) : null,
    );
  }

  return payload;
}

export const freediverProvider = {
  id: "freediver",
  // Shown as a label: the service list and the connection pill.
  name: "Freediver",
  tagline: "Training workouts and diary",
  status: "available",
  capabilities: { canCreateWorkout: true },

  auth: {
    /**
     * Start a device link. The API composes `redirect_url` itself from its configured
     * web-app base, so the extension never has to know which environment's app to open.
     *
     * `poll_token` is returned only here, only once, and is the sole credential for the
     * poll — the caller must keep it with the pairing. It is opaque: never parse it.
     */
    async begin(deviceName) {
      const payload = await call("/connections/device-link", {
        method: "POST",
        // Lets the web app's device list show what this key belongs to.
        body: { device_name: deviceName, integration_type: "fit_sync_extension" },
      });
      const data = payload?.data;
      if (!data?.link_code || !data?.poll_token) {
        throw new ProviderError(500, "No device link was issued");
      }
      return {
        linkCode: data.link_code,
        pollToken: data.poll_token,
        expiresAt: new Date(data.link_code_expiry_date).getTime(),
        redirectUrl: data.redirect_url,
      };
    },

    /**
     * One poll, authenticated by the poll token from `begin`. Returns null while the user
     * has not approved yet.
     *
     * The read is one-shot on the server: the moment it returns a key, the pairing is
     * cleared and a second call 404s. So the caller must persist what it gets here before
     * doing anything else. A missing, forged or expired token is also a 404.
     */
    async poll(pollToken) {
      const payload = await call("/connections/device-link/api-key", { pollToken });
      const data = payload?.data;
      if (!data?.api_key) return null;
      return {
        apiKey: data.api_key,
        expiresAt: data.api_key_expiry_date
          ? new Date(data.api_key_expiry_date).getTime()
          : null,
        deviceName: data.device_name ?? null,
      };
    },
  },

  api: {
    /** The athlete's IANA timezone — every day bucket in the run loop depends on it. */
    async getProfile(cred) {
      const payload = await call("/user/me", { apiKey: cred.apiKey });
      return { timezone: payload?.data?.timezone ?? "UTC" };
    },

    /**
     * Depth workouts overlapping [startISO, endISO]. The endpoint filters on UTC days, so
     * this is a safe superset — the caller re-filters with `candidateWorkouts()`.
     */
    async listCandidateWorkouts(cred, startISO, endISO) {
      const query = new URLSearchParams({
        startDate: startISO,
        endDate: endISO,
        workoutTypes: "depth",
      });
      const payload = await call(`/user/workouts?${query}`, { apiKey: cred.apiKey });
      return (payload?.data ?? []).map((workout) => ({
        uuid: workout.uuid,
        name: workout.name ?? null,
        scheduled_at: workout.scheduled_at ?? null,
        dominant_discipline: workout.dominant_discipline ?? null,
      }));
    },

    /** An empty depth-training workout at `scheduledAtISO`. Association writes its plan. */
    async createWorkout(cred, scheduledAtISO, name) {
      const payload = await call("/user/workouts", {
        method: "POST",
        apiKey: cred.apiKey,
        body: {
          workout_type: "depth-training",
          scheduled_at: scheduledAtISO,
          ...(name ? { name } : {}),
        },
      });
      const uuid = payload?.data?.uuid;
      if (!uuid) throw new ProviderError(500, "Workout create returned no UUID");
      return uuid;
    },

    /**
     * Upload the FIT. A 409 means these exact bytes are already stored for this user and
     * is not a failure — the thrown error's `details` carries the existing `uploadId`
     * (and `workoutId`, when it is already associated), which is the documented way to
     * recover an upload whose id we lost.
     *
     * `options` associates on the fly (dive-import v17/v19), which is how Freediver app
     * sessions go up: `{ createWorkout: true, createWorkoutKind: "pool", discipline? }`. The
     * server then answers 201, or 202 with `associationPending` when the association was
     * queued; with no discipline to resolve it answers 400 with
     * `details.reason: "discipline_required"` and keeps the upload.
     */
    async importFit(cred, blob, fileName, options = {}) {
      const form = new FormData();
      form.append("file", blob, fileName);
      const query = new URLSearchParams();
      if (options.createWorkout) query.set("createWorkout", "true");
      if (options.createWorkoutKind) query.set("createWorkoutKind", options.createWorkoutKind);
      if (options.discipline) query.set("discipline", options.discipline);
      const search = query.toString();
      const payload = await call(`/dives/import${search ? `?${search}` : ""}`, {
        method: "POST",
        apiKey: cred.apiKey,
        body: form,
      });
      return payload?.data ?? null;
    },

    /** Link an upload's dives to a workout. Omit `discipline` to inherit the workout's. */
    async associate(cred, uploadId, workoutUuid, discipline) {
      await call(`/dives/upload/${encodeURIComponent(uploadId)}/associate`, {
        method: "POST",
        apiKey: cred.apiKey,
        body: { workoutUUID: workoutUuid, ...(discipline ? { discipline } : {}) },
      });
    },
  },
};
