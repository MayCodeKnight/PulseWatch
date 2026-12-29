/**
 * An error that is safe to show to API clients.
 *
 * Throw this (from services or middleware) when you want a specific HTTP status
 * and a stable machine-readable `code`. The central error handler turns it into
 * `{ "error": { "code", "message" } }`. Anything that is NOT an `AppError` is
 * treated as unexpected and reported to the client as a generic 500, so internal
 * details (database errors, stack traces) cannot leak.
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra response headers, e.g. `WWW-Authenticate` on a 401. */
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}
