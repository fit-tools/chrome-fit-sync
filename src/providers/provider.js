/**
 * Destination providers.
 *
 * A provider is a dive-log service Fit Sync can push FIT files to. The extension itself
 * knows nothing about any particular service: the popup renders whatever the registry
 * lists, and the run loop in background.js only ever calls the interface below.
 *
 * Interface:
 *
 *   id           stable key used in storage (`connection.providerId`)
 *   name         display name
 *   tagline      one line under the name on the connect screen
 *   status       "available" | "coming-soon"
 *   capabilities { canCreateWorkout }
 *   auth.begin(deviceName)   -> { linkCode, pollToken, expiresAt, redirectUrl }
 *   auth.poll(pollToken)     -> { apiKey, expiresAt, deviceName } | null while unapproved
 *   api.getProfile(cred)                            -> { timezone }
 *   api.listCandidateWorkouts(cred, startISO, endISO) -> [{ uuid, name, scheduled_at,
 *                                                           dominant_discipline }]
 *   api.createWorkout(cred, scheduledAtISO, name)   -> uuid
 *   api.importFit(cred, blob, fileName, options?)   -> { uploadId, kind, diveCount,
 *                                                        startedAt, deepestDepthM,
 *                                                        workoutUUID, associationPending }
 *                     options: { createWorkout, createWorkoutKind, discipline } — the
 *                     on-the-fly association Freediver app (pool) sessions use
 *   api.associate(cred, uploadId, workoutUuid, discipline) -> void
 *
 * `cred` is the stored `connection` object. Every api method throws `ProviderError` on a
 * non-2xx, carrying the status and the error envelope's `details` (the 409 duplicate
 * payload is load-bearing — see the run loop).
 */

import { freediverProvider } from "./freediver.js";

export { ProviderError } from "../lib/errors.js";

/**
 * Everything the popup offers, in listed order. Entries whose status is not "available"
 * are shown but cannot be connected.
 *
 * Adding a service here is all it takes for the popup to list it — see DESTINATIONS.md.
 */
export const PROVIDERS = [freediverProvider];

export function getProvider(id) {
  const provider = PROVIDERS.find((p) => p.id === id);
  if (!provider) throw new Error(`Unknown provider: ${id}`);
  return provider;
}

/** The providers the popup may actually connect to. */
export function availableProviders() {
  return PROVIDERS.filter((p) => p.status === "available");
}
