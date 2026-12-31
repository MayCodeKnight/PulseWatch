/**
 * Checks that PostgreSQL and Redis are reachable with the worker's settings, then exits.
 *
 *   npm run check:infra -w apps/worker        (exit code 0: both reachable, 1: not)
 */
import 'dotenv/config';

import { createInfrastructure } from './infrastructure.js';

try {
  const infrastructure = createInfrastructure();
  try {
    await infrastructure.verify();
    console.log('PostgreSQL and Redis are reachable.');
  } finally {
    setTimeout(() => process.exit(1), 10_000).unref();
    await infrastructure.close();
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
