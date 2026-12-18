import type { NextFunction, Request, Response } from 'express';

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  maxKeys?: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

/**
 * Lightweight fixed-window in-memory rate limiter keyed by client IP.
 */
export function createRateLimiter(options: RateLimiterOptions) {
  const { windowMs, maxRequests, maxKeys = 2000 } = options;
  const buckets = new Map<string, RateBucket>();

  return function rateLimiterMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || 'unknown';

    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      if (!bucket && buckets.size >= maxKeys) {
        for (const [k, b] of buckets.entries()) {
          if (now >= b.resetAt) {
            buckets.delete(k);
          }
        }
        if (buckets.size >= maxKeys) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) {
            buckets.delete(oldestKey);
          }
        }
      }

      bucket = { count: 1, resetAt: now + windowMs };
      buckets.set(key, bucket);
      next();
      return;
    }

    if (bucket.count >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests, please try again later',
        },
      });
      return;
    }

    bucket.count += 1;
    next();
  };
}
