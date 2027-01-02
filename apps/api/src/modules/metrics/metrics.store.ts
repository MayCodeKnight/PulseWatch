/**
 * The contract between the metrics service and the check history. The real implementation is in
 * `metrics.repository.ts`; tests can use an in-memory one.
 *
 * Like `MonitorStore`, every read takes the owner's id and is filtered by it.
 */

export interface MetricsQuery {
  monitorId: string;
  /** The reporting window: `from <= checkedAt < to`. */
  from: Date;
  to: Date;
  /**
   * The part of the window, ending at `to`, in which the monitor's current schedule was in force,
   * and the spacing between checks that counts as a gap there. null: do not look for gaps.
   */
  assessment: { from: Date; gapThresholdSeconds: number } | null;
}

export interface CheckAggregates {
  total: number;
  successful: number;
  /** Failed checks that count as downtime. `total - successful - failed` are excluded. */
  failed: number;
  /** Over successful checks with a latency. All values are null when `sampleCount` is 0. */
  latency: {
    sampleCount: number;
    average: number | null;
    min: number | null;
    max: number | null;
    p50: number | null;
    p95: number | null;
    p99: number | null;
  };
}

export interface CheckSpacing {
  /** Checks inside the assessed part of the window. */
  observed: number;
  /** Stretches longer than the threshold without a check, including before the first and after the last. */
  gapCount: number;
  longestSeconds: number;
}

export interface MetricsData {
  aggregates: CheckAggregates;
  /** The newest check before `to`, however old: it may lie before `from`. */
  latestCheckAt: Date | null;
  /** null exactly when the query had no `assessment`. */
  spacing: CheckSpacing | null;
}

export interface MetricsStore {
  /** All figures come from one consistent snapshot. */
  read(ownerId: string, query: MetricsQuery): Promise<MetricsData>;
}
