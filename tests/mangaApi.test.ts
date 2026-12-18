import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  MangaProviderRegistry,
  createDefaultMangaRegistry,
  type MangaProvider,
} from '../src/mangaProviders/index.js';
import { ProviderRegistry, type SourceProvider } from '../src/providers/index.js';
import type { FetchLike } from '../src/utils/http.js';
import {
  isPrivateOrReservedIp,
  matchesAllowedHost,
  type DnsLookupLike,
} from '../src/utils/imageProxy.js';

function createMockAnimeProvider(): SourceProvider {
  return {
    id: 'animeflv',
    name: 'AnimeFLV',
    languages: ['SUB'],
    supportsDonghua: false,
    status: 'ok',
    search: vi.fn(async () => []),
    getEpisodes: vi.fn(async () => []),
    getSources: vi.fn(async () => []),
  };
}

function createMockMangaProvider(overrides: Partial<MangaProvider> = {}): MangaProvider {
  return {
    id: 'novelcool',
    name: 'NovelCool',
    languages: ['es'],
    status: 'ok',
    allowedImageHosts: ['img.novelcool.com', '*.movietop.cc', '*.mangadex.network'],
    imageReferer: 'https://es.novelcool.com/',
    search: vi.fn(async () => [
      {
        slug: 'Naruto',
        title: 'Naruto',
        coverUrl: 'https://img.novelcool.com/logo/naruto.jpg',
        provider: 'novelcool',
        type: 'Manga',
      },
    ]),
    getChapters: vi.fn(async () => [
      {
        id: 'Cap-tulo-1/2721447',
        number: 1,
        title: 'Capítulo 1',
        language: 'es',
      },
    ]),
    getPages: vi.fn(async () => [
      {
        index: 1,
        url: 'https://es2.movietop.cc/p1.webp',
        requiresProxy: false,
      },
    ]),
    ...overrides,
  };
}

const ALLOWED_ORIGINS = ['http://localhost:5173', 'https://dume-78ea9.web.app'];

const PUBLIC_DNS: DnsLookupLike = async () => [{ address: '104.21.10.20', family: 4 }];

describe('Manga API (/api/manga/*) and Anti-SSRF Image Proxy', () => {
  it('exposes mangaProviders in /api/health while preserving anime providers', async () => {
    const app = createApp({
      version: '0.1.0',
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([createMockAnimeProvider()]),
      mangaRegistry: createDefaultMangaRegistry(),
    });

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.providers).toEqual([
      {
        id: 'animeflv',
        name: 'AnimeFLV',
        languages: ['SUB'],
        supportsDonghua: false,
        status: 'ok',
      },
    ]);
    expect(res.body.mangaProviders).toEqual([
      { id: 'mangadex', name: 'MangaDex', languages: ['es-la', 'es', 'en'], status: 'ok' },
      { id: 'novelcool', name: 'NovelCool', languages: ['es'], status: 'ok' },
    ]);
  });

  it('serves /api/manga/search, /chapters, and /pages with caching and validation', async () => {
    const provider = createMockMangaProvider();
    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([createMockAnimeProvider()]),
      mangaRegistry: new MangaProviderRegistry([provider], 'novelcool'),
    });

    const s1 = await request(app).get('/api/manga/search?q=naruto&provider=novelcool');
    const s2 = await request(app).get('/api/manga/search?q=naruto&provider=novelcool');
    expect(s1.status).toBe(200);
    expect(s1.body.results).toHaveLength(1);
    expect(s2.status).toBe(200);
    expect(provider.search).toHaveBeenCalledTimes(1);

    const ch = await request(app).get(
      '/api/manga/chapters?slug=Naruto&provider=novelcool&lang=es-la,es',
    );
    expect(ch.status).toBe(200);
    expect(ch.body.chapters).toHaveLength(1);

    const pg = await request(app).get(
      '/api/manga/pages?chapterId=Cap-tulo-1/2721447&provider=novelcool',
    );
    expect(pg.status).toBe(200);
    expect(pg.body.pages[0].requiresProxy).toBe(false);

    const badSearch = await request(app).get('/api/manga/search');
    expect(badSearch.status).toBe(400);
    const badProvider = await request(app).get('/api/manga/search?q=naruto&provider=evil');
    expect(badProvider.status).toBe(400);
  });

  it('uses an independent rate limit bucket for /api/manga/image vs /api/manga/search', async () => {
    const provider = createMockMangaProvider();
    const imageFetch: FetchLike = async () =>
      new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      });

    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([createMockAnimeProvider()]),
      mangaRegistry: new MangaProviderRegistry([provider], 'novelcool'),
      mangaImageFetch: imageFetch,
      mangaImageDnsLookup: PUBLIC_DNS,
      mangaMetadataRateLimit: { windowMs: 60_000, maxRequests: 1 },
      mangaImageRateLimit: { windowMs: 60_000, maxRequests: 3 },
    });

    // 2 image requests succeed without touching metadata bucket
    const i1 = await request(app).get(
      '/api/manga/image?url=https://es2.movietop.cc/p1.webp&provider=novelcool',
    );
    const i2 = await request(app).get(
      '/api/manga/image?url=https://es2.movietop.cc/p2.webp&provider=novelcool',
    );
    expect(i1.status).toBe(200);
    expect(i2.status).toBe(200);

    // Metadata request #1 still succeeds
    const s1 = await request(app).get('/api/manga/search?q=naruto');
    expect(s1.status).toBe(200);

    // Metadata request #2 hits 429, while image request #3 still succeeds!
    const s2 = await request(app).get('/api/manga/search?q=one-piece');
    expect(s2.status).toBe(429);
    const i3 = await request(app).get(
      '/api/manga/image?url=https://es2.movietop.cc/p3.webp&provider=novelcool',
    );
    expect(i3.status).toBe(200);

    // Image request #4 now hits 429
    const i4 = await request(app).get(
      '/api/manga/image?url=https://es2.movietop.cc/p4.webp&provider=novelcool',
    );
    expect(i4.status).toBe(429);
  });

  it('enforces strict anti-SSRF protections on /api/manga/image', async () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.5')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.1')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
    expect(isPrivateOrReservedIp('104.21.10.20')).toBe(false);

    expect(matchesAllowedHost('cmdxd.mangadex.network', ['*.mangadex.network'])).toBe(true);
    expect(matchesAllowedHost('evil-mangadex.network', ['*.mangadex.network'])).toBe(false);

    let seenReferer: string | null = null;
    const imageFetch: FetchLike = async (input, init) => {
      const url = String(input);
      seenReferer = new Headers(init?.headers).get('referer');

      if (url.includes('redirect.movietop.cc')) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.com/x' } });
      }
      if (url.includes('html.movietop.cc')) {
        return new Response('<html>not an image</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (url.includes('svg.movietop.cc')) {
        return new Response('<svg></svg>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        });
      }
      if (url.includes('big.movietop.cc')) {
        return new Response(new Uint8Array(2048), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    };

    const dnsLookup: DnsLookupLike = async (hostname) => {
      if (hostname === 'rebind.movietop.cc') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      return [{ address: '104.21.10.20', family: 4 }];
    };

    const app = createApp({
      allowedOrigins: ALLOWED_ORIGINS,
      registry: new ProviderRegistry([createMockAnimeProvider()]),
      mangaRegistry: new MangaProviderRegistry([createMockMangaProvider()], 'novelcool'),
      mangaImageMaxBytes: 1024,
      mangaImageFetch: imageFetch,
      mangaImageDnsLookup: dnsLookup,
    });

    // Reject non-https, localhost, IP literals, out-of-allowlist, spoofed suffix, DNS rebinding
    expect(
      (await request(app).get('/api/manga/image?url=http://es2.movietop.cc/p1.webp')).status,
    ).toBe(400);
    expect(
      (await request(app).get('/api/manga/image?url=https://localhost/secret')).status,
    ).toBe(400);
    expect(
      (await request(app).get('/api/manga/image?url=https://127.0.0.1/secret')).status,
    ).toBe(400);
    expect(
      (await request(app).get('/api/manga/image?url=https://evil.example.com/p1.webp')).status,
    ).toBe(400);
    expect(
      (await request(app).get('/api/manga/image?url=https://evil-mangadex.network/p1.png')).status,
    ).toBe(400);
    expect(
      (await request(app).get('/api/manga/image?url=https://rebind.movietop.cc/p1.png')).status,
    ).toBe(400);

    // Reject redirects, HTML, SVG
    expect(
      (await request(app).get('/api/manga/image?url=https://redirect.movietop.cc/p1.png')).status,
    ).toBe(502);
    expect(
      (await request(app).get('/api/manga/image?url=https://html.movietop.cc/p1.png')).status,
    ).toBe(502);
    expect(
      (await request(app).get('/api/manga/image?url=https://svg.movietop.cc/p1.svg')).status,
    ).toBe(502);

    // Reject oversized stream (>1024 bytes)
    expect(
      (await request(app).get('/api/manga/image?url=https://big.movietop.cc/p1.png')).status,
    ).toBe(413);

    // Valid image succeeds with Cache-Control, nosniff, and provider Referer
    const ok = await request(app).get(
      '/api/manga/image?url=https://es2.movietop.cc/p1.png&provider=novelcool',
    );
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toMatch(/^image\/png/);
    expect(ok.headers['cache-control']).toBe('public, max-age=86400');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(seenReferer).toBe('https://es.novelcool.com/');
  });
});
