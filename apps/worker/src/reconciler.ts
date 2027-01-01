/**
 * Keeps one BullMQ Job Scheduler per active monitor. PostgreSQL says what should exist; this makes
 * Redis match it. It is the only code that writes schedules.
 *
 * Every step is keyed by the monitor's scheduler id, so running it again, or from two workers at
 * once, cannot create duplicates.
 */
import {
  describeRedisError,
  HEALTH_CHECK_JOB,
  isMonitorSchedulerId,
  schedulerIdFor,
  type HealthCheckQueue,
} from '@pulsewatch/queue';
import type { Log } from './log.js';
import type { ScheduledMonitor } from './monitors.js';
import { describeError, withTimeout } from './util.js';

export type SchedulerQueue = Pick<
  HealthCheckQueue,
  | 'getJobSchedulersCount'
  | 'getJobSchedulers'
  | 'getJobScheduler'
  | 'upsertJobScheduler'
  | 'removeJobScheduler'
  | 'getJobState'
>;

type Scheduler = NonNullable<Awaited<ReturnType<SchedulerQueue['getJobScheduler']>>>;

export interface ReconcileSummary {
  active: number;
  created: number;
  /** The interval (or something else stored in the schedule) changed. */
  rescheduled: number;
  /** The schedule existed but had no next run. */
  repaired: number;
  removed: number;
  failed: number;
}

export interface ReconcilerDependencies {
  queue: SchedulerQueue;
  listActiveMonitors: () => Promise<ScheduledMonitor[]>;
  isRedisReady: () => boolean;
  log: Log;
  /** Pause between the end of one run and the start of the next. */
  intervalMs: number;
  /** Upper bound for one Redis operation. */
  operationTimeoutMs?: number;
  /** A guard for values that did not come through the API, which allows 60 to 86400. */
  minIntervalSeconds?: number;
  maxIntervalSeconds?: number;
}

const PAGE_SIZE = 500;
/** A job in one of these states will still run. */
const PENDING_STATES: ReadonlySet<string> = new Set(['delayed', 'waiting', 'prioritized', 'active', 'waiting-children']);

export function createReconciler({
  queue,
  listActiveMonitors,
  isRedisReady,
  log,
  intervalMs,
  operationTimeoutMs = 5_000,
  minIntervalSeconds = 60,
  maxIntervalSeconds = 86_400,
}: ReconcilerDependencies) {
  const bounded = <T>(operation: Promise<T>) => withTimeout(operation, operationTimeoutMs);

  async function listSchedulers(): Promise<Map<string, Scheduler>> {
    const found = new Map<string, Scheduler>();
    const count = await bounded(queue.getJobSchedulersCount());
    for (let start = 0; start < count; start += PAGE_SIZE) {
      for (const scheduler of await bounded(queue.getJobSchedulers(start, start + PAGE_SIZE - 1, true))) {
        if (isMonitorSchedulerId(scheduler.key)) found.set(scheduler.key, scheduler);
      }
    }
    return found;
  }

  const create = (schedulerId: string, monitorId: string, every: number) =>
    bounded(
      queue.upsertJobScheduler(
        // BullMQ types the scheduler id as a job name; it is any string.
        schedulerId as typeof HEALTH_CHECK_JOB,
        { every },
        { name: HEALTH_CHECK_JOB, data: { monitorId } },
      ),
    );

  /**
   * Remove and create, never update in place: after a changed interval BullMQ 6.9 keeps the time
   * offset computed for the OLD interval, and applies it the next time a run is late. A monitor
   * moved from daily to every minute could then go unchecked for hours.
   */
  async function replace(schedulerId: string, monitorId: string, every: number) {
    await bounded(queue.removeJobScheduler(schedulerId));
    await create(schedulerId, monitorId, every);
  }

  const isOutdated = (scheduler: Scheduler, monitorId: string, every: number) =>
    scheduler.every !== every ||
    // An offset larger than the interval is the leftover described above.
    (scheduler.offset ?? 0) >= every ||
    scheduler.name !== HEALTH_CHECK_JOB ||
    (scheduler.template?.data as { monitorId?: unknown } | undefined)?.monitorId !== monitorId;

  /**
   * BullMQ creates the next run when a worker picks up the current one. If that step fails, the
   * schedule stays registered but never fires again.
   */
  async function hasNoNextRun(schedulerId: string, scheduler: Scheduler): Promise<boolean> {
    if (scheduler.next == null || scheduler.next > Date.now()) return false;
    // BullMQ names the job of a scheduled run "repeat:<scheduler id>:<time>".
    const state = await bounded(queue.getJobState(`repeat:${schedulerId}:${scheduler.next}`));
    if (PENDING_STATES.has(state)) return false;
    // A worker may have moved the schedule on in the meantime.
    const latest = await bounded(queue.getJobScheduler(schedulerId));
    return latest?.next === scheduler.next;
  }

  async function reconcileOnce(): Promise<ReconcileSummary> {
    if (!isRedisReady()) throw Object.assign(new Error('Redis is not connected'), { code: 'REDIS_NOT_CONNECTED' });

    // Redis first, then PostgreSQL: a schedule seen here belongs to a monitor that existed before
    // the query below, so "not in the result" really means paused or deleted.
    const existing = await listSchedulers();
    const monitors = await listActiveMonitors();
    const summary: ReconcileSummary = {
      active: monitors.length,
      created: 0,
      rescheduled: 0,
      repaired: 0,
      removed: 0,
      failed: 0,
    };

    /** One monitor's failure does not stop the others; a lost connection stops the run. */
    async function step(monitorId: string | undefined, work: () => Promise<unknown>) {
      if (!isRedisReady()) throw Object.assign(new Error('Redis is not connected'), { code: 'REDIS_NOT_CONNECTED' });
      try {
        await work();
      } catch (error) {
        summary.failed += 1;
        // The first one is enough to diagnose; the count is in the summary.
        if (summary.failed === 1) log('warn', 'reconcile.step_failed', { monitorId, reason: describeRedisError(error) });
      }
    }

    for (const { id: monitorId, intervalSeconds } of monitors) {
      const schedulerId = schedulerIdFor(monitorId);
      const current = existing.get(schedulerId);
      existing.delete(schedulerId);
      const every = Math.min(Math.max(intervalSeconds, minIntervalSeconds), maxIntervalSeconds) * 1000;

      await step(monitorId, async () => {
        if (!current) {
          await create(schedulerId, monitorId, every);
          summary.created += 1;
        } else if (isOutdated(current, monitorId, every)) {
          await replace(schedulerId, monitorId, every);
          summary.rescheduled += 1;
        } else if (await hasNoNextRun(schedulerId, current)) {
          await replace(schedulerId, monitorId, every);
          summary.repaired += 1;
        }
      });
    }

    // What is left belongs to no active monitor.
    for (const schedulerId of existing.keys()) {
      await step(undefined, async () => {
        await bounded(queue.removeJobScheduler(schedulerId));
        summary.removed += 1;
      });
    }

    return summary;
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let runAgain = false;
  let stopped = false;
  let reportNext = true;

  async function runAndReport() {
    try {
      const summary = await reconcileOnce();
      const changed = summary.created + summary.rescheduled + summary.repaired + summary.removed + summary.failed;
      // Quiet while nothing happens: one line at the start, then only changes and recoveries.
      if (changed > 0 || reportNext) log('info', 'reconcile.completed', { ...summary });
      reportNext = false;
    } catch (error) {
      reportNext = true;
      const code = (error as { code?: unknown }).code;
      log('warn', 'reconcile.failed', {
        reason: code === 'REDIS_NOT_CONNECTED' ? code : describeError(error),
        retryInMs: intervalMs,
      });
    }
  }

  /** Runs now; if a run is in progress, once more right after it. Runs never overlap. */
  function trigger() {
    if (stopped) return;
    if (running) {
      runAgain = true;
      return;
    }
    clearTimeout(timer);
    running = runAndReport().finally(() => {
      running = undefined;
      if (stopped) return;
      if (runAgain) {
        runAgain = false;
        trigger();
      } else {
        timer = setTimeout(trigger, intervalMs);
      }
    });
  }

  return {
    reconcileOnce,
    trigger,
    start: trigger,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
