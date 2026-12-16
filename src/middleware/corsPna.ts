import type { NextFunction, Request, Response } from 'express';

/**
 * Configures strict origin allowlisting alongside Private Network Access (PNA) headers
 * so HTTPS PWAs (e.g. https://dume-78ea9.web.app) can reach local http://localhost:4000.
 * Requests without an Origin header (curl, smoke scripts) are allowed.
 */
export function createCorsPnaMiddleware(allowedOrigins: string[]) {
  const allowedSet = new Set(
    allowedOrigins.map((origin) => origin.trim().replace(/\/+$/, '')),
  );

  return function corsPnaMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const rawOrigin = req.headers.origin;
    const normalizedOrigin =
      typeof rawOrigin === 'string' ? rawOrigin.trim().replace(/\/+$/, '') : undefined;

    res.setHeader('Vary', 'Origin, Access-Control-Request-Private-Network');

    if (!normalizedOrigin) {
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
        res.status(204).end();
        return;
      }
      next();
      return;
    }

    if (!allowedSet.has(normalizedOrigin)) {
      if (req.method === 'OPTIONS') {
        res.status(403).json({
          ok: false,
          error: {
            code: 'CORS_ORIGIN_FORBIDDEN',
            message: `Origin "${normalizedOrigin}" is not allowed`,
          },
        });
        return;
      }
      next();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', normalizedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (
      req.method === 'OPTIONS' ||
      req.headers['access-control-request-private-network'] === 'true'
    ) {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  };
}
