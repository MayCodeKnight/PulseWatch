import type { Prisma, PrismaClient } from '@pulsewatch/database';
import type { HealthCheckTarget } from '@pulsewatch/health-engine';

/** What the worker reads from PostgreSQL, which is the source of truth for every setting. */
export interface MonitorForCheck extends HealthCheckTarget {
  readonly isActive: boolean;
}

export interface ScheduledMonitor {
  readonly id: string;
  readonly intervalSeconds: number;
}

export interface MonitorSource {
  findForCheck(monitorId: string): Promise<MonitorForCheck | null>;
  /** Every monitor that should have a schedule. */
  listActive(): Promise<ScheduledMonitor[]>;
}

export function createMonitorSource(
  db: Pick<PrismaClient, 'monitor'>,
  /** `scope` narrows which monitors this worker schedules; integration tests use it for their own rows. */
  { scope = {}, batchSize = 1000 }: { scope?: Prisma.MonitorWhereInput; batchSize?: number } = {},
): MonitorSource {
  return {
    findForCheck: (monitorId) =>
      db.monitor.findUnique({
        where: { id: monitorId },
        select: { id: true, url: true, timeoutMs: true, expectedStatus: true, isActive: true },
      }),

    async listActive() {
      const all: ScheduledMonitor[] = [];
      // Pages by id, so that rows created or deleted meanwhile cannot break the paging.
      for (let after = ''; ; ) {
        const page = await db.monitor.findMany({
          where: { AND: [scope, { isActive: true, id: { gt: after } }] },
          select: { id: true, intervalSeconds: true },
          orderBy: { id: 'asc' },
          take: batchSize,
        });
        all.push(...page);
        if (page.length < batchSize) return all;
        after = page[page.length - 1]!.id;
      }
    },
  };
}
