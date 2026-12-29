import { Prisma, type PrismaClient } from '../../../generated/prisma/client.js';
import { DuplicateEmailError, type UserStore } from './user.store.js';

/**
 * The Prisma implementation of `UserStore` - the only place in the auth module
 * that talks to the database.
 */

/** `select` lists exactly the columns that are safe to return - passwordHash is not one of them. */
const publicUserSelect = {
  id: true,
  name: true,
  email: true,
  createdAt: true,
} as const;

/** Prisma's code for "unique constraint failed". `User.email` is the only unique column besides the id. */
const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';

export function createPrismaUserStore(db: Pick<PrismaClient, 'user'>): UserStore {
  return {
    async create(user) {
      try {
        return await db.user.create({
          data: { name: user.name, email: user.email, passwordHash: user.passwordHash },
          select: publicUserSelect,
        });
      } catch (error) {
        // Relying on the database's unique index (instead of "check, then insert")
        // is race-free: two simultaneous registrations cannot both succeed.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === UNIQUE_CONSTRAINT_VIOLATION) {
          throw new DuplicateEmailError();
        }
        throw error;
      }
    },

    findByEmail: (email) =>
      db.user.findUnique({
        where: { email },
        select: { ...publicUserSelect, passwordHash: true },
      }),

    findById: (id) =>
      db.user.findUnique({
        where: { id },
        select: publicUserSelect,
      }),
  };
}
