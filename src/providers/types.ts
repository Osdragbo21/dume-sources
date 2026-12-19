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

export const providerStatusSchema = z.enum(['ok', 'degraded', 'maintenance']);
export type ProviderStatus = z.infer<typeof providerStatusSchema>;

export const providerInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  languages: z.array(sourceLanguageSchema).optional(),
  supportsDonghua: z.boolean().optional(),
  status: providerStatusSchema.optional(),
});
export type ProviderInfo = z.infer<typeof providerInfoSchema>;

export const diagnosticStatusSchema = z.enum([
  'ok',
  'blocked',
  'timeout',
  'maintenance',
  'error',
]);
export type DiagnosticStatus = z.infer<typeof diagnosticStatusSchema>;

export const providerDiagnosticSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: diagnosticStatusSchema,
  httpStatus: z.number().int().nullable(),
  latencyMs: z.number().nonnegative(),
});
export type ProviderDiagnostic = z.infer<typeof providerDiagnosticSchema>;

export const diagnosticsResponseSchema = z.object({
  ok: z.literal(true),
  checkedAt: z.string().datetime(),
  providers: z.array(providerDiagnosticSchema),
});
export type DiagnosticsResponse = z.infer<typeof diagnosticsResponseSchema>;

export const healthResponseSchema = z.object({
  ok: z.literal(true),
  name: z.literal('dume-sources'),
  version: z.string().min(1),
  providers: z.array(providerInfoSchema),
  mangaProviders: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        languages: z.array(z.string().min(1)).optional(),
        status: providerStatusSchema.optional(),
      }),
    )
    .optional(),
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
  readonly languages?: readonly SourceLanguage[];
  readonly supportsDonghua?: boolean;
  readonly status?: ProviderStatus;
  readonly probeUrl?: string;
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

const EMBED_HOST_RE =
  /(?:^|\.)(?:streamtape|strtape|tapeadsenjoyer|streamwish|hgcloud|filemoon|bysekoze|voe|mixdrop|doodstream|d-s|mp4upload|mega\.nz|ok\.ru|yourupload|filelions)(?:\.[a-z0-9-]+)*$/i;

const EMBED_PATH_RE = /\/(?:e|embed|v)\//i;

/**
 * Classifies a video source URL into 'hls', 'mp4', or 'embed'.
 * Embed paths (e.g. /e/<id>/video.mp4) and known player hosts always resolve to 'embed'.
 */
export function classifySourceKind(url: string): SourceKind {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname;

    if (EMBED_PATH_RE.test(pathname) || EMBED_HOST_RE.test(hostname)) {
      return 'embed';
    }

    const pathAndQuery = `${pathname}${parsed.search}`.toLowerCase();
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
  tengu: 1,
  desu: 1,
  sw: 1,
  streamwish: 1,
  wish: 1,
  magi: 2,
  filemoon: 2,
  yourupload: 2,
  byse: 2,
  ok: 3,
  okru: 3,
  'ok.ru': 3,
  voe: 3,
  mp4upload: 3,
  stape: 4,
  streamtape: 4,
  mixdrop: 4,
  filelions: 4,
  dsvplay: 4,
  mega: 5,
  doodstream: 5,
  hexload: 5,
  savefiles: 5,
  fembed: 6,
  streamsb: 6,
  sb: 6,
  amus: 7,
  mepu: 7,
  desuka: 7,
  netu: 8,
  hqq: 8,
  maru: 8,
};

/**
 * Decodes a Base64-encoded URL and strictly validates it as http:// or https://.
 */
export function decodeBase64Url(
  encoded: string | undefined | null,
  baseUrl: string,
): string | null {
  if (!encoded) {
    return null;
  }
  const trimmed = encoded.trim();
  if (!trimmed) {
    return null;
  }
  if (!/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    return null;
  }

  try {
    const normalizedB64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalizedB64, 'base64').toString('utf8').trim();
    return normalizeHttpUrl(decoded, baseUrl);
  } catch {
    return null;
  }
}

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
