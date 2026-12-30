/**
 * Runs ONE health check by hand. Nothing is scheduled and nothing repeats.
 *
 *   npm run check:run -w apps/api -- --url https://one.one.one.one [--expect 200] [--timeout 10000]
 *       tries a URL without touching the database
 *
 *   npm run check:run -w apps/api -- --monitor <id> [--no-save]
 *       checks a stored monitor and saves the result as a Check row
 *
 * In PowerShell, quote the separator ('--'); PowerShell swallows a bare one.
 *
 * A tool for developers and operators: anyone who can run it already has the database password,
 * so it does not ask which user a monitor belongs to.
 *
 * Exit code: 0 the check succeeded, 1 the check failed, 2 the check could not be run or saved.
 */
import { parseArgs } from 'node:util';
import {
  createCheckRunner,
  createHealthCheckEngine,
  type HealthCheckResult,
} from '@pulsewatch/health-engine';

const USAGE = 'usage: check:run -- (--url <url> [--expect 200] [--timeout 10000] | --monitor <id> [--no-save])';

const engine = createHealthCheckEngine({
  onInternalError: (error) => console.error('internal error during the check:', error),
});

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      monitor: { type: 'string' },
      expect: { type: 'string', default: '200' },
      timeout: { type: 'string', default: '10000' },
      'no-save': { type: 'boolean', default: false },
    },
  });

  if ((values.url === undefined) === (values.monitor === undefined)) {
    console.error(USAGE);
    return 2;
  }

  if (values.url !== undefined) {
    return report(
      await engine.check({
        id: 'manual',
        url: values.url,
        expectedStatus: Number(values.expect),
        timeoutMs: Number(values.timeout),
      }),
      'not saved (ad-hoc URL)',
    );
  }

  return checkStoredMonitor(values.monitor!, !values['no-save']);
}

async function checkStoredMonitor(id: string, save: boolean): Promise<number> {
  // Imported here, so that checking a plain URL needs no database at all.
  const { prisma } = await import('../lib/prisma.js');
  const { createPrismaCheckStore } = await import('../modules/checks/check.repository.js');
  try {
    const monitor = await prisma.monitor.findUnique({
      where: { id },
      select: { id: true, url: true, timeoutMs: true, expectedStatus: true },
    });
    if (!monitor) {
      console.error('No monitor with that id.');
      return 2;
    }

    if (!save) return report(await engine.check(monitor), 'not saved (--no-save)');

    const runner = createCheckRunner({ engine, store: createPrismaCheckStore(prisma) });
    const { result, stored } = await runner.run(monitor);
    return report(result, stored ? 'saved to the Check table' : 'not saved (the monitor was just deleted)');
  } finally {
    await prisma.$disconnect();
  }
}

function report(result: HealthCheckResult, storage: string): number {
  console.log(JSON.stringify(result, null, 2));
  console.log(storage);
  return result.success ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error('The check could not be run:', error instanceof Error ? error.message : error);
    process.exitCode = 2;
  },
);
