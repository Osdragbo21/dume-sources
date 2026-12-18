import * as cheerio from 'cheerio';
import { z } from 'zod';
import { UpstreamError } from '../errors/AppError.js';
import { extractJsVarJson } from '../utils/extractJsVar.js';
import { fetchHtml, type FetchLike } from '../utils/http.js';
import {
  classifySourceKind,
  episodeItemSchema,
  extractAnimeSlug,
  getServerPriority,
  normalizeHttpUrl,
  searchResultSchema,
  type EpisodeItem,
  type SearchResult,
  type SourceLanguage,
  type SourceProvider,
  type VideoSource,
  videoSourceSchema,
} from './types.js';

export interface AnimeFlvProviderOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

const rawAnimeFlvVideoItemSchema = z
  .object({
    server: z.string().optional(),
    title: z.string().optional(),
    code: z.string().optional(),
    url: z.string().optional(),
  })
  .passthrough();

export function parseAnimeFlvSearchHtml(
  html: string,
  baseUrl: string,
): SearchResult[] {
  const $ = cheerio.load(html);
  const results: SearchResult[] = [];
  const seen = new Set<string>();

  $('ul.ListAnimes li article.Anime').each((_idx, el) => {
    const card = $(el);
    const href = card.find('a').first().attr('href');
    const slug = extractAnimeSlug(href);
    const title = card.find('h3.Title').first().text().trim();
    const type = card.find('span.Type').first().text().trim() || 'Anime';
    const imgEl = card.find('figure img').first();
    const rawCover = imgEl.attr('src') ?? imgEl.attr('data-src');
    const coverUrl = normalizeHttpUrl(rawCover, baseUrl);

    if (!slug || !title || !coverUrl || seen.has(slug)) {
      return;
    }

    const parsed = searchResultSchema.safeParse({
      slug,
      title,
      type,
      coverUrl,
      provider: 'animeflv',
    });
    if (parsed.success) {
      seen.add(slug);
      results.push(parsed.data);
    }
  });

  return results;
}

export function parseAnimeFlvEpisodesHtml(
  html: string,
  slug: string,
  baseUrl: string,
): EpisodeItem[] {
  const rawEpisodes = extractJsVarJson(html, 'episodes');
  if (!Array.isArray(rawEpisodes)) {
    throw new UpstreamError(
      'Could not find embedded "episodes" list in AnimeFLV page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const byNumber = new Map<number, EpisodeItem>();

  for (const entry of rawEpisodes) {
    const rawNum = Array.isArray(entry) ? entry[0] : entry;
    const num = typeof rawNum === 'number' ? rawNum : Number(rawNum);
    if (!Number.isFinite(num) || num < 0) {
      continue;
    }

    const url = normalizeHttpUrl(`/ver/${slug}-${num}`, baseUrl);
    if (!url) {
      continue;
    }

    const parsed = episodeItemSchema.safeParse({ number: num, url });
    if (parsed.success && !byNumber.has(parsed.data.number)) {
      byNumber.set(parsed.data.number, parsed.data);
    }
  }

  return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
}

export function parseAnimeFlvSourcesHtml(
  html: string,
  baseUrl: string,
): VideoSource[] {
  const rawVideos = extractJsVarJson(html, 'videos');
  if (!rawVideos || typeof rawVideos !== 'object' || Array.isArray(rawVideos)) {
    throw new UpstreamError(
      'Could not find embedded "videos" object in AnimeFLV page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const sources: VideoSource[] = [];
  const seen = new Set<string>();

  for (const [bucketKey, bucketItems] of Object.entries(rawVideos as Record<string, unknown>)) {
    const language = mapLanguageBucket(bucketKey);
    if (!language || !Array.isArray(bucketItems)) {
      continue;
    }

    for (const rawItem of bucketItems) {
      const itemParsed = rawAnimeFlvVideoItemSchema.safeParse(rawItem);
      if (!itemParsed.success) {
        continue;
      }

      const { server: rawServer, title, code, url: rawUrlField } = itemParsed.data;
      const rawUrl = code ?? rawUrlField;
      const normalizedUrl = normalizeHttpUrl(rawUrl, baseUrl);
      if (!normalizedUrl) {
        continue;
      }

      const serverName = (title || rawServer || 'unknown').trim();
      const priorityKey = (rawServer || title || 'unknown').trim();
      const dedupeKey = `${language}:${normalizedUrl}`;
      if (seen.has(dedupeKey)) {
        continue;
      }

      const candidate = videoSourceSchema.safeParse({
        server: serverName,
        kind: classifySourceKind(normalizedUrl),
        url: normalizedUrl,
        language,
        priority: getServerPriority(priorityKey),
      });

      if (candidate.success) {
        seen.add(dedupeKey);
        sources.push(candidate.data);
      }
    }
  }

  return sources.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    if (a.language !== b.language) {
      return a.language === 'SUB' ? -1 : 1;
    }
    return a.server.localeCompare(b.server);
  });
}

function mapLanguageBucket(bucketKey: string): SourceLanguage | null {
  const normalized = bucketKey.trim().toUpperCase();
  if (normalized === 'SUB') {
    return 'SUB';
  }
  if (normalized === 'LAT' || normalized === 'DUB') {
    return 'DUB';
  }
  return null;
}

export class AnimeFlvProvider implements SourceProvider {
  public readonly id = 'animeflv';
  public readonly name = 'AnimeFLV';
  public readonly languages = ['SUB'] as const;
  public readonly supportsDonghua = false;
  public readonly status = 'ok' as const;
  public readonly probeUrl: string;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: FetchLike;

  constructor(options: AnimeFlvProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://www3.animeflv.net').replace(/\/+$/, '');
    this.probeUrl = this.baseUrl;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchImpl = options.fetchImpl;
  }

  async search(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
    const url = `${this.baseUrl}/browse?q=${encodeURIComponent(query)}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseAnimeFlvSearchHtml(html, this.baseUrl);
  }

  async getEpisodes(slug: string, signal?: AbortSignal): Promise<EpisodeItem[]> {
    const url = `${this.baseUrl}/anime/${encodeURIComponent(slug)}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseAnimeFlvEpisodesHtml(html, slug, this.baseUrl);
  }

  async getSources(
    slug: string,
    episode: number,
    signal?: AbortSignal,
  ): Promise<VideoSource[]> {
    const url = `${this.baseUrl}/ver/${encodeURIComponent(slug)}-${episode}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseAnimeFlvSourcesHtml(html, this.baseUrl);
  }
}
