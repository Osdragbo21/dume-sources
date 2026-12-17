import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UpstreamError } from '../src/errors/AppError.js';
import {
  MonosChinosProvider,
  extractMonosChinosAnimeMeta,
  parseMonosChinosEpisodesJson,
  parseMonosChinosSearchHtml,
  parseMonosChinosSourcesHtml,
} from '../src/providers/monoschinosProvider.js';
import type { FetchLike } from '../src/utils/http.js';

const FIXTURES_DIR = join(process.cwd(), 'tests', 'fixtures', 'monoschinos');
const readFixture = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8');

describe('monoschinosProvider', () => {
  const baseUrl = 'https://monoschinos.st';

  it('parses search cards prioritizing data-src over placeholder src', () => {
    const results = parseMonosChinosSearchHtml(readFixture('search.html'), baseUrl);

    expect(results).toEqual([
      {
        slug: 'boruto-naruto-next-generations-sub-espanol',
        title: 'Boruto: Naruto Next Generations',
        type: 'Anime',
        coverUrl:
          'https://monoschinos.st/assets/thumbs/imagen/boruto-naruto-next-generations-T1.jpg.webp?v=6',
        provider: 'monoschinos',
      },
      {
        slug: 'the-last-naruto-la-pelicula-sub-espanol',
        title: 'The Last: Naruto la Película',
        type: 'Pelicula',
        coverUrl: 'https://cdn.monoschinos.st/thumbs/the-last.jpg',
        provider: 'monoschinos',
      },
    ]);
  });

  it('validates same-origin data-ajax URL and rejects cross-origin SSRF targets', () => {
    const meta = extractMonosChinosAnimeMeta(
      readFixture('anime.html'),
      'boruto-naruto-next-generations-sub-espanol',
      baseUrl,
    );
    expect(meta).toEqual({
      ajaxUrl: 'https://monoschinos.st/ajax/ajax_pagination/4',
      watchSlug: 'boruto-naruto-next-generations',
    });

    const untrustedHtml = `
      <section class="caplist" data-ajax="https://evil.example.com/ajax/4"></section>
    `;
    expect(() =>
      extractMonosChinosAnimeMeta(untrustedHtml, 'boruto-sub-espanol', baseUrl),
    ).toThrowError(UpstreamError);
  });

  it('parses episodes JSON, deduplicates, supports 0 and decimals, and sorts ascending', () => {
    const episodes = parseMonosChinosEpisodesJson(
      readFixture('ajax-pagination.json'),
      'boruto-naruto-next-generations',
      baseUrl,
    );

    expect(episodes).toEqual([
      {
        number: 0,
        url: 'https://monoschinos.st/ver/boruto-naruto-next-generations-episodio-0',
      },
      {
        number: 1,
        url: 'https://monoschinos.st/ver/boruto-naruto-next-generations-episodio-1',
      },
      {
        number: 2,
        url: 'https://monoschinos.st/ver/boruto-naruto-next-generations-episodio-2',
      },
      {
        number: 12.5,
        url: 'https://monoschinos.st/ver/boruto-naruto-next-generations-episodio-12.5',
      },
    ]);
  });

  it('decodes Base64 data-player, upgrades http:// to https://, filters invalid URLs, detects SUB vs DUB, and sorts by priority', () => {
    const subSources = parseMonosChinosSourcesHtml(
      readFixture('episode-sub.html'),
      'boruto-naruto-next-generations-sub-espanol',
      baseUrl,
    );

    expect(subSources).toEqual([
      {
        server: 'filemoon',
        kind: 'embed',
        url: 'https://filemoon.sx/e/50t6f1c9k3qf',
        language: 'SUB',
        priority: 2,
      },
      {
        server: 'yourupload',
        kind: 'embed',
        url: 'https://www.yourupload.com/embed/rBbsfgy36fvl',
        language: 'SUB',
        priority: 2,
      },
      {
        server: 'mp4upload',
        kind: 'embed',
        url: 'https://www.mp4upload.com/embed-csv2ko6tpw8u.html',
        language: 'SUB',
        priority: 3,
      },
      {
        server: 'ok',
        kind: 'embed',
        url: 'https://ok.ru/videoembed/5077426703007',
        language: 'SUB',
        priority: 3,
      },
    ]);

    const dubSources = parseMonosChinosSourcesHtml(
      readFixture('episode-dub.html'),
      'naruto-latino',
      baseUrl,
    );
    expect(dubSources.every((s) => s.language === 'DUB')).toBe(true);
    expect(dubSources[1]?.url).toBe('https://ok.ru/videoembed/5077426703007');
  });

  it('falls back in getSources from stripped slug -> literal slug -> /anime/:slug watch prefix', async () => {
    const requestedUrls: string[] = [];

    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url === 'https://monoschinos.st/ver/boruto-special-episodio-1') {
        return new Response('Not found', { status: 404 });
      }
      if (url === 'https://monoschinos.st/ver/boruto-special-sub-espanol-episodio-1') {
        return new Response('Not found', { status: 404 });
      }
      if (url === 'https://monoschinos.st/anime/boruto-special-sub-espanol') {
        return new Response(
          `
            <a href="https://monoschinos.st/ver/boruto-naruto-next-generations-episodio-0">Ver</a>
            <section class="caplist" data-ajax="https://monoschinos.st/ajax/ajax_pagination/4"></section>
          `,
          { status: 200 },
        );
      }
      if (url === 'https://monoschinos.st/ver/boruto-naruto-next-generations-episodio-1') {
        return new Response(readFixture('episode-sub.html'), { status: 200 });
      }
      if (url === 'https://monoschinos.st/ajax/ajax_pagination/4') {
        return new Response(readFixture('ajax-pagination.json'), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const provider = new MonosChinosProvider({ baseUrl, fetchImpl: fetchMock });

    const episodes = await provider.getEpisodes('boruto-special-sub-espanol');
    expect(episodes).toHaveLength(4);

    const sources = await provider.getSources('boruto-special-sub-espanol', 1);
    expect(sources).toHaveLength(4);
    expect(requestedUrls).toEqual([
      'https://monoschinos.st/anime/boruto-special-sub-espanol',
      'https://monoschinos.st/ajax/ajax_pagination/4',
      'https://monoschinos.st/ver/boruto-special-episodio-1',
      'https://monoschinos.st/ver/boruto-special-sub-espanol-episodio-1',
      'https://monoschinos.st/anime/boruto-special-sub-espanol',
      'https://monoschinos.st/ver/boruto-naruto-next-generations-episodio-1',
    ]);
  });
});
