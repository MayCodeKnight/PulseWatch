import type { RequestHandler } from 'express';

/** Responses carrying tokens or personal data: tell browsers and proxies not to store them. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};
