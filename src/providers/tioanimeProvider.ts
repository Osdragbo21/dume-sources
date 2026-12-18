import * as cheerio from 'cheerio';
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

export interface TioAnimeProviderOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export function parseTioAnimeSearchHtml(
  html: string,
  baseUrl: string,
): SearchResult[] {
  const $ = cheerio.load(html);
  const results: SearchResult[] = [];
  const seen = new Set<string>();

  $('ul.animes li article.anime').each((_idx, el) => {
    const card = $(el);
    const href = card.find('a').first().attr('href');
    const slug = extractAnimeSlug(href);
    const title = card.find('h3.title').first().text().trim();
    const type =
      card.find('.anime-type-peli, .type').first().text().trim() || 'Anime';
    const imgEl = card.find('img').first();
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
      provider: 'tioanime',
    });
    if (parsed.success) {
      seen.add(slug);
      results.push(parsed.data);
    }
  });

  return results;
}

export function parseTioAnimeEpisodesHtml(
  html: string,
  slug: string,
  baseUrl: string,
): EpisodeItem[] {
  const rawEpisodes = extractJsVarJson(html, 'episodes');
  if (!Array.isArray(rawEpisodes)) {
    throw new UpstreamError(
      'Could not find embedded "episodes" list in TioAnime page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const byNumber = new Map<number, EpisodeItem>();

  for (const entry of rawEpisodes) {
    const num = typeof entry === 'number' ? entry : Number(entry);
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

export function parseTioAnimeSourcesHtml(
  html: string,
  baseUrl: string,
): VideoSource[] {
  const rawVideos = extractJsVarJson(html, 'videos');
  if (!Array.isArray(rawVideos)) {
    throw new UpstreamError(
      'Could not find embedded "videos" list in TioAnime page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const sources: VideoSource[] = [];
  const seen = new Set<string>();

  for (const entry of rawVideos) {
    if (!Array.isArray(entry) || entry.length < 2) {
      continue;
    }

    const rawServer = typeof entry[0] === 'string' ? entry[0].trim() : '';
    const rawUrl = typeof entry[1] === 'string' ? entry[1] : undefined;
    const normalizedUrl = normalizeHttpUrl(rawUrl, baseUrl);
    if (!rawServer || !normalizedUrl) {
      continue;
    }

    const language: SourceLanguage = /latino|\bdub\b/i.test(rawServer) ? 'DUB' : 'SUB';
    const dedupeKey = `${language}:${normalizedUrl}`;
    if (seen.has(dedupeKey)) {
      continue;
    }

    const candidate = videoSourceSchema.safeParse({
      server: rawServer,
      kind: classifySourceKind(normalizedUrl),
      url: normalizedUrl,
      language,
      priority: getServerPriority(rawServer),
    });

    if (candidate.success) {
      seen.add(dedupeKey);
      sources.push(candidate.data);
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

export class TioAnimeProvider implements SourceProvider {
  public readonly id = 'tioanime';
  public readonly name = 'TioAnime';
  public readonly languages = ['SUB'] as const;
  public readonly supportsDonghua = false;
  public readonly status = 'ok' as const;
  public readonly probeUrl: string;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: FetchLike;

  constructor(options: TioAnimeProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://tioanime.com').replace(/\/+$/, '');
    this.probeUrl = this.baseUrl;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchImpl = options.fetchImpl;
  }

  async search(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
    const url = `${this.baseUrl}/directorio?q=${encodeURIComponent(query)}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseTioAnimeSearchHtml(html, this.baseUrl);
  }

  async getEpisodes(slug: string, signal?: AbortSignal): Promise<EpisodeItem[]> {
    const url = `${this.baseUrl}/anime/${encodeURIComponent(slug)}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseTioAnimeEpisodesHtml(html, slug, this.baseUrl);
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
    return parseTioAnimeSourcesHtml(html, this.baseUrl);
  }
}
