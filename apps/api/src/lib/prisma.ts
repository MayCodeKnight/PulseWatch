import 'dotenv/config';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client.js';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL is not configured');
}

const adapter = new PrismaPg({
  connectionString: databaseUrl,
  // The session must be UTC. The adapter (7.10.1) sends timestamps as UTC clock time without an
  // offset, and reads them back ignoring the offset. In any other session time zone, every stored
  // instant (createdAt, updatedAt, checkedAt) is silently off by the server's UTC offset.
  // Any other process that connects with this adapter needs the same setting.
  options: '-c TimeZone=UTC',
});

export const prisma = new PrismaClient({
  adapter,
});
