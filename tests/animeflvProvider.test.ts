import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NotFoundError, UpstreamError, UpstreamTimeoutError } from '../src/errors/AppError.js';
import {
  AnimeFlvProvider,
  parseAnimeFlvEpisodesHtml,
  parseAnimeFlvSearchHtml,
  parseAnimeFlvSourcesHtml,
} from '../src/providers/animeflvProvider.js';
import type { FetchLike } from '../src/utils/http.js';

const FIXTURES_DIR = join(process.cwd(), 'tests', 'fixtures', 'animeflv');
const readFixture = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8');

describe('animeflvProvider', () => {
  const baseUrl = 'https://www3.animeflv.net';

  it('parses search results and normalizes relative and protocol-relative cover URLs', () => {
    const html = readFixture('search.html');
    const results = parseAnimeFlvSearchHtml(html, baseUrl);

    expect(results).toEqual([
      {
        slug: 'naruto',
        title: 'Naruto',
        type: 'Anime',
        coverUrl: 'https://www3.animeflv.net/uploads/animes/covers/1.jpg',
        provider: 'animeflv',
      },
      {
        slug: 'naruto-shippuden',
        title: 'Naruto Shippuden',
        type: 'Anime',
        coverUrl: 'https://cdn.animeflv.net/uploads/animes/covers/2.jpg',
        provider: 'animeflv',
      },
      {
        slug: 'the-last-naruto-the-movie',
        title: 'The Last: Naruto the Movie',
        type: 'Película',
        coverUrl: 'https://www3.animeflv.net/uploads/animes/covers/3.jpg',
        provider: 'animeflv',
      },
    ]);
  });

  it('parses var episodes, deduplicates, supports 0 and decimals (12.5), and sorts ascending', () => {
    const html = readFixture('anime-episodes.html');
    const episodes = parseAnimeFlvEpisodesHtml(html, 'naruto', baseUrl);

    expect(episodes).toEqual([
      { number: 0, url: 'https://www3.animeflv.net/ver/naruto-0' },
      { number: 1, url: 'https://www3.animeflv.net/ver/naruto-1' },
      { number: 2, url: 'https://www3.animeflv.net/ver/naruto-2' },
      { number: 12.5, url: 'https://www3.animeflv.net/ver/naruto-12.5' },
    ]);
  });

  it('parses var videos SUB and LAT->DUB, supports code ?? url, normalizes // URLs, classifies kind, filters non-http URLs, and sorts by priority', () => {
    const html = readFixture('episode-videos.html');
    const sources = parseAnimeFlvSourcesHtml(html, baseUrl);

    expect(sources).toEqual([
      {
        server: 'SW',
        kind: 'embed',
        url: 'https://streamwish.to/e/abc123',
        language: 'SUB',
        priority: 1,
      },
      {
        server: 'YourUpload',
        kind: 'embed',
        url: 'https://www.yourupload.com/embed/D1OgmRtniGT7',
        language: 'DUB',
        priority: 2,
      },
      {
        server: 'Okru',
        kind: 'embed',
        url: 'https://ok.ru/videoembed/4492069046794',
        language: 'SUB',
        priority: 3,
      },
      {
        server: 'Netu',
        kind: 'embed',
        url: 'https://hqq.tv/player/embed_player.php?vid=12345',
        language: 'SUB',
        priority: 8,
      },
      {
        server: 'DirectHLS',
        kind: 'hls',
        url: 'https://cdn.example.com/hls/master.m3u8?token=xyz',
        language: 'SUB',
        priority: 99,
      },
      {
        server: 'MP4Direct',
        kind: 'mp4',
        url: 'https://media.example.com/video/ep1.mp4',
        language: 'DUB',
        priority: 99,
      },
    ]);
  });

  it('throws UPSTREAM_PARSE_ERROR when var episodes or var videos is missing', () => {
    expect(() => parseAnimeFlvEpisodesHtml('<html><body></body></html>', 'naruto', baseUrl)).toThrowError(
      UpstreamError,
    );
    expect(() => parseAnimeFlvSourcesHtml('<html><body></body></html>', baseUrl)).toThrowError(
      UpstreamError,
    );
  });

  it('maps Cloudflare anti-bot challenge, HTTP 522, HTTP 404, and timeout to structured AppErrors', async () => {
    const challengeHtml = readFixture('cloudflare-challenge.html');

    const challengeFetch: FetchLike = async () =>
      new Response(challengeHtml, { status: 403, headers: { 'content-type': 'text/html' } });
    const challengeProvider = new AnimeFlvProvider({ fetchImpl: challengeFetch });
    await expect(challengeProvider.search('naruto')).rejects.toMatchObject({
      statusCode: 502,
      code: 'UPSTREAM_CHALLENGE',
    });

    const origin522Fetch: FetchLike = async () => new Response('', { status: 522 });
    const origin522Provider = new AnimeFlvProvider({ fetchImpl: origin522Fetch });
    await expect(origin522Provider.getEpisodes('naruto')).rejects.toMatchObject({
      statusCode: 502,
      code: 'UPSTREAM_ORIGIN_ERROR',
    });

    const notFoundFetch: FetchLike = async () => new Response('Not found', { status: 404 });
    const notFoundProvider = new AnimeFlvProvider({ fetchImpl: notFoundFetch });
    await expect(notFoundProvider.getSources('naruto', 9999)).rejects.toBeInstanceOf(NotFoundError);

    const timeoutFetch: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
        });
      });
    const timeoutProvider = new AnimeFlvProvider({ timeoutMs: 25, fetchImpl: timeoutFetch });
    await expect(timeoutProvider.search('naruto')).rejects.toBeInstanceOf(UpstreamTimeoutError);
  });
});
