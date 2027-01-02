import { Prisma, type PrismaClient } from '@pulsewatch/database';
import { UNAVAILABLE_ERROR_TYPES } from './availability.js';
import type { MetricsStore } from './metrics.store.js';

/**
 * The PostgreSQL implementation of `MetricsStore`. Everything is aggregated in the database: a
 * few rows come back however many checks the window holds.
 *
 * Every statement filters by monitor and time, which the index on ("monitorId", "checkedAt")
 * serves, and by owner.
 */

interface AggregateRow {
  total: number;
  successful: number;
  failed: number;
  sampleCount: number;
  average: number | null;
  min: number | null;
  max: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

interface SpacingRow {
  observed: number;
  gapCount: number;
  longestSeconds: number;
}

export function createPrismaMetricsStore(db: Pick<PrismaClient, '$queryRaw' | '$transaction'>): MetricsStore {
  return {
    async read(ownerId, { monitorId, from, to, assessment }) {
      const ownChecks = Prisma.sql`
        "monitorId" = ${monitorId}
        AND EXISTS (SELECT 1 FROM "Monitor" m WHERE m."id" = ${monitorId} AND m."userId" = ${ownerId})`;
      // Half-open: a check exactly at `since` counts, one exactly at `to` does not.
      const between = (since: Date) =>
        Prisma.sql`"checkedAt" >= ${since}::timestamptz AND "checkedAt" < ${to}::timestamptz`;

      // The casts matter: count() is a bigint and avg() a numeric, neither a JavaScript number.
      // percentile_cont interpolates linearly between the two nearest samples and ignores NULLs.
      const aggregate = db.$queryRaw<AggregateRow[]>`
        SELECT
          count(*)::int AS "total",
          count(*) FILTER (WHERE "success")::int AS "successful",
          count(*) FILTER (WHERE NOT "success" AND "errorType" IN (${Prisma.join(UNAVAILABLE_ERROR_TYPES)}))::int AS "failed",
          count("latencyMs") FILTER (WHERE "success")::int AS "sampleCount",
          avg("latencyMs") FILTER (WHERE "success")::float8 AS "average",
          min("latencyMs") FILTER (WHERE "success") AS "min",
          max("latencyMs") FILTER (WHERE "success") AS "max",
          percentile_cont(0.5) WITHIN GROUP (ORDER BY "latencyMs") FILTER (WHERE "success") AS "p50",
          percentile_cont(0.95) WITHIN GROUP (ORDER BY "latencyMs") FILTER (WHERE "success") AS "p95",
          percentile_cont(0.99) WITHIN GROUP (ORDER BY "latencyMs") FILTER (WHERE "success") AS "p99"
        FROM "Check"
        WHERE ${ownChecks} AND ${between(from)}`;

      const latest = db.$queryRaw<{ checkedAt: Date }[]>`
        SELECT "checkedAt"
        FROM "Check"
        WHERE ${ownChecks} AND "checkedAt" < ${to}::timestamptz
        ORDER BY "checkedAt" DESC
        LIMIT 1`;

      // Each check, plus the end of the window, measured from the point before it (the first one
      // from the start of the assessed part).
      const spacing =
        assessment &&
        db.$queryRaw<SpacingRow[]>`
          SELECT
            (count(*) - 1)::int AS "observed",
            count(*) FILTER (WHERE "seconds" > ${assessment.gapThresholdSeconds})::int AS "gapCount",
            max("seconds")::float8 AS "longestSeconds"
          FROM (
            SELECT EXTRACT(EPOCH FROM "at" - COALESCE(lag("at") OVER (ORDER BY "at"), ${assessment.from}::timestamptz)) AS "seconds"
            FROM (
              SELECT "checkedAt" AS "at" FROM "Check" WHERE ${ownChecks} AND ${between(assessment.from)}
              UNION ALL
              SELECT ${to}::timestamptz
            ) AS "points"
          ) AS "spacing"`;

      // One snapshot, so that a check saved meanwhile cannot appear in one figure and not another.
      const [aggregateRows, latestRows, spacingRows] = await db.$transaction(
        [aggregate, latest, ...(spacing ? [spacing] : [])],
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );

      const { total, successful, failed, ...latency } = (aggregateRows as AggregateRow[])[0]!;
      return {
        aggregates: { total, successful, failed, latency },
        latestCheckAt: (latestRows as { checkedAt: Date }[])[0]?.checkedAt ?? null,
        spacing: (spacingRows as SpacingRow[] | undefined)?.[0] ?? null,
      };
    },
  };
}
