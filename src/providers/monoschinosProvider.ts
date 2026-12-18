import * as cheerio from 'cheerio';
import { z } from 'zod';
import { NotFoundError, UpstreamError } from '../errors/AppError.js';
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

export interface MonosChinosProviderOptions {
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

const rawMonosChinosPaginationSchema = z.object({
  eps: z.array(
    z.object({
      num: z.union([z.number(), z.string()]),
    }),
  ),
});

export function stripMonosChinosWatchSuffix(slug: string): string {
  return slug.replace(/-sub-espanol$/i, '').trim() || slug;
}

/**
 * Upgrades http:// embed URLs (e.g. http://ok.ru/videoembed/...) to https://
 * to avoid Mixed Content blocks inside Dume's HTTPS iframe.
 */
export function upgradeHttpToHttps(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:') {
      parsed.protocol = 'https:';
      return parsed.toString();
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

export function parseMonosChinosSearchHtml(
  html: string,
  baseUrl: string,
): SearchResult[] {
  const $ = cheerio.load(html);
  const results: SearchResult[] = [];
  const seen = new Set<string>();

  const cards = $('a.card-wrap[href*="/anime/"]');
  const selection = cards.length > 0 ? cards : $('a[href*="/anime/"]');

  selection.each((_idx, el) => {
    const card = $(el);
    const href = card.attr('href');
    const slug = extractAnimeSlug(href);
    const imgEl = card.find('img').first();
    const title =
      card.find('h3.card-title, h3').first().text().trim() ||
      imgEl.attr('alt')?.trim() ||
      '';
    if (!slug || !title || seen.has(slug)) {
      return;
    }

    const type = card.find('.uppercase').first().text().trim() || 'Anime';
    // Prioritize data-src over src because MonosChinos uses /img/anime.png as lazy placeholder in src.
    const rawCover = imgEl.attr('data-src') ?? imgEl.attr('src');
    const coverUrl = normalizeHttpUrl(rawCover, baseUrl);
    if (!coverUrl) {
      return;
    }

    const parsed = searchResultSchema.safeParse({
      slug,
      title,
      type,
      coverUrl,
      provider: 'monoschinos',
    });

    if (parsed.success) {
      seen.add(slug);
      results.push(parsed.data);
    }
  });

  return results;
}

export function extractMonosChinosWatchSlug(html: string): string | null {
  const $ = cheerio.load(html);
  let resolved: string | null = null;

  $('a[href*="/ver/"]').each((_idx, el) => {
    const href = $(el).attr('href');
    if (!href) {
      return;
    }
    const match = href.match(/\/ver\/([^/?#]+)-episodio-\d+(?:\.\d+)?(?:[/?#]|$)/i);
    if (match?.[1]) {
      resolved = match[1].trim();
      return false;
    }
  });

  return resolved;
}

export function extractMonosChinosAnimeMeta(
  html: string,
  slug: string,
  baseUrl: string,
): { ajaxUrl: string; watchSlug: string } {
  const $ = cheerio.load(html);
  const rawAjax = $('section.caplist').first().attr('data-ajax');
  const ajaxUrl = normalizeHttpUrl(rawAjax, baseUrl);

  if (!ajaxUrl) {
    throw new UpstreamError(
      'Could not find data-ajax episodes URL in MonosChinos page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  let baseOrigin: string;
  let ajaxOrigin: string;
  try {
    baseOrigin = new URL(baseUrl).origin;
    ajaxOrigin = new URL(ajaxUrl).origin;
  } catch {
    throw new UpstreamError(
      'Invalid MonosChinos data-ajax URL',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  if (ajaxOrigin !== baseOrigin) {
    throw new UpstreamError(
      'MonosChinos data-ajax URL points to an untrusted origin',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const watchSlug =
    extractMonosChinosWatchSlug(html) ?? stripMonosChinosWatchSuffix(slug);

  return { ajaxUrl, watchSlug };
}

export function parseMonosChinosEpisodesJson(
  jsonText: string,
  watchSlug: string,
  baseUrl: string,
): EpisodeItem[] {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(jsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(
      `Failed to parse MonosChinos episodes JSON: ${detail}`,
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const parsed = rawMonosChinosPaginationSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new UpstreamError(
      'Unexpected MonosChinos episodes JSON payload',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const byNumber = new Map<number, EpisodeItem>();

  for (const entry of parsed.data.eps) {
    const num = typeof entry.num === 'number' ? entry.num : Number(entry.num);
    if (!Number.isFinite(num) || num < 0) {
      continue;
    }

    const url = normalizeHttpUrl(`/ver/${watchSlug}-episodio-${num}`, baseUrl);
    if (!url) {
      continue;
    }

    const ep = episodeItemSchema.safeParse({ number: num, url });
    if (ep.success && !byNumber.has(ep.data.number)) {
      byNumber.set(ep.data.number, ep.data);
    }
  }

  if (byNumber.size === 0) {
    throw new UpstreamError(
      'MonosChinos episodes list was empty',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
}

export function detectMonosChinosLanguage(slug: string, html: string): SourceLanguage {
  if (DUB_SLUG_RE.test(slug)) {
    return 'DUB';
  }

  const $ = cheerio.load(html);
  const rawTitle = $('title').first().text().trim();
  const titlePrefix = rawTitle.split(/[-—|]/)[0]?.trim() ?? '';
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

  return foundDubHeading ? 'DUB' : 'SUB';
}

export function parseMonosChinosSourcesHtml(
  html: string,
  slug: string,
  baseUrl: string,
): VideoSource[] {
  const $ = cheerio.load(html);
  const playerEls = $(
    'button.play-video[data-player], a.play-video[data-player], [data-player]',
  );

  if (playerEls.length === 0) {
    throw new UpstreamError(
      'Could not find video players in MonosChinos page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const pageLanguage = detectMonosChinosLanguage(slug, html);
  const sources: VideoSource[] = [];
  const seen = new Set<string>();

  playerEls.each((_idx, el) => {
    const node = $(el);
    const rawPlayer = node.attr('data-player')?.trim();
    if (!rawPlayer) {
      return;
    }

    const decodedUrl = /^https?:\/\/|^\/\//i.test(rawPlayer)
      ? normalizeHttpUrl(rawPlayer, baseUrl)
      : decodeBase64Url(rawPlayer, baseUrl);
    if (!decodedUrl) {
      return;
    }

    const httpsUrl = upgradeHttpToHttps(decodedUrl);
    const server = node.text().replace(/\s+/g, ' ').trim() || 'unknown';
    const buttonLangAttr = node.attr('data-lang') ?? node.attr('data-audio') ?? '';
    const language: SourceLanguage =
      DUB_LABEL_RE.test(server) || DUB_LABEL_RE.test(buttonLangAttr)
        ? 'DUB'
        : pageLanguage;

    const dedupeKey = `${language}:${httpsUrl}`;
    if (seen.has(dedupeKey)) {
      return;
    }

    const candidate = videoSourceSchema.safeParse({
      server,
      kind: classifySourceKind(httpsUrl),
      url: httpsUrl,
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

export class MonosChinosProvider implements SourceProvider {
  public readonly id = 'monoschinos';
  public readonly name = 'MonosChinos';
  public readonly languages = ['SUB'] as const;
  public readonly supportsDonghua = false;
  public readonly status = 'ok' as const;
  public readonly probeUrl: string;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: FetchLike;

  constructor(options: MonosChinosProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://monoschinos.st').replace(/\/+$/, '');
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
    return parseMonosChinosSearchHtml(html, this.baseUrl);
  }

  async getEpisodes(slug: string, signal?: AbortSignal): Promise<EpisodeItem[]> {
    const animeUrl = `${this.baseUrl}/anime/${encodeURIComponent(slug)}`;
    const animeHtml = await fetchHtml(animeUrl, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });

    const { ajaxUrl, watchSlug } = extractMonosChinosAnimeMeta(
      animeHtml,
      slug,
      this.baseUrl,
    );

    const ajaxJsonText = await fetchHtml(ajaxUrl, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });

    return parseMonosChinosEpisodesJson(ajaxJsonText, watchSlug, this.baseUrl);
  }

  async getSources(
    slug: string,
    episode: number,
    signal?: AbortSignal,
  ): Promise<VideoSource[]> {
    const triedSlugs = new Set<string>();
    const primaryWatchSlug = stripMonosChinosWatchSuffix(slug);

    const fetchEpisodePage = async (watchSlug: string): Promise<string> => {
      triedSlugs.add(watchSlug);
      const url = `${this.baseUrl}/ver/${encodeURIComponent(watchSlug)}-episodio-${episode}`;
      return fetchHtml(url, {
        timeoutMs: this.timeoutMs,
        signal,
        fetchImpl: this.fetchImpl,
      });
    };

    let html: string;
    try {
      html = await fetchEpisodePage(primaryWatchSlug);
    } catch (error) {
      if (!(error instanceof NotFoundError)) {
        throw error;
      }

      if (!triedSlugs.has(slug)) {
        try {
          html = await fetchEpisodePage(slug);
          return parseMonosChinosSourcesHtml(html, slug, this.baseUrl);
        } catch (secondError) {
          if (!(secondError instanceof NotFoundError)) {
            throw secondError;
          }
        }
      }

      // Final fallback: inspect /anime/:slug to discover the exact /ver/<prefix>-episodio-... slug.
      const animeUrl = `${this.baseUrl}/anime/${encodeURIComponent(slug)}`;
      const animeHtml = await fetchHtml(animeUrl, {
        timeoutMs: this.timeoutMs,
        signal,
        fetchImpl: this.fetchImpl,
      });
      const discoveredSlug = extractMonosChinosWatchSlug(animeHtml);
      if (!discoveredSlug || triedSlugs.has(discoveredSlug)) {
        throw error;
      }

      html = await fetchEpisodePage(discoveredSlug);
    }

    return parseMonosChinosSourcesHtml(html, slug, this.baseUrl);
  }
}
