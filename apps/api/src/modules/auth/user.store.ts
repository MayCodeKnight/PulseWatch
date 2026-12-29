/**
 * The contract between the auth service and "wherever users are stored".
 *
 * The service depends on this small interface rather than on Prisma directly.
 * That keeps database details (and Prisma's error types) out of the business
 * logic, and lets the tests run against an in-memory store. The real
 * implementation lives in `user.repository.ts`.
 */

/** A user as it may be shown to clients. Deliberately has no password data. */
export interface PublicUser {
  id: string;
  name: string | null;
  email: string;
  createdAt: Date;
}

/** Only returned by `findByEmail`, for password verification during login. */
export interface UserWithCredentials extends PublicUser {
  passwordHash: string;
}

export interface NewUser {
  name: string;
  /** Already normalised (trimmed, lower-cased) by the request schema. */
  email: string;
  passwordHash: string;
}

export interface UserStore {
  /** Throws `DuplicateEmailError` if the email is already registered. */
  create(user: NewUser): Promise<PublicUser>;
  findByEmail(email: string): Promise<UserWithCredentials | null>;
  findById(id: string): Promise<PublicUser | null>;
}

export class DuplicateEmailError extends Error {
  constructor() {
    super('Email is already registered');
    this.name = 'DuplicateEmailError';
  }
}
