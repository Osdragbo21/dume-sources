import { z } from 'zod';
import { BadRequestError, UpstreamError } from '../errors/AppError.js';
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
import { normalizeHttpUrl } from '../providers/types.js';

export const MANGADEX_USER_AGENT =
  'dume-sources/0.1.0 (+https://github.com/Osdragbo21/dume-sources)';

export const MANGADEX_ALLOWED_IMAGE_HOSTS = [
  'uploads.mangadex.org',
  '*.mangadex.network',
  '*.mangadex.org',
] as const;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FEED_LIMIT = 500;
const FEED_MAX_PAGES = 4;

export interface MangaDexProviderOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

const rawRelationshipSchema = z
  .object({
    type: z.string(),
    attributes: z.record(z.unknown()).optional(),
  })
  .passthrough();

const rawMangaItemSchema = z
  .object({
    id: z.string(),
    attributes: z
      .object({
        title: z.record(z.string()).optional(),
        altTitles: z.array(z.record(z.string())).optional(),
      })
      .passthrough(),
    relationships: z.array(rawRelationshipSchema).optional(),
  })
  .passthrough();

const rawMangaSearchResponseSchema = z.object({
  data: z.array(rawMangaItemSchema),
});

const rawFeedItemSchema = z
  .object({
    id: z.string(),
    attributes: z
      .object({
        chapter: z.string().nullable().optional(),
        volume: z.string().nullable().optional(),
        title: z.string().nullable().optional(),
        translatedLanguage: z.string().optional(),
        pages: z.number().int().nonnegative().optional(),
        externalUrl: z.string().nullable().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const rawFeedResponseSchema = z.object({
  data: z.array(rawFeedItemSchema),
  total: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
});

const rawAtHomeResponseSchema = z.object({
  baseUrl: z.string(),
  chapter: z.object({
    hash: z.string().min(1),
    data: z.array(z.string()).optional(),
    dataSaver: z.array(z.string()).optional(),
  }),
});

export function validateMangaDexUuid(id: string, label: string): string {
  const trimmed = id.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new BadRequestError(`Invalid MangaDex ${label}: expected UUID format`);
  }
  return trimmed.toLowerCase();
}

export function pickLocalizedTitle(
  titleMap: Record<string, string> | undefined,
  altTitles?: Array<Record<string, string>>,
): string | null {
  const priority = ['es-la', 'es', 'en', 'ja-ro'];

  if (titleMap) {
    for (const lang of priority) {
      const value = titleMap[lang]?.trim();
      if (value) {
        return value;
      }
    }
    const first = Object.values(titleMap).find((val) => val.trim().length > 0);
    if (first) {
      return first.trim();
    }
  }

  if (altTitles) {
    for (const lang of priority) {
      for (const alt of altTitles) {
        const value = alt[lang]?.trim();
        if (value) {
          return value;
        }
      }
    }
  }

  return null;
}

export function parseMangaDexSearchJson(jsonText: string): MangaSearchResult[] {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(jsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(
      `Failed to parse MangaDex search JSON: ${detail}`,
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const parsed = rawMangaSearchResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new UpstreamError(
      'Unexpected MangaDex search JSON payload',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const results: MangaSearchResult[] = [];
  for (const item of parsed.data.data) {
    const title = pickLocalizedTitle(item.attributes.title, item.attributes.altTitles);
    if (!title) {
      continue;
    }

    const coverRel = item.relationships?.find((rel) => rel.type === 'cover_art');
    const fileName =
      coverRel && typeof coverRel.attributes?.fileName === 'string'
        ? coverRel.attributes.fileName.trim()
        : '';
    if (!fileName) {
      continue;
    }

    const coverUrl = normalizeHttpUrl(
      `https://uploads.mangadex.org/covers/${item.id}/${fileName}.256.jpg`,
      'https://uploads.mangadex.org',
    );
    if (!coverUrl) {
      continue;
    }

    const result = mangaSearchResultSchema.safeParse({
      slug: item.id,
      title,
      coverUrl,
      provider: 'mangadex',
      type: 'Manga',
    });
    if (result.success) {
      results.push(result.data);
    }
  }

  return results;
}

export function parseMangaDexFeedItems(items: unknown[]): MangaChapter[] {
  const chapters: MangaChapter[] = [];

  for (const entry of items) {
    const parsed = rawFeedItemSchema.safeParse(entry);
    if (!parsed.success) {
      continue;
    }

    const { id, attributes } = parsed.data;
    if (attributes.externalUrl) {
      continue;
    }

    const pages = attributes.pages ?? 0;
    if (pages <= 0) {
      continue;
    }

    const rawChapter = attributes.chapter?.trim();
    if (!rawChapter) {
      continue;
    }

    const num = Number(rawChapter);
    if (!Number.isFinite(num) || num < 0) {
      continue;
    }

    const language = (attributes.translatedLanguage ?? 'es-la').trim().toLowerCase();
    const title = attributes.title?.trim() || undefined;
    const candidate = mangaChapterSchema.safeParse({
      id,
      number: num,
      title,
      language,
      volume: attributes.volume ?? null,
      pages,
    });
    if (candidate.success) {
      chapters.push(candidate.data);
    }
  }

  return chapters;
}

export function deduplicateMangaDexChapters(
  chapters: MangaChapter[],
  preferredLanguages: readonly string[],
): MangaChapter[] {
  const langRank = (lang: string): number => {
    const idx = preferredLanguages.indexOf(lang.toLowerCase());
    if (idx !== -1) {
      return idx;
    }
    const fallbackOrder = ['es-la', 'es', 'en'];
    const fbIdx = fallbackOrder.indexOf(lang.toLowerCase());
    return fbIdx !== -1 ? preferredLanguages.length + fbIdx : 99;
  };

  const bestByNumber = new Map<number, MangaChapter>();

  for (const chapter of chapters) {
    const existing = bestByNumber.get(chapter.number);
    if (!existing) {
      bestByNumber.set(chapter.number, chapter);
      continue;
    }

    const curRank = langRank(chapter.language);
    const existingRank = langRank(existing.language);

    if (curRank < existingRank) {
      bestByNumber.set(chapter.number, chapter);
      continue;
    }

    if (curRank === existingRank && (chapter.pages ?? 0) > (existing.pages ?? 0)) {
      bestByNumber.set(chapter.number, chapter);
    }
  }

  return Array.from(bestByNumber.values()).sort((a, b) => a.number - b.number);
}

export function parseMangaDexAtHomeJson(jsonText: string): MangaPage[] {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(jsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(
      `Failed to parse MangaDex at-home JSON: ${detail}`,
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const parsed = rawAtHomeResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new UpstreamError(
      'Unexpected MangaDex at-home JSON payload',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const baseUrl = parsed.data.baseUrl.replace(/\/+$/, '');
  const { hash, data, dataSaver } = parsed.data.chapter;
  const useData = Array.isArray(data) && data.length > 0;
  const mode = useData ? 'data' : 'data-saver';
  const files = useData ? data : (dataSaver ?? []);

  if (files.length === 0) {
    throw new UpstreamError(
      'MangaDex chapter returned no image pages',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const pages: MangaPage[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const filename = files[i]?.trim();
    if (!filename) {
      continue;
    }

    const url = normalizeHttpUrl(`${baseUrl}/${mode}/${hash}/${filename}`, baseUrl);
    if (!url) {
      continue;
    }

    const page = mangaPageSchema.safeParse({
      index: pages.length + 1,
      url,
      requiresProxy: false,
    });
    if (page.success) {
      pages.push(page.data);
    }
  }

  return pages;
}

export class MangaDexProvider implements MangaProvider {
  public readonly id = 'mangadex';
  public readonly name = 'MangaDex';
  public readonly languages = ['es-la', 'es', 'en'] as const;
  public readonly status = 'ok' as const;
  public readonly probeUrl: string;
  public readonly allowedImageHosts = MANGADEX_ALLOWED_IMAGE_HOSTS;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: FetchLike;

  constructor(options: MangaDexProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://api.mangadex.org').replace(/\/+$/, '');
    this.probeUrl = `${this.baseUrl}/ping`;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchImpl = options.fetchImpl;
  }

  private async fetchJsonText(url: string, signal?: AbortSignal): Promise<string> {
    const customFetch: FetchLike = (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('User-Agent', MANGADEX_USER_AGENT);
      headers.set('Accept', 'application/json');
      const fn = this.fetchImpl ?? fetch;
      return fn(input, { ...init, headers });
    };

    return fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: customFetch,
    });
  }

  async search(query: string, signal?: AbortSignal): Promise<MangaSearchResult[]> {
    const params = new URLSearchParams();
    params.set('title', query);
    params.set('limit', '20');
    params.append('includes[]', 'cover_art');
    params.set('order[relevance]', 'desc');
    params.append('contentRating[]', 'safe');
    params.append('contentRating[]', 'suggestive');
    params.append('contentRating[]', 'erotica');

    const jsonText = await this.fetchJsonText(
      `${this.baseUrl}/manga?${params.toString()}`,
      signal,
    );
    return parseMangaDexSearchJson(jsonText);
  }

  async getChapters(
    slug: string,
    options: MangaChaptersOptions = {},
    signal?: AbortSignal,
  ): Promise<MangaChapter[]> {
    const mangaId = validateMangaDexUuid(slug, 'manga ID');
    const requestedLanguages = options.languages
      ?.map((lang) => lang.trim().toLowerCase())
      .filter((lang) => lang.length > 0);
    const preferredLanguages =
      requestedLanguages && requestedLanguages.length > 0
        ? requestedLanguages
        : ['es-la', 'es'];

    const collected: MangaChapter[] = [];

    for (let page = 0; page < FEED_MAX_PAGES; page += 1) {
      const offset = page * FEED_LIMIT;
      const params = new URLSearchParams();
      params.set('limit', String(FEED_LIMIT));
      params.set('offset', String(offset));
      params.set('order[chapter]', 'asc');
      params.set('includeExternalUrl', '0');
      params.append('contentRating[]', 'safe');
      params.append('contentRating[]', 'suggestive');
      params.append('contentRating[]', 'erotica');
      for (const lang of preferredLanguages) {
        params.append('translatedLanguage[]', lang);
      }

      const jsonText = await this.fetchJsonText(
        `${this.baseUrl}/manga/${mangaId}/feed?${params.toString()}`,
        signal,
      );

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(jsonText);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new UpstreamError(
          `Failed to parse MangaDex feed JSON: ${detail}`,
          'UPSTREAM_PARSE_ERROR',
        );
      }

      const feedParsed = rawFeedResponseSchema.safeParse(rawJson);
      if (!feedParsed.success) {
        throw new UpstreamError(
          'Unexpected MangaDex feed JSON payload',
          'UPSTREAM_PARSE_ERROR',
        );
      }

      const batch = feedParsed.data.data;
      collected.push(...parseMangaDexFeedItems(batch));

      const total = feedParsed.data.total;
      if (batch.length < FEED_LIMIT || (total !== undefined && offset + batch.length >= total)) {
        break;
      }
    }

    return deduplicateMangaDexChapters(collected, preferredLanguages);
  }

  async getPages(chapterId: string, signal?: AbortSignal): Promise<MangaPage[]> {
    const validChapterId = validateMangaDexUuid(chapterId, 'chapter ID');
    const jsonText = await this.fetchJsonText(
      `${this.baseUrl}/at-home/server/${validChapterId}`,
      signal,
    );
    return parseMangaDexAtHomeJson(jsonText);
  }
}
