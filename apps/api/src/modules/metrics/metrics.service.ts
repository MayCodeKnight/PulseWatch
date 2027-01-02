import type { Monitor } from '../monitors/monitor.store.js';
import { DEFAULT_PERIOD, PERIODS, type Period } from './metrics.schemas.js';
import type { CheckAggregates, MetricsStore } from './metrics.store.js';

/**
 * Turns check history into availability, latency, freshness and coverage figures.
 *
 * Availability is ESTIMATED FROM CHECKS: the share of eligible checks that succeeded, not the
 * share of time the endpoint was up. A missing check is never counted as a failure.
 */

/** Checks further apart than this many intervals are reported as a gap. */
const GAP_FACTOR = 1.5;

export type FreshnessStatus = 'FRESH' | 'STALE' | 'PENDING' | 'PAUSED';
export type CoverageUnavailableReason = 'MONITOR_PAUSED' | 'RECENTLY_CHANGED';

export interface MonitorMetrics {
  monitorId: string;
  period: Period;
  window: { from: Date; to: Date };
  checks: { total: number; successful: number; failed: number; excluded: number };
  availability: { eligibleChecks: number; uptimePercentage: number | null; downtimePercentage: number | null };
  latencyMs: CheckAggregates['latency'];
  freshness: {
    status: FreshnessStatus;
    latestCheckAt: Date | null;
    secondsSinceLastCheck: number | null;
    staleAfterSeconds: number;
  };
  coverage: {
    /** null when the figures below are available. */
    unavailableReason: CoverageUnavailableReason | null;
    assessedFrom: Date | null;
    /** True when the assessed part is shorter than the reporting window. */
    partial: boolean | null;
    intervalSeconds: number;
    expectedChecks: number | null;
    observedChecks: number | null;
    coveragePercentage: number | null;
    gapThresholdSeconds: number;
    gapCount: number | null;
    longestGapSeconds: number | null;
  };
}

const round = (value: number, decimals: number) => Math.round(value * 10 ** decimals) / 10 ** decimals;
const roundLatency = (value: number | null) => (value === null ? null : round(value, 2));

export type MetricsService = ReturnType<typeof createMetricsService>;

export function createMetricsService({
  monitors,
  metrics,
  now = () => new Date(),
}: {
  /** `get` answers 404 for a monitor that does not exist or is not the caller's. */
  monitors: { get(ownerId: string, id: string): Promise<Monitor> };
  metrics: MetricsStore;
  now?: () => Date;
}) {
  return {
    async forMonitor(ownerId: string, monitorId: string, period: Period = DEFAULT_PERIOD): Promise<MonitorMetrics> {
      // First, so that nothing is ever read for a monitor the caller does not own.
      const monitor = await monitors.get(ownerId, monitorId);

      const to = now();
      const from = new Date(to.getTime() - PERIODS[period]);
      const interval = monitor.intervalSeconds;
      const gapThresholdSeconds = Math.ceil(interval * GAP_FACTOR);

      // The history of intervals and pauses is not stored. The current schedule is only known to
      // have been in force since the monitor was last changed (`updatedAt` moves on every change,
      // also a rename, so this can only make the assessed part shorter than it might be).
      const assessedFrom = new Date(Math.max(from.getTime(), monitor.updatedAt.getTime()));
      const assessedSeconds = (to.getTime() - assessedFrom.getTime()) / 1000;
      const unavailableReason: CoverageUnavailableReason | null = !monitor.isActive
        ? 'MONITOR_PAUSED'
        : assessedSeconds < interval
          ? 'RECENTLY_CHANGED'
          : null;

      const { aggregates, latestCheckAt, spacing } = await metrics.read(ownerId, {
        monitorId: monitor.id,
        from,
        to,
        assessment: unavailableReason ? null : { from: assessedFrom, gapThresholdSeconds },
      });

      const { total, successful, failed, latency } = aggregates;
      const eligible = successful + failed;
      const uptime = eligible === 0 ? null : round((successful / eligible) * 100, 4);

      // The worker's clock may be slightly ahead of this one.
      const secondsSinceLastCheck =
        latestCheckAt && Math.max(0, Math.floor((to.getTime() - latestCheckAt.getTime()) / 1000));
      const status: FreshnessStatus = !monitor.isActive
        ? 'PAUSED'
        : secondsSinceLastCheck !== null && secondsSinceLastCheck <= gapThresholdSeconds
          ? 'FRESH'
          : (to.getTime() - monitor.updatedAt.getTime()) / 1000 <= gapThresholdSeconds
            ? 'PENDING'
            : 'STALE';

      const expectedChecks = spacing && Math.floor(assessedSeconds / interval);

      return {
        monitorId: monitor.id,
        period,
        window: { from, to },
        checks: { total, successful, failed, excluded: total - eligible },
        availability: {
          eligibleChecks: eligible,
          uptimePercentage: uptime,
          downtimePercentage: uptime === null ? null : round(100 - uptime, 4),
        },
        latencyMs: {
          sampleCount: latency.sampleCount,
          average: roundLatency(latency.average),
          min: latency.min,
          max: latency.max,
          p50: roundLatency(latency.p50),
          p95: roundLatency(latency.p95),
          p99: roundLatency(latency.p99),
        },
        freshness: { status, latestCheckAt, secondsSinceLastCheck, staleAfterSeconds: gapThresholdSeconds },
        coverage: {
          unavailableReason,
          assessedFrom: spacing ? assessedFrom : null,
          partial: spacing ? assessedFrom.getTime() > from.getTime() : null,
          intervalSeconds: interval,
          expectedChecks,
          observedChecks: spacing && spacing.observed,
          // Can exceed the expected number: a new schedule runs at once, and checks can be run by hand.
          coveragePercentage: spacing && round(Math.min(100, (spacing.observed / expectedChecks!) * 100), 2),
          gapThresholdSeconds,
          gapCount: spacing && spacing.gapCount,
          longestGapSeconds: spacing && Math.round(spacing.longestSeconds),
        },
      };
    },
  };
}
