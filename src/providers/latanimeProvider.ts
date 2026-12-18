import * as cheerio from 'cheerio';
import { UpstreamError } from '../errors/AppError.js';
import { fetchHtml, type FetchLike } from '../utils/http.js';
import {
  classifySourceKind,
  decodeBase64Url,
  episodeItemSchema,
  extractAnimeSlug,
  getServerPriority,
  normalizeHttpUrl,
  searchResultSchema,
  type EpisodeItem,
  type SearchResult,
  type SourceKind,
  type SourceLanguage,
  type SourceProvider,
  type VideoSource,
  videoSourceSchema,
} from './types.js';

export interface LatAnimeProviderOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

const KIND_ORDER: Record<SourceKind, number> = {
  hls: 0,
  mp4: 1,
  embed: 2,
};

const DUB_SLUG_RE = /(?:^|-)latino(?:$|-)|(?:^|-)castellano(?:$|-)|(?:^|-)dub(?:$|-)/i;
const DUB_LABEL_RE = /\blatino\b|\bcastellano\b|español\s+latino|\bdoblado\b/i;
const GENERIC_HEADING_RE = /^(?:sinopsis|a continuación|sugerencias|comentarios)$/i;

export function parseLatAnimeSearchHtml(
  html: string,
  baseUrl: string,
): SearchResult[] {
  const $ = cheerio.load(html);
  const results: SearchResult[] = [];
  const seen = new Set<string>();

  $('a[href*="/anime/"]').each((_idx, el) => {
    const link = $(el);
    const card = link.find('.series').first();
    const scope = card.length > 0 ? card : link;
    const title = scope.find('.seriedetails h3, h3').first().text().trim();
    if (!title) {
      return;
    }

    const href = link.attr('href');
    const slug = extractAnimeSlug(href);
    const type =
      scope.find('.seriedetails span.opacity-75, span.opacity-75').first().text().trim() ||
      'Anime';
    const imgEl = scope.find('.serieimg img, img').first();
    const rawCover = imgEl.attr('src') ?? imgEl.attr('data-src');
    const coverUrl = normalizeHttpUrl(rawCover, baseUrl);

    if (!slug || !coverUrl || seen.has(slug)) {
      return;
    }

    const parsed = searchResultSchema.safeParse({
      slug,
      title,
      type,
      coverUrl,
      provider: 'latanime',
    });

    if (parsed.success) {
      seen.add(slug);
      results.push(parsed.data);
    }
  });

  return results;
}

export function parseLatAnimeEpisodesHtml(
  html: string,
  slug: string,
  baseUrl: string,
): EpisodeItem[] {
  const $ = cheerio.load(html);
  const slugLower = slug.toLowerCase();
  const slugMatches = new Map<number, EpisodeItem>();
  const fallbackMatches = new Map<number, EpisodeItem>();

  $('a[href*="/ver/"]').each((_idx, el) => {
    const href = $(el).attr('href');
    if (!href) {
      return;
    }

    const epMatch = href.match(/-episodio-(\d+(?:\.\d+)?)(?:[/?#]|$)/i);
    if (!epMatch?.[1]) {
      return;
    }

    const number = Number(epMatch[1]);
    if (!Number.isFinite(number) || number < 0) {
      return;
    }

    const url = normalizeHttpUrl(href, baseUrl);
    if (!url) {
      return;
    }

    const parsed = episodeItemSchema.safeParse({ number, url });
    if (!parsed.success) {
      return;
    }

    const targetMap = href.toLowerCase().includes(`/ver/${slugLower}-episodio-`)
      ? slugMatches
      : fallbackMatches;

    if (!targetMap.has(parsed.data.number)) {
      targetMap.set(parsed.data.number, parsed.data);
    }
  });

  const chosen = slugMatches.size > 0 ? slugMatches : fallbackMatches;
  if (chosen.size === 0) {
    throw new UpstreamError(
      'Could not find episodes in LatAnime page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  return Array.from(chosen.values()).sort((a, b) => a.number - b.number);
}

/**
 * Detects whether a LatAnime episode/series is dubbed (Latino/Castellano) using only
 * content-scoped metadata (never scanning global nav/footer where both words always appear).
 */
export function detectLatAnimeLanguage(slug: string, html: string): SourceLanguage {
  if (DUB_SLUG_RE.test(slug)) {
    return 'DUB';
  }

  const $ = cheerio.load(html);

  const rawTitle = $('title').first().text().trim();
  const titlePrefix = rawTitle.split(/[—|]/)[0]?.trim() ?? '';
  if (titlePrefix && DUB_LABEL_RE.test(titlePrefix)) {
    return 'DUB';
  }

  let foundDubHeading = false;
  $('h1, h2').each((_idx, el) => {
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (!text || GENERIC_HEADING_RE.test(text)) {
      return;
    }
    if (DUB_LABEL_RE.test(text)) {
      foundDubHeading = true;
      return false;
    }
  });
  if (foundDubHeading) {
    return 'DUB';
  }

  let foundDubBadge = false;
  $('.cap-info, .seriedetails, .badge').each((_idx, el) => {
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (text && DUB_LABEL_RE.test(text)) {
      foundDubBadge = true;
      return false;
    }
  });

  return foundDubBadge ? 'DUB' : 'SUB';
}

export function parseLatAnimeSourcesHtml(
  html: string,
  slug: string,
  baseUrl: string,
): VideoSource[] {
  const $ = cheerio.load(html);
  const playerEls = $('a.play-video[data-player], [data-player]');
  if (playerEls.length === 0) {
    throw new UpstreamError(
      'Could not find video players in LatAnime page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const pageLanguage = detectLatAnimeLanguage(slug, html);
  const sources: VideoSource[] = [];
  const seen = new Set<string>();

  playerEls.each((_idx, el) => {
    const node = $(el);
    const rawPlayer = node.attr('data-player')?.trim();
    if (!rawPlayer) {
      return;
    }

    const decodedUrl =
      /^https?:\/\/|^\/\//i.test(rawPlayer)
        ? normalizeHttpUrl(rawPlayer, baseUrl)
        : decodeBase64Url(rawPlayer, baseUrl);
    if (!decodedUrl) {
      return;
    }

    const server = node.text().replace(/\s+/g, ' ').trim() || 'unknown';
    const buttonLangAttr = node.attr('data-lang') ?? node.attr('data-audio') ?? '';
    const language: SourceLanguage =
      DUB_LABEL_RE.test(server) || DUB_LABEL_RE.test(buttonLangAttr)
        ? 'DUB'
        : pageLanguage;

    const dedupeKey = `${language}:${decodedUrl}`;
    if (seen.has(dedupeKey)) {
      return;
    }

    const candidate = videoSourceSchema.safeParse({
      server,
      kind: classifySourceKind(decodedUrl),
      url: decodedUrl,
      language,
      priority: getServerPriority(server),
    });

    if (candidate.success) {
      seen.add(dedupeKey);
      sources.push(candidate.data);
    }
  });

  return sources.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    if (a.kind !== b.kind) {
      return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    }
    if (a.language !== b.language) {
      return a.language === 'SUB' ? -1 : 1;
    }
    return a.server.localeCompare(b.server);
  });
}

export class LatAnimeProvider implements SourceProvider {
  public readonly id = 'latanime';
  public readonly name = 'LatAnime';
  public readonly languages = ['SUB', 'DUB'] as const;
  public readonly supportsDonghua = false;
  public readonly status = 'ok' as const;
  public readonly probeUrl: string;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: FetchLike;

  constructor(options: LatAnimeProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://latanime.org').replace(/\/+$/, '');
    this.probeUrl = this.baseUrl;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchImpl = options.fetchImpl;
  }

  async search(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
    const url = `${this.baseUrl}/buscar?q=${encodeURIComponent(query)}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseLatAnimeSearchHtml(html, this.baseUrl);
  }

  async getEpisodes(slug: string, signal?: AbortSignal): Promise<EpisodeItem[]> {
    const url = `${this.baseUrl}/anime/${encodeURIComponent(slug)}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseLatAnimeEpisodesHtml(html, slug, this.baseUrl);
  }

  async getSources(
    slug: string,
    episode: number,
    signal?: AbortSignal,
  ): Promise<VideoSource[]> {
    const url = `${this.baseUrl}/ver/${encodeURIComponent(slug)}-episodio-${episode}`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseLatAnimeSourcesHtml(html, slug, this.baseUrl);
  }
}
