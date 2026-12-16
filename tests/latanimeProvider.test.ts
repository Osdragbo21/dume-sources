import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UpstreamError } from '../src/errors/AppError.js';
import {
  LatAnimeProvider,
  detectLatAnimeLanguage,
  parseLatAnimeEpisodesHtml,
  parseLatAnimeSearchHtml,
  parseLatAnimeSourcesHtml,
} from '../src/providers/latanimeProvider.js';
import type { FetchLike } from '../src/utils/http.js';

const FIXTURES_DIR = join(process.cwd(), 'tests', 'fixtures', 'latanime');
const readFixture = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8');

describe('latanimeProvider', () => {
  const baseUrl = 'https://latanime.org';

  it('parses search results and normalizes relative and protocol-relative cover URLs', () => {
    const html = readFixture('search.html');
    const results = parseLatAnimeSearchHtml(html, baseUrl);

    expect(results).toEqual([
      {
        slug: 'naruto-shippuden-latino',
        title: 'Naruto Shippuden Latino',
        type: 'Latino',
        coverUrl: 'https://latanime.org/thumbs/imagen/naruto-shippuden-latino.jpg?v=1.5',
        provider: 'latanime',
      },
      {
        slug: 'boruto-naruto-next-generations-castellano',
        title: 'Boruto: Naruto Next Generations Castellano',
        type: 'Castellano',
        coverUrl: 'https://cdn.latanime.org/thumbs/boruto.jpg',
        provider: 'latanime',
      },
      {
        slug: 'dragon-ball-super-beerus',
        title: 'Dragon Ball Super: Beerus',
        type: 'Anime',
        coverUrl: 'https://latanime.org/thumbs/imagen/dbs-beerus.jpg',
        provider: 'latanime',
      },
    ]);
  });

  it('parses episodes, deduplicates, supports 0 and decimals, and sorts ascending', () => {
    const html = readFixture('anime-episodes.html');
    const episodes = parseLatAnimeEpisodesHtml(html, 'naruto-shippuden-latino', baseUrl);

    expect(episodes).toEqual([
      { number: 0, url: 'https://latanime.org/ver/naruto-shippuden-latino-episodio-0' },
      { number: 1, url: 'https://latanime.org/ver/naruto-shippuden-latino-episodio-1' },
      { number: 2, url: 'https://latanime.org/ver/naruto-shippuden-latino-episodio-2' },
      { number: 12.5, url: 'https://latanime.org/ver/naruto-shippuden-latino-episodio-12.5' },
    ]);
  });

  it('decodes Base64 data-player links, maps Castellano/Latino to DUB, filters invalid URLs, and sorts by priority', () => {
    const html = readFixture('episode-dub.html');
    const sources = parseLatAnimeSourcesHtml(html, 'boruto-naruto-la-pelicula', baseUrl);

    expect(sources).toEqual([
      {
        server: 'filemoon',
        kind: 'embed',
        url: 'https://filemoon.sx/e/j8zhrqjqhe7o',
        language: 'DUB',
        priority: 2,
      },
      {
        server: 'ok',
        kind: 'embed',
        url: 'http://ok.ru/videoembed/6143487511199',
        language: 'DUB',
        priority: 3,
      },
      {
        server: 'mixdrop',
        kind: 'embed',
        url: 'https://mixdrop.co/e/0v0m1qext776l7',
        language: 'DUB',
        priority: 4,
      },
    ]);
  });

  it('detects SUB accurately even when global navbar and footer mention Latino and Castellano', () => {
    const html = readFixture('episode-sub.html');
    expect(detectLatAnimeLanguage('dragon-ball-super-beerus', html)).toBe('SUB');

    const sources = parseLatAnimeSourcesHtml(html, 'dragon-ball-super-beerus', baseUrl);
    expect(sources.every((s) => s.language === 'SUB')).toBe(true);
    expect(sources).toHaveLength(2);
  });

  it('throws UPSTREAM_PARSE_ERROR when episodes or data-player buttons are missing', () => {
    expect(() =>
      parseLatAnimeEpisodesHtml('<html><body></body></html>', 'naruto', baseUrl),
    ).toThrowError(UpstreamError);
    expect(() =>
      parseLatAnimeSourcesHtml('<html><body></body></html>', 'naruto', baseUrl),
    ).toThrowError(UpstreamError);
  });

  it('integrates end-to-end HTTP fetches in LatAnimeProvider', async () => {
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('/buscar?q=')) {
        return new Response(readFixture('search.html'), { status: 200 });
      }
      if (url.includes('/anime/')) {
        return new Response(readFixture('anime-episodes.html'), { status: 200 });
      }
      if (url.includes('/ver/')) {
        return new Response(readFixture('episode-dub.html'), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const provider = new LatAnimeProvider({ baseUrl, fetchImpl: fetchMock });
    const search = await provider.search('naruto');
    const episodes = await provider.getEpisodes('naruto-shippuden-latino');
    const sources = await provider.getSources('naruto-shippuden-latino', 1);

    expect(search).toHaveLength(3);
    expect(episodes).toHaveLength(4);
    expect(sources[0]?.language).toBe('DUB');
  });
});
