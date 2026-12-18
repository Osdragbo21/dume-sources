import * as cheerio from 'cheerio';
import { z } from 'zod';
import { UpstreamError } from '../errors/AppError.js';
import { extractJsVarJson } from '../utils/extractJsVar.js';
import {
  extractCookieHeader,
  fetchHtml,
  fetchResponse,
  type FetchLike,
} from '../utils/http.js';
import {
  classifySourceKind,
  decodeBase64Url,
  episodeItemSchema,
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

export interface JkAnimeProviderOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

const RESERVED_JK_SEGMENTS = new Set([
  'buscar',
  'directorio',
  'letra',
  'ajax',
  'jkplayer',
  'horario',
  'top',
  'calendario',
  'assets',
]);

const DOWNLOAD_ONLY_SERVERS = new Set(['mediafire', '1fichier']);

const KIND_ORDER: Record<SourceKind, number> = {
  hls: 0,
  mp4: 1,
  embed: 2,
};

const rawJkServerItemSchema = z
  .object({
    remote: z.string(),
    server: z.string(),
    lang: z.union([z.number(), z.string()]).optional(),
  })
  .passthrough();

const rawJkEpisodesPageSchema = z.object({
  last_page: z.coerce.number().int().positive().optional(),
  per_page: z.coerce.number().int().positive().optional(),
  total: z.coerce.number().int().nonnegative().optional(),
  data: z.array(
    z.object({
      number: z.union([z.number(), z.string()]),
    }),
  ),
});

export function extractJkAnimeSlug(
  href: string | undefined | null,
  baseUrl: string,
): string | null {
  if (!href) {
    return null;
  }
  try {
    const parsed = new URL(href.trim(), baseUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const first = segments[0]?.trim().toLowerCase();
    if (!first || RESERVED_JK_SEGMENTS.has(first)) {
      return null;
    }
    return first;
  } catch {
    return null;
  }
}

export function parseJkAnimeSearchHtml(
  html: string,
  baseUrl: string,
): SearchResult[] {
  const $ = cheerio.load(html);
  const results: SearchResult[] = [];
  const seen = new Set<string>();

  $('.anime__item').each((_idx, el) => {
    const card = $(el);
    const titleAnchor = card.find('.anime__item__text h5 a').first();
    const fallbackAnchor = card.find('a[href]').first();
    const href = titleAnchor.attr('href') ?? fallbackAnchor.attr('href');
    const slug = extractJkAnimeSlug(href, baseUrl);
    const title = titleAnchor.text().trim() || fallbackAnchor.attr('title')?.trim() || '';
    const type = card.find('.anime__item__text ul li.anime').first().text().trim() || 'Serie';

    const picEl = card.find('.anime__item__pic').first();
    const styleAttr = picEl.attr('style') ?? '';
    const styleUrlMatch = styleAttr.match(/url\(["']?([^"')]+)["']?\)/i);
    const rawCover =
      picEl.attr('data-setbg') ??
      styleUrlMatch?.[1] ??
      card.find('img').first().attr('src');
    const coverUrl = normalizeHttpUrl(rawCover, baseUrl);

    if (!slug || !title || !coverUrl || seen.has(slug)) {
      return;
    }

    const parsed = searchResultSchema.safeParse({
      slug,
      title,
      type,
      coverUrl,
      provider: 'jkanime',
    });

    if (parsed.success) {
      seen.add(slug);
      results.push(parsed.data);
    }
  });

  return results;
}

export function extractJkAnimePageMeta(html: string): {
  animeId: string;
  csrfToken: string;
} {
  const $ = cheerio.load(html);
  const attrId = $('#guardar-anime').attr('data-anime')?.trim();
  const regexId = html.match(/ajax\/episodes\/(\d+)\//i)?.[1];
  const animeId = attrId || regexId || '';

  if (!animeId || !/^\d+$/.test(animeId)) {
    throw new UpstreamError(
      'Could not find anime ID in JkAnime page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const csrfToken = $('meta[name="csrf-token"]').attr('content')?.trim() ?? '';
  return { animeId, csrfToken };
}

export function parseJkAnimeEpisodesPage(
  jsonText: string,
  slug: string,
  baseUrl: string,
): { episodes: EpisodeItem[]; lastPage: number } {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(jsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(
      `Failed to parse JkAnime episodes JSON: ${detail}`,
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const parsed = rawJkEpisodesPageSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new UpstreamError(
      'Unexpected JkAnime episodes JSON payload',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  const { data, last_page, total, per_page } = parsed.data;
  const computedLastPage =
    last_page ?? (total !== undefined && per_page ? Math.max(1, Math.ceil(total / per_page)) : 1);

  const episodes: EpisodeItem[] = [];
  for (const item of data) {
    const num = typeof item.number === 'number' ? item.number : Number(item.number);
    if (!Number.isFinite(num) || num < 0) {
      continue;
    }

    const url = normalizeHttpUrl(`/${slug}/${num}/`, baseUrl);
    if (!url) {
      continue;
    }

    const ep = episodeItemSchema.safeParse({ number: num, url });
    if (ep.success) {
      episodes.push(ep.data);
    }
  }

  return { episodes, lastPage: computedLastPage };
}

export function extractJkPlayerM3u8(
  playerHtml: string,
  baseUrl: string,
): string | null {
  const unescaped = playerHtml.replace(/\\\//g, '/');
  const match = unescaped.match(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/i);
  if (!match?.[0]) {
    return null;
  }
  return normalizeHttpUrl(match[0], baseUrl);
}

export interface JkPlayerDescriptor {
  server: string;
  url: string;
  language: SourceLanguage;
  resolveHls: boolean;
}

export function parseJkAnimeSourcesHtml(
  html: string,
  baseUrl: string,
): { embedSources: VideoSource[]; jkPlayers: JkPlayerDescriptor[] } {
  const $ = cheerio.load(html);

  const langMap = new Map<string, SourceLanguage>();
  $('#deflang option').each((_idx, el) => {
    const val = $(el).attr('value')?.trim();
    const label = $(el).text().trim();
    if (!val) {
      return;
    }
    const language: SourceLanguage = /latino|castellano|\bdub\b/i.test(label)
      ? 'DUB'
      : 'SUB';
    langMap.set(val, language);
  });

  const embedSources: VideoSource[] = [];
  const rawServers = extractJsVarJson(html, 'servers');
  if (Array.isArray(rawServers)) {
    for (const entry of rawServers) {
      const parsedItem = rawJkServerItemSchema.safeParse(entry);
      if (!parsedItem.success) {
        continue;
      }

      const server = parsedItem.data.server.trim();
      if (!server || DOWNLOAD_ONLY_SERVERS.has(server.toLowerCase())) {
        continue;
      }

      const decodedUrl = decodeBase64Url(parsedItem.data.remote, baseUrl);
      if (!decodedUrl) {
        continue;
      }

      const langKey =
        parsedItem.data.lang !== undefined ? String(parsedItem.data.lang).trim() : '1';
      const language = langMap.get(langKey) ?? 'SUB';

      const validated = videoSourceSchema.safeParse({
        server,
        kind: classifySourceKind(decodedUrl),
        url: decodedUrl,
        language,
        priority: getServerPriority(server),
      });
      if (validated.success) {
        embedSources.push(validated.data);
      }
    }
  }

  const buttonMeta = new Map<string, { server: string; language: SourceLanguage }>();
  $('.bg-servers a.servers[data-id]').each((_idx, el) => {
    const btn = $(el);
    const id = btn.attr('data-id')?.trim();
    const server = btn.text().replace(/\s+/g, ' ').trim();
    if (!id || !server) {
      return;
    }

    const classAttr = btn.attr('class') ?? '';
    const langMatch = classAttr.match(/\blg_(\d+)\b/);
    const langKey = langMatch?.[1] ?? '1';
    const language = langMap.get(langKey) ?? 'SUB';
    buttonMeta.set(id, { server, language });
  });

  const jkPlayers: JkPlayerDescriptor[] = [];
  const videoAssignRe = /video\[(\d+)\]\s*=\s*(['"])([\s\S]*?)\2\s*;/g;
  for (const match of html.matchAll(videoAssignRe)) {
    const idx = match[1];
    const iframeHtml = match[3];
    if (!idx || !iframeHtml) {
      continue;
    }

    const srcMatch = iframeHtml.match(/src\s*=\s*["']([^"']+)["']/i);
    const normalizedUrl = normalizeHttpUrl(srcMatch?.[1], baseUrl);
    if (!normalizedUrl) {
      continue;
    }

    const meta = buttonMeta.get(idx);
    const server = meta?.server ?? `jkplayer-${idx}`;
    const language = meta?.language ?? 'SUB';
    const resolveHls = /\/jkplayer\/(?:tengu|um|umv)(?:[/?#]|$)/i.test(normalizedUrl);

    jkPlayers.push({
      server,
      url: normalizedUrl,
      language,
      resolveHls,
    });
  }

  if (embedSources.length === 0 && jkPlayers.length === 0) {
    throw new UpstreamError(
      'Could not find video servers in JkAnime page',
      'UPSTREAM_PARSE_ERROR',
    );
  }

  return { embedSources, jkPlayers };
}

export class JkAnimeProvider implements SourceProvider {
  public readonly id = 'jkanime';
  public readonly name = 'JkAnime';
  public readonly languages = ['SUB', 'DUB'] as const;
  public readonly supportsDonghua = true;
  public readonly status = 'ok' as const;
  public readonly probeUrl: string;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: FetchLike;

  constructor(options: JkAnimeProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://jkanime.net').replace(/\/+$/, '');
    this.probeUrl = this.baseUrl;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchImpl = options.fetchImpl;
  }

  async search(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
    const url = `${this.baseUrl}/buscar/${encodeURIComponent(query)}/`;
    const html = await fetchHtml(url, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });
    return parseJkAnimeSearchHtml(html, this.baseUrl);
  }

  async getEpisodes(slug: string, signal?: AbortSignal): Promise<EpisodeItem[]> {
    const encodedSlug = encodeURIComponent(slug);
    const animeUrl = `${this.baseUrl}/${encodedSlug}/`;
    const pageResp = await fetchResponse(animeUrl, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });

    const { animeId, csrfToken } = extractJkAnimePageMeta(pageResp.body);
    const cookieHeader = extractCookieHeader(pageResp.headers);

    const fetchEpisodesPage = async (page: number): Promise<{
      episodes: EpisodeItem[];
      lastPage: number;
    }> => {
      const ajaxUrl = `${this.baseUrl}/ajax/episodes/${animeId}/${page}`;
      const headers: Record<string, string> = {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: animeUrl,
        Origin: this.baseUrl,
      };
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }

      const resp = await fetchResponse(ajaxUrl, {
        method: 'POST',
        headers,
        body: `_token=${encodeURIComponent(csrfToken)}`,
        timeoutMs: this.timeoutMs,
        signal,
        fetchImpl: this.fetchImpl,
      });
      return parseJkAnimeEpisodesPage(resp.body, slug, this.baseUrl);
    };

    const firstPage = await fetchEpisodesPage(1);
    const totalPages = Math.min(firstPage.lastPage, 100);
    const byNumber = new Map<number, EpisodeItem>();
    for (const ep of firstPage.episodes) {
      if (!byNumber.has(ep.number)) {
        byNumber.set(ep.number, ep);
      }
    }

    const remainingPages: number[] = [];
    for (let page = 2; page <= totalPages; page += 1) {
      remainingPages.push(page);
    }

    const CONCURRENCY = 6;
    for (let i = 0; i < remainingPages.length; i += CONCURRENCY) {
      const batch = remainingPages.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(batch.map((page) => fetchEpisodesPage(page)));
      for (const pageResult of batchResults) {
        for (const ep of pageResult.episodes) {
          if (!byNumber.has(ep.number)) {
            byNumber.set(ep.number, ep);
          }
        }
      }
    }

    return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
  }

  async getSources(
    slug: string,
    episode: number,
    signal?: AbortSignal,
  ): Promise<VideoSource[]> {
    const episodeUrl = `${this.baseUrl}/${encodeURIComponent(slug)}/${episode}/`;
    const html = await fetchHtml(episodeUrl, {
      timeoutMs: this.timeoutMs,
      signal,
      fetchImpl: this.fetchImpl,
    });

    const { embedSources, jkPlayers } = parseJkAnimeSourcesHtml(html, this.baseUrl);
    const playerTimeoutMs = Math.min(this.timeoutMs, 5000);

    const resolvedJkSources = await Promise.all(
      jkPlayers.map(async (player): Promise<VideoSource | null> => {
        let finalUrl = player.url;

        if (player.resolveHls && !signal?.aborted) {
          try {
            const playerHtml = await fetchHtml(player.url, {
              timeoutMs: playerTimeoutMs,
              signal,
              fetchImpl: this.fetchImpl,
            });
            const m3u8Url = extractJkPlayerM3u8(playerHtml, this.baseUrl);
            if (m3u8Url) {
              finalUrl = m3u8Url;
            }
          } catch {
            if (signal?.aborted) {
              throw new Error('Client disconnected');
            }
            // Fall back cleanly to the jkplayer embed URL when HLS extraction fails.
            finalUrl = player.url;
          }
        }

        const validated = videoSourceSchema.safeParse({
          server: player.server,
          kind: classifySourceKind(finalUrl),
          url: finalUrl,
          language: player.language,
          priority: getServerPriority(player.server),
        });
        return validated.success ? validated.data : null;
      }),
    );

    const combined: VideoSource[] = [];
    const seen = new Set<string>();

    for (const source of [...resolvedJkSources, ...embedSources]) {
      if (!source) {
        continue;
      }
      const dedupeKey = `${source.language}:${source.url}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      combined.push(source);
    }

    return combined.sort((a, b) => {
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
}
