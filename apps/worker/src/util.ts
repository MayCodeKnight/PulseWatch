/** A short description of a database or other error that cannot contain connection details. */
export function describeError(error: unknown): string {
  const { code, name, meta } = (error ?? {}) as {
    code?: unknown;
    name?: unknown;
    meta?: { driverAdapterError?: { cause?: { kind?: unknown } } };
  };
  const kind = meta?.driverAdapterError?.cause?.kind;
  for (const value of [kind, code, name]) {
    if (typeof value === 'string' && value) return value;
  }
  return 'unknown error';
}

/**
 * Stops WAITING after `timeoutMs`; the operation itself is not cancelled. Used for Redis commands,
 * which on a consumer connection otherwise wait until Redis is back.
 */
export async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'TIMEOUT' })), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
