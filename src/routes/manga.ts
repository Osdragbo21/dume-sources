import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { BadRequestError } from '../errors/AppError.js';
import {
  mangaChaptersResponseSchema,
  mangaLanguageSchema,
  mangaPagesResponseSchema,
  mangaSearchResponseSchema,
  type MangaChaptersResponse,
  type MangaPagesResponse,
  type MangaProviderRegistry,
  type MangaSearchResponse,
} from '../mangaProviders/index.js';
import type { TtlCache } from '../utils/cache.js';
import type { FetchLike } from '../utils/http.js';
import { proxyMangaImage, type DnsLookupLike } from '../utils/imageProxy.js';
import { createRateLimiter, type RateLimiterOptions } from '../utils/rateLimiter.js';

export interface MangaRouterOptions {
  registry: MangaProviderRegistry;
  listCache: TtlCache<MangaSearchResponse | MangaChaptersResponse>;
  pagesCache: TtlCache<MangaPagesResponse>;
  imageMaxBytes?: number;
  imageTimeoutMs?: number;
  imageFetch?: FetchLike;
  imageDnsLookup?: DnsLookupLike;
  metadataRateLimit?: RateLimiterOptions;
  imageRateLimit?: RateLimiterOptions;
}

const providerQuerySchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9_-]+$/i, 'Invalid manga provider identifier')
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

const chaptersQuerySchema = z.object({
  slug: z
    .string({ required_error: 'Query parameter "slug" is required' })
    .trim()
    .min(1, 'Query parameter "slug" cannot be empty')
    .max(220, 'Query parameter "slug" is too long'),
  provider: providerQuerySchema,
  lang: z.string().trim().max(60).optional(),
});

const pagesQuerySchema = z.object({
  chapterId: z
    .string({ required_error: 'Query parameter "chapterId" is required' })
    .trim()
    .min(1, 'Query parameter "chapterId" cannot be empty')
    .max(240, 'Query parameter "chapterId" is too long'),
  provider: providerQuerySchema,
});

const imageQuerySchema = z.object({
  url: z
    .string({ required_error: 'Query parameter "url" is required' })
    .trim()
    .min(1, 'Query parameter "url" cannot be empty')
    .max(2048, 'Query parameter "url" is too long'),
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

function parseOrBadRequest<T>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  data: unknown,
): T {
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

export function createMangaRouter(options: MangaRouterOptions): Router {
  const router = Router();
  const {
    registry,
    listCache,
    pagesCache,
    imageMaxBytes = 10_485_760,
    imageTimeoutMs = 10_000,
    imageFetch,
    imageDnsLookup,
  } = options;

  // Separate rate limits so reading 30–50 page chapters does not exhaust search/metadata quotas.
  const metadataLimiter = createRateLimiter(
    options.metadataRateLimit ?? { windowMs: 60_000, maxRequests: 60 },
  );
  const imageLimiter = createRateLimiter(
    options.imageRateLimit ?? { windowMs: 60_000, maxRequests: 300 },
  );

  router.get(
    '/search',
    metadataLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      const { signal, cleanup } = attachClientAbort(res);
      try {
        const { q, provider: providerId } = parseOrBadRequest(searchQuerySchema, req.query);
        const provider = registry.get(providerId);
        const cacheKey = `manga:search:${provider.id}:${q.toLowerCase()}`;

        const payload = (await listCache.getOrSet(cacheKey, async () => {
          const results = await provider.search(q, signal);
          return mangaSearchResponseSchema.parse({
            query: q,
            provider: provider.id,
            results,
          });
        })) as MangaSearchResponse;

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

  router.get(
    '/chapters',
    metadataLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      const { signal, cleanup } = attachClientAbort(res);
      try {
        const { slug, provider: providerId, lang } = parseOrBadRequest(
          chaptersQuerySchema,
          req.query,
        );
        const provider = registry.get(providerId);

        let languages: string[] | undefined;
        if (lang) {
          const rawLangs = lang
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
          if (rawLangs.length > 0) {
            languages = parseOrBadRequest(z.array(mangaLanguageSchema).max(5), rawLangs);
          }
        }

        const langKey = languages ? languages.join(',') : 'default';
        const cacheKey = `manga:chapters:${provider.id}:${slug}:${langKey}`;

        const payload = (await listCache.getOrSet(cacheKey, async () => {
          const chapters = await provider.getChapters(slug, { languages }, signal);
          return mangaChaptersResponseSchema.parse({
            slug,
            provider: provider.id,
            chapters,
          });
        })) as MangaChaptersResponse;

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

  router.get(
    '/pages',
    metadataLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      const { signal, cleanup } = attachClientAbort(res);
      try {
        const { chapterId, provider: providerId } = parseOrBadRequest(
          pagesQuerySchema,
          req.query,
        );
        const provider = registry.get(providerId);
        const cacheKey = `manga:pages:${provider.id}:${chapterId}`;

        const payload = await pagesCache.getOrSet(cacheKey, async () => {
          const pages = await provider.getPages(chapterId, signal);
          return mangaPagesResponseSchema.parse({
            chapterId,
            provider: provider.id,
            pages,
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

  router.get(
    '/image',
    imageLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      const { signal, cleanup } = attachClientAbort(res);
      try {
        const { url, provider: providerId } = parseOrBadRequest(imageQuerySchema, req.query);
        const provider = registry.get(providerId);

        const result = await proxyMangaImage({
          rawUrl: url,
          provider,
          maxBytes: imageMaxBytes,
          timeoutMs: imageTimeoutMs,
          signal,
          fetchImpl: imageFetch,
          dnsLookup: imageDnsLookup,
        });

        if (!signal.aborted && !res.writableEnded) {
          res.setHeader('Content-Type', result.contentType);
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.send(result.buffer);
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
