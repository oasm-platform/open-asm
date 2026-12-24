/**
 * The geo-ip databases could not be read (missing or damaged files). Transient
 * by nature: callers retry later. Deliberately not an `InvalidInputError`,
 * which would blame the caller's input.
 *
 * The message is generic on purpose: the library's text names files of the
 * host. The raw error is kept as `cause` for logs.
 */
export class GeoProviderUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GeoProviderUnavailableError';
  }
}
