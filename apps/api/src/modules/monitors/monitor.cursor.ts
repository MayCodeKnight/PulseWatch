import { AppError } from '../../lib/errors.js';
import type { ListPosition } from './monitor.store.js';

/**
 * Pagination cursors.
 *
 * A cursor says "continue after this row": it holds the `createdAt` and `id` of the last
 * row of the previous page (the two values the list is sorted by). It is base64url-encoded
 * so clients treat it as an opaque token - they should pass it back, not build or read it.
 *
 * It contains no user id and grants no access: the list query always filters by the
 * authenticated user, so a forged or stolen cursor can only move the position inside the
 * caller's own monitors.
 */

/** Same shape the ids have (Prisma cuid); also keeps odd characters out of database queries. */
export const MONITOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const invalidCursor = () => new AppError(400, 'INVALID_CURSOR', 'The cursor is not valid. Use the nextCursor value from a previous response.');

export function encodeCursor(position: ListPosition): string {
  return Buffer.from(JSON.stringify({ t: position.createdAt.toISOString(), i: position.id })).toString('base64url');
}

export function decodeCursor(cursor: string): ListPosition {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalidCursor();

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }

  const { t, i } = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as { t?: unknown; i?: unknown };
  if (typeof t !== 'string' || typeof i !== 'string' || !MONITOR_ID_PATTERN.test(i)) throw invalidCursor();

  const createdAt = new Date(t);
  // Round-trip check: only the exact canonical ISO form we produce is accepted.
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== t) throw invalidCursor();

  return { createdAt, id: i };
}
