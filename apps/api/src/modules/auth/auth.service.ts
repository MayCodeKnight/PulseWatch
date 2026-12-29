import { AppError } from '../../lib/errors.js';
import type { LoginInput, RegisterInput } from './auth.schemas.js';
import type { TokenService } from './jwt.js';
import type { PasswordHasher } from './password.js';
import { DuplicateEmailError, type PublicUser, type UserStore } from './user.store.js';

/**
 * Authentication business logic. It knows nothing about Express (no req/res) and
 * nothing about Prisma (it only sees the `UserStore` interface), which keeps it
 * easy to read and easy to test.
 */

export interface AuthServiceDeps {
  users: UserStore;
  passwords: PasswordHasher;
  tokens: TokenService;
}

export interface LoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  /** Seconds until `accessToken` expires. */
  expiresIn: number;
  user: PublicUser;
}

/** Copies exactly the whitelisted fields, so a stray `passwordHash` can never slip through. */
function toPublicUser(user: PublicUser): PublicUser {
  return { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt };
}

// One message for every login failure, so responses cannot reveal whether the email exists.
const invalidCredentials = () => new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');

export type AuthService = ReturnType<typeof createAuthService>;

export function createAuthService({ users, passwords, tokens }: AuthServiceDeps) {
  return {
    async register(input: RegisterInput): Promise<PublicUser> {
      const passwordHash = await passwords.hash(input.password);

      try {
        const user = await users.create({ name: input.name, email: input.email, passwordHash });
        return toPublicUser(user);
      } catch (error) {
        if (error instanceof DuplicateEmailError) {
          throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', 'An account with this email already exists');
        }
        throw error; // unexpected: the error handler turns it into a generic 500
      }
    },

    async login(input: LoginInput): Promise<LoginResult> {
      const user = await users.findByEmail(input.email);

      if (!user) {
        // Spend the same Argon2 time as a real check so timing does not reveal
        // that this email is unknown.
        await passwords.verifyDummy(input.password);
        throw invalidCredentials();
      }

      const passwordMatches = await passwords.verify(user.passwordHash, input.password);
      if (!passwordMatches) {
        throw invalidCredentials();
      }

      const { token, expiresIn } = await tokens.sign(user.id);
      return { accessToken: token, tokenType: 'Bearer', expiresIn, user: toPublicUser(user) };
    },

    /** Loads the profile of an already-authenticated user (id comes from a verified token). */
    async getProfile(userId: string): Promise<PublicUser> {
      const user = await users.findById(userId);

      if (!user) {
        // The token is valid but its user no longer exists (e.g. account deleted).
        throw new AppError(401, 'TOKEN_INVALID', 'The access token is not valid', {
          'WWW-Authenticate': 'Bearer error="invalid_token"',
        });
      }
      return toPublicUser(user);
    },
  };
}
