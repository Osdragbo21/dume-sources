import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { BadRequestError } from '../errors/AppError.js';
import {
  episodesResponseSchema,
  healthResponseSchema,
  searchResponseSchema,
  sourcesResponseSchema,
  type DiagnosticsResponse,
  type EpisodesResponse,
  type ProviderRegistry,
  type SearchResponse,
  type SourcesResponse,
} from '../providers/index.js';
import type { MangaProviderRegistry } from '../mangaProviders/index.js';
import type { TtlCache } from '../utils/cache.js';
import { runDiagnostics } from '../utils/diagnostics.js';
import type { FetchLike } from '../utils/http.js';

export interface ApiRouterOptions {
  version: string;
  registry: ProviderRegistry;
  mangaRegistry?: MangaProviderRegistry;
  listCache: TtlCache<SearchResponse | EpisodesResponse>;
  sourcesCache: TtlCache<SourcesResponse>;
  diagnosticsCache?: TtlCache<DiagnosticsResponse>;
  diagnosticsTimeoutMs?: number;
  diagnosticsFetch?: FetchLike;
}

const providerQuerySchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9_-]+$/i, 'Invalid provider identifier')
  .transform((val) => val.toLowerCase())
  .optional();

const searchQuerySchema = z.object({
  q: z
    .string({ required_error: 'Query parameter "q" is required' })
    .trim()
    .min(1, 'Query parameter "q" cannot be empty')
    .max(120, 'Query parameter "q" is too long'),
  provider: providerQuerySchema,
});

const slugParamSchema = z
  .string()
  .trim()
  .min(1, 'Anime slug is required')
  .max(160, 'Anime slug is too long')
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/i,
    'Anime slug must contain only alphanumeric segments separated by hyphens',
  )
  .transform((val) => val.toLowerCase());

const episodeParamSchema = z
  .string()
  .trim()
  .regex(/^\d+(?:\.\d+)?$/, 'Episode must be a non-negative integer or decimal number')
  .transform((val) => Number(val))
  .refine((val) => Number.isFinite(val) && val >= 0, 'Episode must be a finite non-negative number');

const episodesParamsSchema = z.object({
  slug: slugParamSchema,
});

const sourcesParamsSchema = z.object({
  slug: slugParamSchema,
  episode: episodeParamSchema,
});

const providerOnlyQuerySchema = z.object({
  provider: providerQuerySchema,
});

function attachClientAbort(res: Response): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort(new Error('Client disconnected'));
    }
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => {
      res.off('close', onClose);
    },
  };
}

function parseOrBadRequest<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new BadRequestError(
      result.error.issues[0]?.message ?? 'Invalid request parameters',
      result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }
  return result.data;
}

export function createApiRouter(options: ApiRouterOptions): Router {
  const router = Router();
  const {
    version,
    registry,
    mangaRegistry,
    listCache,
    sourcesCache,
    diagnosticsCache,
    diagnosticsTimeoutMs = 3500,
    diagnosticsFetch,
  } = options;

  router.get('/health', (_req: Request, res: Response) => {
    const payload = healthResponseSchema.parse({
      ok: true,
      name: 'dume-sources',
      version,
      providers: registry.list(),
      ...(mangaRegistry ? { mangaProviders: mangaRegistry.list() } : {}),
    });
    res.json(payload);
  });

  router.get('/diagnostics', async (_req: Request, res: Response, next: NextFunction) => {
    const { signal, cleanup } = attachClientAbort(res);
    try {
      const probeAll = () =>
        runDiagnostics(registry, {
          timeoutMs: diagnosticsTimeoutMs,
          signal,
          fetchImpl: diagnosticsFetch,
        });

      const payload = diagnosticsCache
        ? await diagnosticsCache.getOrSet('diagnostics:all', probeAll)
        : await probeAll();

      if (!signal.aborted && !res.writableEnded) {
        res.json(payload);
      }
    } catch (error) {
      if (!signal.aborted) {
        next(error);
      }
    } finally {
      cleanup();
    }
  });

  router.get('/search', async (req: Request, res: Response, next: NextFunction) => {
    const { signal, cleanup } = attachClientAbort(res);
    try {
      const { q, provider: providerId } = parseOrBadRequest(searchQuerySchema, req.query);
      const provider = registry.get(providerId);
      const cacheKey = `search:${provider.id}:${q.toLowerCase()}`;

      const payload = (await listCache.getOrSet(cacheKey, async () => {
        const results = await provider.search(q, signal);
        return searchResponseSchema.parse({
          query: q,
          provider: provider.id,
          results,
        });
      })) as SearchResponse;

      if (!signal.aborted && !res.writableEnded) {
        res.json(payload);
      }
    } catch (error) {
      if (!signal.aborted) {
        next(error);
      }
    } finally {
      cleanup();
    }
  });

  router.get('/episodes/:slug', async (req: Request, res: Response, next: NextFunction) => {
    const { signal, cleanup } = attachClientAbort(res);
    try {
      const { slug } = parseOrBadRequest(episodesParamsSchema, req.params);
      const { provider: providerId } = parseOrBadRequest(providerOnlyQuerySchema, req.query);
      const provider = registry.get(providerId);
      const cacheKey = `episodes:${provider.id}:${slug}`;

      const payload = (await listCache.getOrSet(cacheKey, async () => {
        const episodes = await provider.getEpisodes(slug, signal);
        return episodesResponseSchema.parse({
          slug,
          provider: provider.id,
          episodes,
        });
      })) as EpisodesResponse;

      if (!signal.aborted && !res.writableEnded) {
        res.json(payload);
      }
    } catch (error) {
      if (!signal.aborted) {
        next(error);
      }
    } finally {
      cleanup();
    }
  });

  router.get(
    '/sources/:slug/:episode',
    async (req: Request, res: Response, next: NextFunction) => {
      const { signal, cleanup } = attachClientAbort(res);
      try {
        const { slug, episode } = parseOrBadRequest(sourcesParamsSchema, req.params);
        const { provider: providerId } = parseOrBadRequest(providerOnlyQuerySchema, req.query);
        const provider = registry.get(providerId);
        const cacheKey = `sources:${provider.id}:${slug}:${episode}`;

        const payload = await sourcesCache.getOrSet(cacheKey, async () => {
          const sources = await provider.getSources(slug, episode, signal);
          return sourcesResponseSchema.parse({
            slug,
            episode,
            provider: provider.id,
            sources,
          });
        });

        if (!signal.aborted && !res.writableEnded) {
          res.json(payload);
        }
      } catch (error) {
        if (!signal.aborted) {
          next(error);
        }
      } finally {
        cleanup();
      }
    },
  );

  return router;
}
