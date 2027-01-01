import 'dotenv/config';

import { createPrismaCheckStore } from '@pulsewatch/database';
import { createHealthCheckEngine } from '@pulsewatch/health-engine';
import { loadWorkerConfig } from './config.js';
import { createInfrastructure } from './infrastructure.js';
import { createLog } from './log.js';
import { createMonitorSource } from './monitors.js';
import { createWorkerRuntime } from './runtime.js';
import { describeError } from './util.js';

const log = createLog();

let config: ReturnType<typeof loadWorkerConfig>;
let infrastructure: ReturnType<typeof createInfrastructure>;
try {
  config = loadWorkerConfig();
  infrastructure = createInfrastructure(process.env, (message) => log('info', 'redis', { message }));
} catch (error) {
  // Configuration errors name the variable and never contain its value.
  log('error', 'worker.configuration_invalid', { reason: (error as Error).message });
  console.error('See apps/worker/.env.example for the environment variables.');
  process.exit(1);
}

const runtime = createWorkerRuntime({
  consumer: infrastructure.consumer,
  producer: infrastructure.producer,
  monitors: createMonitorSource(infrastructure.database),
  checks: createPrismaCheckStore(infrastructure.database),
  // Default address policy: public addresses only (SSRF protection).
  engine: createHealthCheckEngine({
    onInternalError: (error, monitorId) =>
      log('error', 'engine.internal_error', { monitorId, reason: describeError(error) }),
  }),
  log,
  concurrency: config.concurrency,
  reconcileIntervalMs: config.reconcileIntervalMs,
});

let stopping = false;

async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log('info', 'shutdown.started', { signal, activeJobs: runtime.activeJobs, timeoutMs: config.shutdownTimeoutMs });
  // Backstop: if something does not close, end the process anyway.
  setTimeout(() => process.exit(1), config.shutdownTimeoutMs + 15_000).unref();

  const { abandonedJobs } = await runtime.stop(config.shutdownTimeoutMs);
  // The database goes last, so that running checks can still store their results.
  await infrastructure.close();
  log(abandonedJobs > 0 ? 'warn' : 'info', 'shutdown.completed', { abandonedJobs });

  process.exitCode = abandonedJobs > 0 ? 1 : 0;
  // Connections that cannot be closed while Redis is away would keep the process alive.
  setTimeout(() => process.exit(), 1_000).unref();
}

// `once`: a second Ctrl+C ends the process immediately.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void stop(signal));
}

// An unreachable service does not stop the worker: it keeps retrying and recovers by itself.
try {
  await infrastructure.verify();
  log('info', 'worker.dependencies_ready');
} catch (error) {
  log('warn', 'worker.dependency_unavailable', { reason: (error as Error).message });
}
if (!stopping) {
  runtime.start();
  log('info', 'worker.started', {
    concurrency: config.concurrency,
    reconcileIntervalSeconds: config.reconcileIntervalMs / 1000,
  });
}
