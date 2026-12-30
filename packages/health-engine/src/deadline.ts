/**
 * One time budget for a whole check.
 *
 * Separate timeouts for DNS, connecting and reading would add up to more than the user configured,
 * and socket timeouts only measure inactivity: a server that sends one byte per second would never
 * trigger them. A single timer covers everything, and its signal stops whatever is in progress.
 */
export interface Deadline {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** Must be called when the check ends, or the timer would keep running. */
  dispose(): void;
}

export function startDeadline(timeoutMs: number): Deadline {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { timeoutMs, signal: controller.signal, dispose: () => clearTimeout(timer) };
}
