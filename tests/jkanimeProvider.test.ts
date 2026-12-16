import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UpstreamError } from '../src/errors/AppError.js';
import {
  JkAnimeProvider,
  extractJkAnimePageMeta,
  extractJkPlayerM3u8,
  parseJkAnimeEpisodesPage,
  parseJkAnimeSearchHtml,
  parseJkAnimeSourcesHtml,
} from '../src/providers/jkanimeProvider.js';
import type { FetchLike } from '../src/utils/http.js';

const FIXTURES_DIR = join(process.cwd(), 'tests', 'fixtures', 'jkanime');
const readFixture = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8');

describe('jkanimeProvider', () => {
  const baseUrl = 'https://jkanime.net';

  it('parses search results with root slugs and data-setbg/style covers', () => {
    const html = readFixture('search.html');
    const results = parseJkAnimeSearchHtml(html, baseUrl);

    expect(results).toEqual([
      {
        slug: 'naruto',
        title: 'Naruto',
        type: 'Serie',
        coverUrl: 'https://cdn.jkdesa.com/assets/images/animes/image/naruto.jpg',
        provider: 'jkanime',
      },
      {
        slug: 'boruto-naruto-the-movie',
        title: 'Boruto: Naruto the Movie',
        type: 'Pelicula',
        coverUrl: 'https://cdn.jkdesa.com/assets/images/animes/image/boruto-movie.jpg',
        provider: 'jkanime',
      },
    ]);
  });

  it('extracts animeId and csrfToken and parses paginated AJAX episode JSON', () => {
    const meta = extractJkAnimePageMeta(readFixture('anime.html'));
    expect(meta).toEqual({
      animeId: '123',
      csrfToken: 'test-csrf-token-123',
    });

    const page1 = parseJkAnimeEpisodesPage(readFixture('episodes-page-1.json'), 'naruto', baseUrl);
    expect(page1.lastPage).toBe(2);
    expect(page1.episodes).toHaveLength(3);
  });

  it('fetches paginated episodes via POST with CSRF token and cookies, deduplicates, and sorts ascending', async () => {
    const postedAuth: Array<{ url: string; cookie: string | null; body: string | null }> = [];

    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      if (url === 'https://jkanime.net/naruto/') {
        return new Response(readFixture('anime.html'), {
          status: 200,
          headers: { 'set-cookie': 'jk_session=abc123; Path=/; HttpOnly' },
        });
      }
      if (url === 'https://jkanime.net/ajax/episodes/123/1') {
        const headers = new Headers(init?.headers);
        postedAuth.push({
          url,
          cookie: headers.get('cookie'),
          body: typeof init?.body === 'string' ? init.body : null,
        });
        return new Response(readFixture('episodes-page-1.json'), { status: 200 });
      }
      if (url === 'https://jkanime.net/ajax/episodes/123/2') {
        const headers = new Headers(init?.headers);
        postedAuth.push({
          url,
          cookie: headers.get('cookie'),
          body: typeof init?.body === 'string' ? init.body : null,
        });
        return new Response(readFixture('episodes-page-2.json'), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const provider = new JkAnimeProvider({ baseUrl, fetchImpl: fetchMock });
    const episodes = await provider.getEpisodes('naruto');

    expect(episodes).toEqual([
      { number: 1, url: 'https://jkanime.net/naruto/1/' },
      { number: 2, url: 'https://jkanime.net/naruto/2/' },
      { number: 3, url: 'https://jkanime.net/naruto/3/' },
      { number: 4, url: 'https://jkanime.net/naruto/4/' },
      { number: 5, url: 'https://jkanime.net/naruto/5/' },
    ]);
    expect(postedAuth).toHaveLength(2);
    expect(postedAuth[0]?.cookie).toContain('jk_session=abc123');
    expect(postedAuth[0]?.body).toBe('_token=test-csrf-token-123');
  });

  it('extracts direct m3u8 from jkplayer HTML and falls back gracefully when a jkplayer fails', async () => {
    expect(extractJkPlayerM3u8(readFixture('jkplayer-um.html'), baseUrl)).toBe(
      'https://nika.playmudos.com/naruto/eURyOWJv.m3u8?st=abc&e=1797471660',
    );

    const parsed = parseJkAnimeSourcesHtml(readFixture('episode-videos.html'), baseUrl);
    expect(parsed.embedSources.some((s) => s.server === 'Mediafire')).toBe(false);
    expect(parsed.jkPlayers).toHaveLength(3);

    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url === 'https://jkanime.net/naruto/1/') {
        return new Response(readFixture('episode-videos.html'), { status: 200 });
      }
      if (url.includes('/jkplayer/um?')) {
        return new Response(readFixture('jkplayer-um.html'), { status: 200 });
      }
      if (url.includes('/jkplayer/tengu?')) {
        return new Response('Forbidden', { status: 502 });
      }
      return new Response('Not found', { status: 404 });
    };

    const provider = new JkAnimeProvider({ baseUrl, fetchImpl: fetchMock });
    const sources = await provider.getSources('naruto', 1);

    expect(sources).toEqual([
      {
        server: 'Desu',
        kind: 'hls',
        url: 'https://nika.playmudos.com/naruto/eURyOWJv.m3u8?st=abc&e=1797471660',
        language: 'SUB',
        priority: 1,
      },
      {
        server: 'Streamwish',
        kind: 'embed',
        url: 'https://hgcloud.to/e/uemeo6olo7yh',
        language: 'SUB',
        priority: 1,
      },
      {
        server: 'Tengu',
        kind: 'embed',
        url: 'https://jkanime.net/jkplayer/tengu?u=abc',
        language: 'SUB',
        priority: 1,
      },
      {
        server: 'VOE',
        kind: 'embed',
        url: 'https://voe.sx/e/vgvhvbrnp6zf',
        language: 'DUB',
        priority: 3,
      },
      {
        server: 'Mega',
        kind: 'embed',
        url: 'https://mega.nz/embed/Yj0BVb5R#KBuznX_2rjzU8X_GS57t3U9EtXn2orkLh6dWfIr-pSQ',
        language: 'SUB',
        priority: 5,
      },
      {
        server: 'Desuka',
        kind: 'embed',
        url: 'https://jkanime.net/jkplayer/jk?u=stream/jkmedia/123',
        language: 'DUB',
        priority: 7,
      },
    ]);
  });

  it('throws UPSTREAM_PARSE_ERROR when page metadata or video servers are missing', () => {
    expect(() => extractJkAnimePageMeta('<html><body></body></html>')).toThrowError(UpstreamError);
    expect(() =>
      parseJkAnimeSourcesHtml('<html><body></body></html>', baseUrl),
    ).toThrowError(UpstreamError);
  });
});
