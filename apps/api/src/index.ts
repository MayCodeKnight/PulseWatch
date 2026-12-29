import 'dotenv/config';

import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { createPrismaUserStore } from './modules/auth/user.repository.js';
import { createPrismaMonitorStore } from './modules/monitors/monitor.repository.js';

const port = Number(process.env.PORT ?? 4000);

// Fail closed: without valid security configuration (e.g. JWT_SECRET) the server must not start.
let config;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    console.error('See apps/api/.env.example for the required environment variables.');
    process.exit(1);
  }
  throw error;
}

const app = createApp({
  config,
  users: createPrismaUserStore(prisma),
  monitors: createPrismaMonitorStore(prisma),
  checkDatabase: async () => {
    await prisma.$queryRaw`SELECT 1`;
  },
});

app.listen(port, () => {
  console.log(`PulseWatch API listening on http://localhost:${port}`);
});
