import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BadRequestError } from '../src/errors/AppError.js';
import {
  MANGADEX_USER_AGENT,
  MangaDexProvider,
  parseMangaDexAtHomeJson,
  parseMangaDexSearchJson,
} from '../src/mangaProviders/mangadexProvider.js';
import type { FetchLike } from '../src/utils/http.js';

const FIXTURES_DIR = join(process.cwd(), 'tests', 'fixtures', 'mangadex');
const readFixture = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8');

describe('mangadexProvider', () => {
  it('parses search JSON and picks localized titles without excluding English-only manga', async () => {
    const requestedUrls: string[] = [];
    const seenUserAgents: string[] = [];

    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      seenUserAgents.push(new Headers(init?.headers).get('user-agent') ?? '');
      return new Response(readFixture('search.json'), { status: 200 });
    };

    const provider = new MangaDexProvider({ fetchImpl: fetchMock });
    const results = await provider.search('frieren');

    expect(results).toEqual([
      {
        slug: 'b0b721ff-c388-4486-aa0f-c2b0bb321512',
        title: 'Sousou no Frieren',
        coverUrl:
          'https://uploads.mangadex.org/covers/b0b721ff-c388-4486-aa0f-c2b0bb321512/b9a049b0-186b-4714-a83e-bb965458914a.jpg.256.jpg',
        provider: 'mangadex',
        type: 'Manga',
      },
      {
        slug: '6b1eb93e-473a-4ab3-9922-1a66d2a29a4a',
        title: 'Naruto',
        coverUrl:
          'https://uploads.mangadex.org/covers/6b1eb93e-473a-4ab3-9922-1a66d2a29a4a/bb223226-a5ca-457b-8a10-ad3ecaea66be.jpg.256.jpg',
        provider: 'mangadex',
        type: 'Manga',
      },
    ]);
    expect(requestedUrls[0]).not.toContain('availableTranslatedLanguage');
    expect(seenUserAgents[0]).toBe(MANGADEX_USER_AGENT);
  });

  it('paginates /feed with limit=500, skips externalUrl, deduplicates preferring es-la > es and higher pages, and sorts ascending', async () => {
    const requestedOffsets: string[] = [];
    const fetchMock: FetchLike = async (input) => {
      const url = new URL(String(input));
      const offset = url.searchParams.get('offset') ?? '0';
      requestedOffsets.push(offset);

      if (offset === '0') {
        const page1 = JSON.parse(readFixture('feed-page-1.json')) as {
          total: number;
          limit: number;
          offset: number;
          data: unknown[];
        };
        // Pad to 500 items so pagination continues to offset=500 like real MangaDex responses.
        while (page1.data.length < 500) {
          page1.data.push({
            id: `00000000-0000-4000-8000-${String(page1.data.length).padStart(12, '0')}`,
            attributes: { chapter: '1', translatedLanguage: 'es', pages: 10, externalUrl: null },
          });
        }
        return new Response(JSON.stringify(page1), { status: 200 });
      }
      return new Response(readFixture('feed-page-2.json'), { status: 200 });
    };

    const provider = new MangaDexProvider({ fetchImpl: fetchMock });
    const chapters = await provider.getChapters('b0b721ff-c388-4486-aa0f-c2b0bb321512', {
      languages: ['es-la', 'es'],
    });

    expect(requestedOffsets).toEqual(['0', '500']);
    expect(chapters).toEqual([
      {
        id: '66666666-6666-4666-8666-666666666666',
        number: 0,
        title: 'Prologo',
        language: 'es',
        volume: null,
        pages: 18,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        number: 1,
        title: 'El fin de la aventura (LA)',
        language: 'es-la',
        volume: '1',
        pages: 28,
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        number: 12.5,
        title: 'Extra (full)',
        language: 'es-la',
        volume: '2',
        pages: 12,
      },
    ]);
  });

  it('parses at-home/server pages with requiresProxy: false and rejects invalid UUIDs', async () => {
    const pages = parseMangaDexAtHomeJson(readFixture('at-home.json'));
    expect(pages).toEqual([
      {
        index: 1,
        url: 'https://cmdxd98sb0x3yprd.mangadex.network/data/850805132b4f/1-abc.png',
        requiresProxy: false,
      },
      {
        index: 2,
        url: 'https://cmdxd98sb0x3yprd.mangadex.network/data/850805132b4f/2-def.png',
        requiresProxy: false,
      },
    ]);

    expect(parseMangaDexSearchJson(readFixture('search.json'))).toHaveLength(2);

    const provider = new MangaDexProvider();
    await expect(provider.getChapters('not-a-uuid')).rejects.toBeInstanceOf(BadRequestError);
    await expect(provider.getPages('not-a-uuid')).rejects.toBeInstanceOf(BadRequestError);
  });
});
