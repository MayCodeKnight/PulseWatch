import 'dotenv/config';

import { createInfrastructure } from './infrastructure.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

let infrastructure: ReturnType<typeof createInfrastructure>;
try {
  infrastructure = createInfrastructure();
} catch (error) {
  // Configuration errors name the variable and never contain its value.
  console.error(`PulseWatch worker cannot start: ${(error as Error).message}`);
  console.error('See apps/worker/.env.example for the required environment variables.');
  process.exit(1);
}

let stopping = false;

async function stop(exitCode: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  // Backstop: if something does not close, end the process anyway.
  setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
  await infrastructure.close();
}

// `once`: a second Ctrl+C ends the process immediately.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    console.log(`PulseWatch worker stopping (${signal})`);
    void stop(0);
  });
}

try {
  await infrastructure.verify();
  console.log('PulseWatch worker ready: PostgreSQL and Redis are reachable. No jobs are processed yet.');
} catch (error) {
  if (!stopping) {
    console.error(`PulseWatch worker cannot start: ${(error as Error).message}`);
    await stop(1);
  }
}
