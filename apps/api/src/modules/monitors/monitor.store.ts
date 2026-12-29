/**
 * The contract between the monitor service and "wherever monitors are stored".
 *
 * Same idea as `UserStore` in the auth module: the service depends on this small
 * interface instead of on Prisma, so the business logic stays free of database
 * details and the tests can use an in-memory implementation. The real one is in
 * `monitor.repository.ts`.
 *
 * SECURITY DESIGN - READ THIS FIRST
 * Every method takes the owner's id (`ownerId`) as a REQUIRED first argument, and
 * every lookup, update and delete is filtered by it. There is deliberately no method
 * that finds, changes or removes a monitor by its id alone - so a caller cannot
 * forget the ownership check, and "someone else's monitor" is indistinguishable from
 * "no such monitor" at this level (the result is simply null / false).
 */

/** A monitor as it may be shown to clients. `userId` is left out on purpose: the caller IS the owner. */
export interface Monitor {
  id: string;
  name: string;
  url: string;
  intervalSeconds: number;
  timeoutMs: number;
  expectedStatus: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Fields a client may set when creating a monitor. Omitted optional fields get the database defaults. */
export interface NewMonitor {
  name: string;
  url: string;
  intervalSeconds?: number;
  timeoutMs?: number;
  expectedStatus?: number;
}

/** Fields a client may change. Never includes id, owner or timestamps. */
export interface MonitorPatch {
  name?: string;
  url?: string;
  intervalSeconds?: number;
  timeoutMs?: number;
  expectedStatus?: number;
  isActive?: boolean;
}

/** A position in the list order (see `list`). Rows come back strictly AFTER this position. */
export interface ListPosition {
  createdAt: Date;
  id: string;
}

/** Thrown by `create` when the owner no longer exists (e.g. a still-valid token of a deleted account). */
export class OwnerNotFoundError extends Error {
  constructor() {
    super('Monitor owner does not exist');
    this.name = 'OwnerNotFoundError';
  }
}

export interface MonitorStore {
  /** Throws `OwnerNotFoundError` if `ownerId` is not an existing user. */
  create(ownerId: string, data: NewMonitor): Promise<Monitor>;

  /**
   * The owner's monitors in a fixed order: newest first (`createdAt` descending), ties broken
   * by `id` descending, so the order is total and identical on every call. Returns at most
   * `limit` rows, starting strictly after `after` (or from the beginning if omitted).
   */
  list(ownerId: string, options: { limit: number; after?: ListPosition }): Promise<Monitor[]>;

  /** null if the monitor does not exist OR belongs to someone else. */
  findById(ownerId: string, id: string): Promise<Monitor | null>;

  /**
   * One atomic "update where id AND owner" - there is no separate check-then-update step
   * that a concurrent delete could slip between. null if no such monitor of this owner exists.
   */
  update(ownerId: string, id: string, patch: MonitorPatch): Promise<Monitor | null>;

  /** One atomic "delete where id AND owner". false if no such monitor of this owner existed. */
  remove(ownerId: string, id: string): Promise<boolean>;
}
