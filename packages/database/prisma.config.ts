import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import { defineConfig } from 'prisma/config';

// For the Prisma CLI only (migrate, generate, validate). Variables already set in the environment
// win; then this package's .env; then the API's, which is where DATABASE_URL has lived so far.
config({
  path: ['./.env', '../../apps/api/.env'].map((file) => fileURLToPath(new URL(file, import.meta.url))),
  quiet: true,
});

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env.DATABASE_URL!,
  },
});
