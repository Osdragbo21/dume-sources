import express, { type Express } from 'express';
import { NotFoundError } from './errors/AppError.js';
import { createCorsPnaMiddleware } from './middleware/corsPna.js';
import { errorHandler } from './middleware/errorHandler.js';
import type {
  EpisodesResponse,
  ProviderRegistry,
  SearchResponse,
  SourcesResponse,
} from './providers/index.js';
import { createApiRouter } from './routes/api.js';
import { TtlCache } from './utils/cache.js';

export interface CreateAppOptions {
  version?: string;
  allowedOrigins: string[];
  registry: ProviderRegistry;
  listCache?: TtlCache<SearchResponse | EpisodesResponse>;
  sourcesCache?: TtlCache<SourcesResponse>;
  listTtlMs?: number;
  sourcesTtlMs?: number;
}

export function createApp(options: CreateAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');

  const listCache =
    options.listCache ??
    new TtlCache<SearchResponse | EpisodesResponse>({
      defaultTtlMs: options.listTtlMs ?? 900_000,
    });
  const sourcesCache =
    options.sourcesCache ??
    new TtlCache<SourcesResponse>({
      defaultTtlMs: options.sourcesTtlMs ?? 300_000,
    });

  app.use(createCorsPnaMiddleware(options.allowedOrigins));
  app.use(
    '/api',
    createApiRouter({
      version: options.version ?? '0.1.0',
      registry: options.registry,
      listCache,
      sourcesCache,
    }),
  );

  app.use((req, _res, next) => {
    next(new NotFoundError(`Route "${req.method} ${req.originalUrl}" not found`));
  });

  app.use(errorHandler);

  return app;
}
