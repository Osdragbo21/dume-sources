import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BadRequestError } from '../src/errors/AppError.js';
import {
  NovelCoolProvider,
  extractNovelCoolDirectChapterUrl,
  parseNovelCoolChaptersFromSelectHtml,
  parseNovelCoolSearchHtml,
  sanitizeNovelCoolChapterId,
  sanitizeNovelCoolSlug,
} from '../src/mangaProviders/novelcoolProvider.js';
import type { FetchLike } from '../src/utils/http.js';

const FIXTURES_DIR = join(process.cwd(), 'tests', 'fixtures', 'novelcool');
const readFixture = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8');

describe('novelcoolProvider', () => {
  const baseUrl = 'https://es.novelcool.com';

  it('sanitizes slug and chapterId strictly and rejects traversal, queries, fragments, and protocols', () => {
    expect(sanitizeNovelCoolSlug('Naruto.html')).toBe('Naruto');
    expect(sanitizeNovelCoolChapterId('/Cap-tulo-1/2721447-10-1.html')).toBe(
      'Cap-tulo-1/2721447',
    );
    expect(sanitizeNovelCoolChapterId('Cap-tulo-1/2721447/')).toBe('Cap-tulo-1/2721447');

    expect(() => sanitizeNovelCoolSlug('../etc/passwd')).toThrowError(BadRequestError);
    expect(() => sanitizeNovelCoolSlug('Naruto?foo=bar')).toThrowError(BadRequestError);
    expect(() => sanitizeNovelCoolSlug('https://evil.com/Naruto')).toThrowError(BadRequestError);
    expect(() => sanitizeNovelCoolChapterId('../2721447')).toThrowError(BadRequestError);
    expect(() => sanitizeNovelCoolChapterId('Cap-tulo-1/2721447#hash')).toThrowError(
      BadRequestError,
    );
    expect(() => sanitizeNovelCoolChapterId('https://evil.com/a/1')).toThrowError(BadRequestError);
  });

  it('parses search cards skipping explicit novel-only entries', () => {
    const results = parseNovelCoolSearchHtml(readFixture('search.html'), baseUrl);
    expect(results).toEqual([
      {
        slug: 'Naruto',
        title: 'Naruto',
        coverUrl: 'https://img.novelcool.com/logo/201903/24/Naruto8196.jpg',
        provider: 'novelcool',
        type: 'Manga',
      },
      {
        slug: 'NARUTO-GENERATIONS',
        title: 'NARUTO GENERATIONS',
        coverUrl: 'https://img.novelcool.com/logo/201903/ce/NARUTO_GENERATIONS8417.jpg',
        provider: 'novelcool',
        type: 'Manga',
      },
    ]);
  });

  it('bypasses ad-wrapped links via direct /chapter/ link and parses ascending chapters with decimals', async () => {
    expect(extractNovelCoolDirectChapterUrl(readFixture('manga.html'), baseUrl)).toBe(
      'https://es.novelcool.com/chapter/Cap-tulo-429-50/8453201.html',
    );

    const parsed = parseNovelCoolChaptersFromSelectHtml(
      readFixture('chapter-select.html'),
      baseUrl,
    );
    expect(parsed.map((c) => c.number)).toEqual([0, 1, 2, 429.5]);
    expect(parsed[0]?.id).toBe('Cap-tulo-0/2721446');

    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url === 'https://es.novelcool.com/novel/Naruto.html') {
        return new Response(readFixture('manga.html'), { status: 200 });
      }
      if (url === 'https://es.novelcool.com/chapter/Cap-tulo-429-50/8453201.html') {
        return new Response(readFixture('chapter-select.html'), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const provider = new NovelCoolProvider({ baseUrl, fetchImpl: fetchMock });
    const chapters = await provider.getChapters('Naruto.html');
    expect(chapters).toHaveLength(4);
  });

  it('fetches batches with max concurrency 4, preserves page order, deduplicates, and sets requiresProxy: false', async () => {
    let activeRequests = 0;
    let maxObservedConcurrency = 0;

    const batchOptions = Array.from({ length: 7 }, (_, i) => {
      const batchNum = i + 1;
      return `<option value="https://es.novelcool.com/chapter/Cap-tulo-1/2721447-10-${batchNum}.html">${batchNum}/7</option>`;
    }).join('');

    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      activeRequests += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeRequests);

      await new Promise((resolve) => setTimeout(resolve, 15));

      try {
        if (url.endsWith('-10-1.html')) {
          return new Response(
            `
              <img class="manga_pic" src="https://es2.movietop.cc/p1.webp" />
              <select class="sl-page">${batchOptions}</select>
            `,
            { status: 200 },
          );
        }

        const match = url.match(/-10-(\d+)\.html$/);
        const batchNum = match?.[1] ?? '0';
        return new Response(
          `<img class="manga_pic" src="https://es3.movietop.cc/p${batchNum}.webp" />`,
          { status: 200 },
        );
      } finally {
        activeRequests -= 1;
      }
    };

    const provider = new NovelCoolProvider({ baseUrl, fetchImpl: fetchMock });
    const pages = await provider.getPages('Cap-tulo-1/2721447/');

    expect(maxObservedConcurrency).toBeLessThanOrEqual(4);
    expect(maxObservedConcurrency).toBeGreaterThan(1);
    expect(pages).toEqual(
      Array.from({ length: 7 }, (_, i) => ({
        index: i + 1,
        url:
          i === 0
            ? 'https://es2.movietop.cc/p1.webp'
            : `https://es3.movietop.cc/p${i + 1}.webp`,
        requiresProxy: false,
      })),
    );
  });
});
