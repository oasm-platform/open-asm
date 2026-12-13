/** Why the geo-ip service could not answer; the only detail that is stored or shown. */
export type GeoProviderFailureReason = 'timeout' | 'unavailable';

/**
 * The geo-ip service could not answer (network error, timeout, 5xx, a broken
 * reply). Transient by nature: callers retry later. Deliberately not an
 * `InvalidInputError`, which would blame the caller's input.
 *
 * The message is generic on purpose: the library's text names the host and
 * port of the internal service. The raw error is kept as `cause` for logs.
 */
export class GeoProviderUnavailableError extends Error {
  readonly reason: GeoProviderFailureReason;

  constructor(message: string, options?: { cause?: unknown; reason?: GeoProviderFailureReason }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'GeoProviderUnavailableError';
    this.reason = options?.reason ?? 'unavailable';
  }
}
