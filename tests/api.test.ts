import { createServer } from 'node:http';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { NotFoundError, UpstreamError, UpstreamTimeoutError } from '../src/errors/AppError.js';
import {
  ProviderRegistry,
  createDefaultRegistry,
  type SourceProvider,
} from '../src/providers/index.js';
import type { EpisodesResponse, SearchResponse, SourcesResponse } from '../src/providers/types.js';
import { TtlCache } from '../src/utils/cache.js';
import { DEFAULT_SCRAPER_HEADERS } from '../src/utils/http.js';

function createMockProvider(overrides: Partial<SourceProvider> = {}): SourceProvider {
  return {
    id: 'animeflv',
    name: 'AnimeFLV',
    search: vi.fn(async () => [
      {
        slug: 'naruto',
        title: 'Naruto',
        type: 'Anime',
        coverUrl: 'https://www3.animeflv.net/uploads/animes/covers/1.jpg',
        provider: 'animeflv',
      },
    ]),
    getEpisodes: vi.fn(async () => [
      { number: 0, url: 'https://www3.animeflv.net/ver/naruto-0' },
      { number: 1, url: 'https://www3.animeflv.net/ver/naruto-1' },
      { number: 12.5, url: 'https://www3.animeflv.net/ver/naruto-12.5' },
    ]),
    getSources: vi.fn(async () => [
      {
        server: 'SW',
        kind: 'embed',
        url: 'https://streamwish.to/e/abc123',
        language: 'SUB',
        priority: 1,
      },
    ]),
    ...overrides,
  };
}

const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'https://dume-78ea9.web.app',
  'https://dume-78ea9.firebaseapp.com',
];

describe('dume-sources REST API', () => {
  it('returns health payload with providers list', async () => {
    const provider = createMockProvider();
    const app = createApp({
      version: '0.1.0',
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([provider]),
    });

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      name: 'dume-sources',
      version: '0.1.0',
      providers: [{ id: 'animeflv', name: 'AnimeFLV', status: 'ok' }],
    });
  });

  it('exposes provider capability metadata and MAINTENANCE_PROVIDERS status in /api/health without outbound requests', async () => {
    const env = loadEnv({ MAINTENANCE_PROVIDERS: 'animeflv, monoschinos ' });
    expect(env.MAINTENANCE_PROVIDERS).toEqual(['animeflv', 'monoschinos']);

    const registry = createDefaultRegistry({
      maintenanceProviders: env.MAINTENANCE_PROVIDERS,
    });
    const app = createApp({
      version: '0.1.0',
      allowedOrigins: ALLOWED_ORIGINS,
      registry,
    });

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      name: 'dume-sources',
      version: '0.1.0',
      providers: [
        {
          id: 'animeflv',
          name: 'AnimeFLV',
          languages: ['SUB'],
          supportsDonghua: false,
          status: 'maintenance',
        },
        {
          id: 'tioanime',
          name: 'TioAnime',
          languages: ['SUB'],
          supportsDonghua: false,
          status: 'ok',
        },
        {
          id: 'latanime',
          name: 'LatAnime',
          languages: ['SUB', 'DUB'],
          supportsDonghua: false,
          status: 'ok',
        },
        {
          id: 'jkanime',
          name: 'JkAnime',
          languages: ['SUB', 'DUB'],
          supportsDonghua: true,
          status: 'ok',
        },
        {
          id: 'monoschinos',
          name: 'MonosChinos',
          languages: ['SUB'],
          supportsDonghua: false,
          status: 'maintenance',
        },
      ],
    });
  });

  it('serves search, episodes, and sources (including episode 0 and 12.5) and caches responses', async () => {
    const provider = createMockProvider();
    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([provider]),
    });

    const search1 = await request(app).get('/api/search?q=naruto');
    const search2 = await request(app).get('/api/search?q=naruto');
    expect(search1.status).toBe(200);
    expect(search1.body.query).toBe('naruto');
    expect(search1.body.provider).toBe('animeflv');
    expect(search1.body.results).toHaveLength(1);
    expect(search2.status).toBe(200);
    expect(provider.search).toHaveBeenCalledTimes(1);

    const ep1 = await request(app).get('/api/episodes/naruto');
    expect(ep1.status).toBe(200);
    expect(ep1.body.episodes).toHaveLength(3);

    const src0 = await request(app).get('/api/sources/naruto/0');
    expect(src0.status).toBe(200);
    expect(src0.body.episode).toBe(0);

    const srcDecimal = await request(app).get('/api/sources/naruto/12.5');
    expect(srcDecimal.status).toBe(200);
    expect(srcDecimal.body.episode).toBe(12.5);
  });

  it('validates parameters with Zod and rejects invalid inputs with 400', async () => {
    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([createMockProvider()]),
    });

    const missingQ = await request(app).get('/api/search');
    expect(missingQ.status).toBe(400);
    expect(missingQ.body.ok).toBe(false);

    const badProvider = await request(app).get('/api/search?q=naruto&provider=unknown');
    expect(badProvider.status).toBe(400);

    const badEpisode = await request(app).get('/api/sources/naruto/abc');
    expect(badEpisode.status).toBe(400);

    const badSlug = await request(app).get('/api/episodes/naruto_bad!');
    expect(badSlug.status).toBe(400);
  });

  it('maps 404, 502, and 504 errors cleanly and never caches upstream errors', async () => {
    let shouldFail = true;
    const provider = createMockProvider({
      search: vi.fn(async () => {
        if (shouldFail) {
          throw new UpstreamError('Origin down', 'UPSTREAM_ORIGIN_ERROR');
        }
        return [];
      }),
      getEpisodes: vi.fn(async () => {
        throw new NotFoundError('Anime not found');
      }),
      getSources: vi.fn(async () => {
        throw new UpstreamTimeoutError('Timed out');
      }),
    });

    const listCache = new TtlCache<SearchResponse | EpisodesResponse>({ defaultTtlMs: 60_000 });
    const sourcesCache = new TtlCache<SourcesResponse>({ defaultTtlMs: 60_000 });

    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([provider]),
      listCache,
      sourcesCache,
    });

    const res502 = await request(app).get('/api/search?q=naruto');
    expect(res502.status).toBe(502);
    expect(res502.body.error.code).toBe('UPSTREAM_ORIGIN_ERROR');
    expect(listCache.size).toBe(0);

    shouldFail = false;
    const res200 = await request(app).get('/api/search?q=naruto');
    expect(res200.status).toBe(200);
    expect(listCache.size).toBe(1);

    const res404 = await request(app).get('/api/episodes/missing-anime');
    expect(res404.status).toBe(404);

    const res504 = await request(app).get('/api/sources/naruto/1');
    expect(res504.status).toBe(504);
    expect(res504.body.error.code).toBe('UPSTREAM_TIMEOUT');
    expect(sourcesCache.size).toBe(0);
  });

  it('handles CORS + Private Network Access preflight OPTIONS and allows requests without Origin', async () => {
    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([createMockProvider()]),
    });

    const preflightAllowed = await request(app)
      .options('/api/search')
      .set('Origin', 'https://dume-78ea9.web.app')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Private-Network', 'true');

    expect(preflightAllowed.status).toBe(204);
    expect(preflightAllowed.headers['access-control-allow-origin']).toBe(
      'https://dume-78ea9.web.app',
    );
    expect(preflightAllowed.headers['access-control-allow-private-network']).toBe('true');

    const getAllowed = await request(app)
      .get('/api/health')
      .set('Origin', 'http://localhost:5173');
    expect(getAllowed.status).toBe(200);
    expect(getAllowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');

    const noOrigin = await request(app).get('/api/health');
    expect(noOrigin.status).toBe(200);
    expect(noOrigin.headers['access-control-allow-origin']).toBeUndefined();

    const preflightDenied = await request(app)
      .options('/api/search')
      .set('Origin', 'https://evil.example.com');
    expect(preflightDenied.status).toBe(403);
    expect(preflightDenied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('propagates premature client disconnect to provider AbortSignal', async () => {
    let observedSignal: AbortSignal | undefined;
    let resolvePending: (() => void) | undefined;

    const provider = createMockProvider({
      search: vi.fn(
        (_query, signal) =>
          new Promise((resolve) => {
            observedSignal = signal;
            resolvePending = () => resolve([]);
            signal?.addEventListener('abort', () => resolve([]));
          }),
      ),
    });

    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([provider]),
    });

    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const clientController = new AbortController();
      const fetchPromise = fetch(`http://127.0.0.1:${port}/api/search?q=naruto`, {
        signal: clientController.signal,
      }).catch(() => undefined);

      await vi.waitFor(() => {
        expect(observedSignal).toBeDefined();
      });

      clientController.abort();
      await fetchPromise;

      await vi.waitFor(() => {
        expect(observedSignal?.aborted).toBe(true);
      });
    } finally {
      resolvePending?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('probes providers in /api/diagnostics (200, HEAD 403 fallback, 403->blocked, maintenance, timeout) and cancels bodies', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    const seenUserAgents: string[] = [];

    const makeBody = (text = '') =>
      ({
        cancel: cancelSpy,
        getReader: () => {
          let read = false;
          return {
            read: async () => {
              if (read || !text) {
                return { value: undefined, done: true };
              }
              read = true;
              return { value: new TextEncoder().encode(text), done: false };
            },
            cancel: cancelSpy,
          };
        },
      }) as unknown as ReadableStream<Uint8Array>;

    const diagnosticsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const ua = new Headers(init?.headers).get('user-agent') ?? '';
      seenUserAgents.push(ua);

      if (url === 'https://ok.example.test') {
        return { status: 200, headers: new Headers(), body: makeBody() } as unknown as Response;
      }
      if (url === 'https://head403.example.test') {
        return {
          status: method === 'HEAD' ? 403 : 200,
          headers: new Headers(),
          body: makeBody(),
        } as unknown as Response;
      }
      if (url === 'https://blocked.example.test') {
        return {
          status: 403,
          headers: new Headers({ 'cf-mitigated': 'challenge' }),
          body: makeBody(),
        } as unknown as Response;
      }
      if (url === 'https://timeout.example.test') {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
          });
        });
      }
      return { status: 500, headers: new Headers(), body: makeBody() } as unknown as Response;
    });

    const registry = new ProviderRegistry(
      [
        createMockProvider({ id: 'p_ok', name: 'Ok', probeUrl: 'https://ok.example.test' }),
        createMockProvider({
          id: 'p_head403',
          name: 'Head403Fallback',
          probeUrl: 'https://head403.example.test',
        }),
        createMockProvider({
          id: 'p_blocked',
          name: 'Blocked',
          probeUrl: 'https://blocked.example.test',
        }),
        createMockProvider({
          id: 'p_maint',
          name: 'Maint',
          probeUrl: 'https://maint.example.test',
        }),
        createMockProvider({
          id: 'p_timeout',
          name: 'Timeout',
          probeUrl: 'https://timeout.example.test',
        }),
        createMockProvider({
          id: 'p_err',
          name: 'Error',
          probeUrl: 'https://error.example.test',
        }),
      ],
      'p_ok',
      ['p_maint'],
    );

    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry,
      diagnosticsTimeoutMs: 40,
      diagnosticsFetch,
    });

    const res = await request(app).get('/api/diagnostics');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(typeof res.body.checkedAt).toBe('string');
    expect(res.body.providers).toEqual([
      { id: 'p_ok', name: 'Ok', status: 'ok', httpStatus: 200, latencyMs: expect.any(Number) },
      {
        id: 'p_head403',
        name: 'Head403Fallback',
        status: 'ok',
        httpStatus: 200,
        latencyMs: expect.any(Number),
      },
      {
        id: 'p_blocked',
        name: 'Blocked',
        status: 'blocked',
        httpStatus: 403,
        latencyMs: expect.any(Number),
      },
      {
        id: 'p_maint',
        name: 'Maint',
        status: 'maintenance',
        httpStatus: null,
        latencyMs: 0,
      },
      {
        id: 'p_timeout',
        name: 'Timeout',
        status: 'timeout',
        httpStatus: null,
        latencyMs: expect.any(Number),
      },
      {
        id: 'p_err',
        name: 'Error',
        status: 'error',
        httpStatus: 500,
        latencyMs: expect.any(Number),
      },
    ]);

    expect(
      diagnosticsFetch.mock.calls.some(([u]) => String(u).includes('maint.example.test')),
    ).toBe(false);
    expect(seenUserAgents.every((ua) => ua === DEFAULT_SCRAPER_HEADERS['User-Agent'])).toBe(true);
    expect(cancelSpy).toHaveBeenCalled();
  });

  it('caches /api/diagnostics results in memory for 60s', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    try {
      const diagnosticsFetch = vi.fn(async () => new Response(null, { status: 200 }));
      const registry = new ProviderRegistry([
        createMockProvider({ id: 'p1', name: 'Provider 1', probeUrl: 'https://p1.example.test' }),
      ]);

      const app = createApp({
        allowedOrigins: ALLOWED_ORIGINS,
        registry,
        diagnosticsFetch,
      });

      const first = await request(app).get('/api/diagnostics');
      expect(first.status).toBe(200);
      expect(diagnosticsFetch).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(59_000);
      const second = await request(app).get('/api/diagnostics');
      expect(second.status).toBe(200);
      expect(second.body.checkedAt).toBe(first.body.checkedAt);
      expect(diagnosticsFetch).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1_000);
      const third = await request(app).get('/api/diagnostics');
      expect(third.status).toBe(200);
      expect(diagnosticsFetch).toHaveBeenCalledTimes(2);
      expect(third.body.checkedAt).not.toBe(first.body.checkedAt);
    } finally {
      vi.useRealTimers();
    }
  });
});
