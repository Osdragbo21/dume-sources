import * as cheerio from 'cheerio';
import { BadRequestError, UpstreamError } from '../errors/AppError.js';
import { normalizeHttpUrl } from '../providers/types.js';
import { fetchHtml, type FetchLike } from '../utils/http.js';
import {
  mangaChapterSchema,
  mangaPageSchema,
  mangaSearchResultSchema,
  type MangaChapter,
  type MangaChaptersOptions,
  type MangaPage,
  type MangaProvider,
  type MangaSearchResult,
} from './types.js';

export const NOVELCOOL_ALLOWED_IMAGE_HOSTS = [
  'img.novelcool.com',
  '*.novelcool.com',
  '*.movietop.cc',
] as const;

const MAX_BATCH_CONCURRENCY = 4;
const MAX_BATCHES = 25;

export interface NovelCoolProviderOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export function sanitizeNovelCoolSlug(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\') ||
    trimmed.includes('/') ||
    /^[a-z]+:\/\//i.test(trimmed)
  ) {
    throw new BadRequestError('Invalid NovelCool manga slug');
  }

  const cleaned = trimmed.replace(/\.html$/i, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(cleaned)) {
    throw new BadRequestError('Invalid NovelCool manga slug');
  }

  return cleaned;
}

export function sanitizeNovelCoolChapterId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\') ||
    /^[a-z]+:\/\//i.test(trimmed)
  ) {
    throw new BadRequestError('Invalid NovelCool chapterId');
  }

  const stripped = trimmed
    .replace(/^\/+|\/+$/g, '')
    .replace(/-10-\d+\.html$/i, '')
    .replace(/\.html$/i, '');

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[0-9]+$/.test(stripped)) {
    throw new BadRequestError(
      'Invalid NovelCool chapterId: expected "<segment>/<numericId>"',
    );
  }

  return stripped;
}

export function parseNovelCoolSearchHtml(
  html: string,
  baseUrl: string,
): MangaSearchResult[] {
  const $ = cheerio.load(html);
  const results: MangaSearchResult[] = [];
  const seen = new Set<string>();

  $('.book-item').each((_idx, el) => {
    const item = $(el);
    const hasNovelBadge = item.find('.book-type-novel').length > 0;
    const hasMangaBadge = item.find('.book-type-manga').length > 0;
    if (hasNovelBadge && !hasMangaBadge) {
      return;
    }

    const link = item.find('.book-pic a[href*="/novel/"], a[href*="/novel/"]').first();
    const href = link.attr('href');
    if (!href) {
      return;
    }

    const slugMatch = href.match(/\/novel\/([^/?#]+?)(?:\.html)?(?:[/?#]|$)/i);
    const rawSlug = slugMatch?.[1]?.trim();
    if (!rawSlug || seen.has(rawSlug)) {
      return;
    }

    let cleanSlug: string;
    try {
      cleanSlug = sanitizeNovelCoolSlug(rawSlug);
    } catch {
      return;
    }

    const title =
      item.find('.book-pic').first().attr('title')?.trim() ||
      item.find('.book-name').first().text().trim() ||
      '';
    const imgEl = item.find('.book-pic img, img').first();
    const rawCover = imgEl.attr('src') ?? imgEl.attr('cover_url') ?? imgEl.attr('data-src');
    const coverUrl = normalizeHttpUrl(rawCover, baseUrl);
    const type = item.find('.book-type').first().text().trim() || 'Manga';

    if (!title || !coverUrl) {
      return;
    }

    const candidate = mangaSearchResultSchema.safeParse({
      slug: cleanSlug,
      title,
      coverUrl,
      provider: 'novelcool',
      type,
    });
    if (candidate.success) {
      seen.add(cleanSlug);
      results.push(candidate.data);
    }
  });

  return results;
}

export function extractNovelCoolDirectChapterUrl(
  html: string,
  baseUrl: string,
): string | null {
  const $ = cheerio.load(html);
  const baseOrigin = new URL(baseUrl).origin;
  let found: string | null = null;

  $('a[href*="/chapter/"]').each((_idx, el) => {
    const href = $(el).attr('href');
    const normalized = normalizeHttpUrl(href, baseUrl);
    if (!normalized) {
      return;
    }

    try {
      const parsed = new URL(normalized);
      if (parsed.origin === baseOrigin && /\/chapter\/[^/?#]+\/\d+/i.test(parsed.pathname)) {
        found = normalized;
        return false;
      }
    } catch {
      // Skip malformed URLs.
    }
  });

  return found;
}

export function parseNovelCoolChapterNumber(
  label: string,
  chapterId: string,
): number | null {
  const labelMatch = label.match(/(?:cap[ií]tulo|chapter|ch\.?)\s*(\d+(?:[.,]\d+)?)/i);
  if (labelMatch?.[1]) {
    const num = Number(labelMatch[1].replace(',', '.'));
    if (Number.isFinite(num) && num >= 0) {
      return num;
    }
  }

  const fallbackLabel = label.match(/(\d+(?:[.,]\d+)?)/);
  if (fallbackLabel?.[1]) {
    const num = Number(fallbackLabel[1].replace(',', '.'));
    if (Number.isFinite(num) && num >= 0) {
      return num;
    }
  }

  const slugPart = chapterId.split('/')[0] ?? '';
  const slugDecimalMatch = slugPart.match(/(\d+)-(\d+)$/);
  if (slugDecimalMatch?.[1] && slugDecimalMatch[2]) {
    const num = Number(`${slugDecimalMatch[1]}.${slugDecimalMatch[2]}`);
    if (Number.isFinite(num) && num >= 0) {
      return num;
    }
  }

  const slugIntMatch = slugPart.match(/(\d+)/);
  if (slugIntMatch?.[1]) {
    const num = Number(slugIntMatch[1]);
    if (Number.isFinite(num) && num >= 0) {
      return num;
    }
  }

  return null;
}

export function parseNovelCoolChaptersFromSelectHtml(
  html: string,
  baseUrl: string,
): MangaChapter[] {
  const $ = cheerio.load(html);
  const baseOrigin = new URL(baseUrl).origin;
  const byNumber = new Map<number, MangaChapter>();

  $('select').each((_sIdx, selectEl) => {
    const options = $(selectEl).find('option');
    let matchedCount = 0;

    options.each((_oIdx, optEl) => {
      const val = $(optEl).attr('value')?.trim();
      const label = $(optEl).text().replace(/\s+/g, ' ').trim();
      if (!val || !val.includes('/chapter/')) {
        return;
      }

      const normalized = normalizeHttpUrl(val, baseUrl);
      if (!normalized) {
        return;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(normalized);
      } catch {
        return;
      }

      if (parsedUrl.origin !== baseOrigin) {
        return;
      }

      const pathMatch = parsedUrl.pathname.match(/\/chapter\/([^/?#]+\/\d+)/i);
      if (!pathMatch?.[1]) {
        return;
      }

      let chapterId: string;
      try {
        chapterId = sanitizeNovelCoolChapterId(pathMatch[1]);
      } catch {
        return;
      }

      const number = parseNovelCoolChapterNumber(label, chapterId);
      if (number === null) {
        return;
      }

      matchedCount += 1;
      if (!byNumber.has(number)) {
        const chapter = mangaChapterSchema.safeParse({
          id: chapterId,
          number,
          title: label || undefined,
          language: 'es',
          url: normalized,
        });
        if (chapter.success) {
          byNumber.set(number, chapter.data);
        }
      }
    });

    if (matchedCount > 0) {
      return false;
    }
  });

  if (byNumber.size === 0) {
    throw new UpstreamError(
      'Could not find chapter list in NovelCool reader page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
}

export function parseNovelCoolBatchPageHtml(
  html: string,
  baseUrl: string,
): { imageUrls: string[]; batchUrls: string[] } {
  const $ = cheerio.load(html);
  const baseOrigin = new URL(baseUrl).origin;

  const imageUrls: string[] = [];
  $('img.manga_pic').each((_idx, el) => {
    const rawUrl = $(el).attr('src') ?? $(el).attr('data-src');
    const normalized = normalizeHttpUrl(rawUrl, baseUrl);
    if (normalized) {
      imageUrls.push(normalized);
    }
  });

  const batchUrls: string[] = [];
  const seenBatches = new Set<string>();
  $('select.sl-page option').each((_idx, el) => {
    const rawVal = $(el).attr('value')?.trim();
    const normalized = normalizeHttpUrl(rawVal, baseUrl);
    if (!normalized || seenBatches.has(normalized)) {
      return;
    }

    try {
      const parsed = new URL(normalized);
      if (
        parsed.origin === baseOrigin &&
        /\/chapter\/[^/?#]+\/\d+-10-\d+\.html$/i.test(parsed.pathname)
      ) {
        seenBatches.add(normalized);
        batchUrls.push(normalized);
      }
    } catch {
      // Skip invalid URLs.
    }
  });

  return { imageUrls, batchUrls };
}

export class NovelCoolProvider implements MangaProvider {
  public readonly id = 'novelcool';
  public readonly name = 'NovelCool';
  public readonly languages = ['es'] as const;
  public readonly status = 'ok' as const;
  public readonly probeUrl: string;
  public readonly allowedImageHosts = NOVELCOOL_ALLOWED_IMAGE_HOSTS;
  public readonly imageReferer: string;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: FetchLike;

  constructor(options: NovelCoolProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://es.novelcool.com').replace(/\/+$/, '');
    this.probeUrl = this.baseUrl;
    this.imageReferer = `${this.baseUrl}/`;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchImpl = options.fetchImpl;
  }

  async search(query: string, signal?: AbortSignal): Promise<MangaSearchResult[]> {
    const url = `${this.baseUrl}/search/?name=${encodeURIComponent(query)}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseNovelCoolSearchHtml(html, this.baseUrl);
  }

  async getChapters(
    slug: string,
    _options?: MangaChaptersOptions,
    signal?: AbortSignal,
  ): Promise<MangaChapter[]> {
    const cleanSlug = sanitizeNovelCoolSlug(slug);
    const novelUrl = `${this.baseUrl}/novel/${encodeURIComponent(cleanSlug)}.html`;
    const novelHtml = await fetchHtml(novelUrl, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });

    const directChapterUrl = extractNovelCoolDirectChapterUrl(novelHtml, this.baseUrl);
    if (!directChapterUrl) {
      throw new UpstreamError(
        'Could not find direct chapter link in NovelCool manga page',
        'UPSTREAM_PARSE_ERROR',
      );
    }

    const readerHtml = await fetchHtml(directChapterUrl, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseNovelCoolChaptersFromSelectHtml(readerHtml, this.baseUrl);
  }

  async getPages(chapterId: string, signal?: AbortSignal): Promise<MangaPage[]> {
    const cleanChapterId = sanitizeNovelCoolChapterId(chapterId);
    const firstBatchUrl = `${this.baseUrl}/chapter/${cleanChapterId}-10-1.html`;
    const firstBatchHtml = await fetchHtml(firstBatchUrl, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });

    const { imageUrls: firstImages, batchUrls } = parseNovelCoolBatchPageHtml(
      firstBatchHtml,
      this.baseUrl,
    );

    const remainingBatchUrls = batchUrls
      .filter((url) => url !== firstBatchUrl && !/-10-1\.html$/i.test(url))
      .slice(0, MAX_BATCHES - 1);

    const allBatchImages: string[][] = [firstImages];

    for (let i = 0; i < remainingBatchUrls.length; i += MAX_BATCH_CONCURRENCY) {
      const chunk = remainingBatchUrls.slice(i, i + MAX_BATCH_CONCURRENCY);
      const chunkResults = await Promise.all(
        chunk.map(async (batchUrl) => {
          const html = await fetchHtml(batchUrl, {
            timeoutMs: this.timeoutMs,
            signal,
            fetchImpl: this.fetchImpl,
          });
          return parseNovelCoolBatchPageHtml(html, this.baseUrl).imageUrls;
        }),
      );
      allBatchImages.push(...chunkResults);
    }

    const seen = new Set<string>();
    const pages: MangaPage[] = [];

    for (const batch of allBatchImages) {
      for (const url of batch) {
        if (seen.has(url)) {
          continue;
        }
        seen.add(url);
        const page = mangaPageSchema.safeParse({
          index: pages.length + 1,
          url,
          requiresProxy: false,
        });
        if (page.success) {
          pages.push(page.data);
        }
      }
    }

    if (pages.length === 0) {
      throw new UpstreamError(
        'NovelCool chapter returned no image pages',
        'UPSTREAM_PARSE_ERROR',
      );
    }

    return pages;
  }
}
