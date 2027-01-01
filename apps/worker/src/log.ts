/**
 * One JSON object per line. Callers pass ids, counts and error categories. Never pass a raw error
 * object or a driver's message: they can carry connection strings, IP addresses and ports.
 */
export type LogLevel = 'info' | 'warn' | 'error';
export type Log = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

export const createLog =
  (write: (line: string, level: LogLevel) => void = writeToConsole): Log =>
  (level, event, fields = {}) =>
    write(JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }), level);

function writeToConsole(line: string, level: LogLevel): void {
  if (level === 'error') console.error(line);
  else console.log(line);
}
