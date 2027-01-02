import { z } from 'zod';

const HOUR_MS = 3_600_000;

/** The selectable reporting windows, as rolling durations ending now. */
export const PERIODS = {
  '24h': 24 * HOUR_MS,
  '7d': 7 * 24 * HOUR_MS,
  '30d': 30 * 24 * HOUR_MS,
} as const;

export type Period = keyof typeof PERIODS;

export const DEFAULT_PERIOD: Period = '24h';

export const metricsQuerySchema = z.object({
  period: z.enum(Object.keys(PERIODS) as [Period, ...Period[]], 'must be one of 24h, 7d, 30d').optional(),
});
