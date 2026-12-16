import { z } from 'zod';

export const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'URL must use http:// or https://');

export const sourceKindSchema = z.enum(['hls', 'mp4', 'embed']);
export type SourceKind = z.infer<typeof sourceKindSchema>;

export const sourceLanguageSchema = z.enum(['SUB', 'DUB']);
export type SourceLanguage = z.infer<typeof sourceLanguageSchema>;

export const searchResultSchema = z.object({
  slug: z.string().min(1),
  title: z.string().min(1),
  type: z.string().min(1),
  coverUrl: httpUrlSchema,
  provider: z.string().min(1),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

export const episodeItemSchema = z.object({
  number: z.number().finite().nonnegative(),
  url: httpUrlSchema,
});
export type EpisodeItem = z.infer<typeof episodeItemSchema>;

export const videoSourceSchema = z.object({
  server: z.string().min(1),
  kind: sourceKindSchema,
  url: httpUrlSchema,
  language: sourceLanguageSchema,
  priority: z.number().int().positive(),
});
export type VideoSource = z.infer<typeof videoSourceSchema>;

export const providerInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
});
export type ProviderInfo = z.infer<typeof providerInfoSchema>;

export const healthResponseSchema = z.object({
  ok: z.literal(true),
  name: z.literal('dume-sources'),
  version: z.string().min(1),
  providers: z.array(providerInfoSchema),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const searchResponseSchema = z.object({
  query: z.string().min(1),
  provider: z.string().min(1),
  results: z.array(searchResultSchema),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;

export const episodesResponseSchema = z.object({
  slug: z.string().min(1),
  provider: z.string().min(1),
  episodes: z.array(episodeItemSchema),
});
export type EpisodesResponse = z.infer<typeof episodesResponseSchema>;

export const sourcesResponseSchema = z.object({
  slug: z.string().min(1),
  episode: z.number().finite().nonnegative(),
  provider: z.string().min(1),
  sources: z.array(videoSourceSchema),
});
export type SourcesResponse = z.infer<typeof sourcesResponseSchema>;

export interface SourceProvider {
  readonly id: string;
  readonly name: string;
  search(query: string, signal?: AbortSignal): Promise<SearchResult[]>;
  getEpisodes(slug: string, signal?: AbortSignal): Promise<EpisodeItem[]>;
  getSources(slug: string, episode: number, signal?: AbortSignal): Promise<VideoSource[]>;
}

/**
 * Normalizes a raw URL (absolute, protocol-relative //..., or site-relative /...)
 * and rejects any non-http(s) scheme such as javascript:, data:, or ftp:.
 */
export function normalizeHttpUrl(
  raw: string | undefined | null,
  baseUrl: string,
): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate, baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Classifies a video source URL into 'hls', 'mp4', or 'embed'.
 */
export function classifySourceKind(url: string): SourceKind {
  try {
    const parsed = new URL(url);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`.toLowerCase();
    if (/\.m3u8(?:$|[?#&])/.test(pathAndQuery)) {
      return 'hls';
    }
    if (/\.mp4(?:$|[?#&])/.test(pathAndQuery)) {
      return 'mp4';
    }
    return 'embed';
  } catch {
    return 'embed';
  }
}

const SERVER_PRIORITY_MAP: Record<string, number> = {
  sw: 1,
  streamwish: 1,
  wish: 1,
  yourupload: 2,
  okru: 3,
  'ok.ru': 3,
  stape: 4,
  streamtape: 4,
  mega: 5,
  fembed: 6,
  streamsb: 6,
  sb: 6,
  amus: 7,
  mepu: 7,
  netu: 8,
  hqq: 8,
  maru: 8,
};

/**
 * Returns server stability priority where 1 is the highest priority.
 */
export function getServerPriority(server: string): number {
  const normalized = server.trim().toLowerCase();
  return SERVER_PRIORITY_MAP[normalized] ?? 99;
}

/**
 * Extracts the anime slug from an href such as /anime/naruto or https://.../anime/naruto.
 */
export function extractAnimeSlug(href: string | undefined | null): string | null {
  if (!href) {
    return null;
  }
  const match = href.match(/\/anime\/([^/?#]+)/i);
  const slug = match?.[1]?.trim();
  return slug ? slug : null;
}
