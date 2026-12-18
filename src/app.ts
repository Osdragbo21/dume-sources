import express, { type Express } from 'express';
import { NotFoundError } from './errors/AppError.js';
import { createCorsPnaMiddleware } from './middleware/corsPna.js';
import { errorHandler } from './middleware/errorHandler.js';
import type {
  MangaChaptersResponse,
  MangaPagesResponse,
  MangaProviderRegistry,
  MangaSearchResponse,
} from './mangaProviders/index.js';
import type {
  DiagnosticsResponse,
  EpisodesResponse,
  ProviderRegistry,
  SearchResponse,
  SourcesResponse,
} from './providers/index.js';
import { createApiRouter } from './routes/api.js';
import { createMangaRouter } from './routes/manga.js';
import { TtlCache } from './utils/cache.js';
import type { FetchLike } from './utils/http.js';
import type { DnsLookupLike } from './utils/imageProxy.js';
import type { RateLimiterOptions } from './utils/rateLimiter.js';

export interface CreateAppOptions {
  version?: string;
  allowedOrigins: string[];
  registry: ProviderRegistry;
  mangaRegistry?: MangaProviderRegistry;
  listCache?: TtlCache<SearchResponse | EpisodesResponse>;
  sourcesCache?: TtlCache<SourcesResponse>;
  diagnosticsCache?: TtlCache<DiagnosticsResponse>;
  mangaListCache?: TtlCache<MangaSearchResponse | MangaChaptersResponse>;
  mangaPagesCache?: TtlCache<MangaPagesResponse>;
  listTtlMs?: number;
  sourcesTtlMs?: number;
  diagnosticsTtlMs?: number;
  diagnosticsTimeoutMs?: number;
  diagnosticsFetch?: FetchLike;
  mangaImageMaxBytes?: number;
  mangaImageTimeoutMs?: number;
  mangaImageFetch?: FetchLike;
  mangaImageDnsLookup?: DnsLookupLike;
  mangaMetadataRateLimit?: RateLimiterOptions;
  mangaImageRateLimit?: RateLimiterOptions;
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
  const diagnosticsCache =
    options.diagnosticsCache ??
    new TtlCache<DiagnosticsResponse>({
      defaultTtlMs: options.diagnosticsTtlMs ?? 60_000,
    });

  app.use(createCorsPnaMiddleware(options.allowedOrigins));
  if (options.mangaRegistry) {
    const mangaListCache =
      options.mangaListCache ??
      new TtlCache<MangaSearchResponse | MangaChaptersResponse>({
        defaultTtlMs: options.listTtlMs ?? 900_000,
      });
    const mangaPagesCache =
      options.mangaPagesCache ??
      new TtlCache<MangaPagesResponse>({
        defaultTtlMs: options.sourcesTtlMs ?? 300_000,
      });

    app.use(
      '/api/manga',
      createMangaRouter({
        registry: options.mangaRegistry,
        listCache: mangaListCache,
        pagesCache: mangaPagesCache,
        imageMaxBytes: options.mangaImageMaxBytes,
        imageTimeoutMs: options.mangaImageTimeoutMs,
        imageFetch: options.mangaImageFetch,
        imageDnsLookup: options.mangaImageDnsLookup,
        metadataRateLimit: options.mangaMetadataRateLimit,
        imageRateLimit: options.mangaImageRateLimit,
      }),
    );
  }
  app.use(
    '/api',
    createApiRouter({
      version: options.version ?? '0.1.0',
      registry: options.registry,
      mangaRegistry: options.mangaRegistry,
      listCache,
      sourcesCache,
      diagnosticsCache,
      diagnosticsTimeoutMs: options.diagnosticsTimeoutMs,
      diagnosticsFetch: options.diagnosticsFetch,
    }),
  );

  app.use((req, _res, next) => {
    next(new NotFoundError(`Route "${req.method} ${req.originalUrl}" not found`));
  });

  app.use(errorHandler);

  return app;
}
