/**
 * Error types shared by the providers and the run loop. Lives on its own so a provider
 * can throw it without importing the registry that lists that provider.
 */

/**
 * A provider call that came back non-2xx.
 *
 * `details` is the error envelope's `details` object. It is load-bearing for the
 * freediver.club 409 on `/dives/import`, which carries the existing upload's id — the
 * only way to recover an upload whose id the extension lost.
 */
export class ProviderError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.details = details;
  }
}
