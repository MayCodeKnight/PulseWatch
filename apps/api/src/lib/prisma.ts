import 'dotenv/config';

import { createPrismaClient } from '@pulsewatch/database';

/** The API process's Prisma client. How it is built (including the UTC session) is shared with the worker. */
export const prisma = createPrismaClient(process.env.DATABASE_URL);
