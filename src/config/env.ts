import { z } from 'zod';

const DEFAULT_ALLOWED_ORIGINS =
  'http://localhost:5173,http://localhost:4173,https://dume-78ea9.web.app,https://dume-78ea9.firebaseapp.com';

const httpOriginSchema = z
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
  }, 'Origin must be a valid http:// or https:// URL')
  .transform((val) => val.replace(/\/+$/, ''));

const rawEnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  ALLOWED_ORIGINS: z.string().default(DEFAULT_ALLOWED_ORIGINS),
  ANIMEFLV_BASE_URL: httpOriginSchema.default('https://www3.animeflv.net'),
  TIOANIME_BASE_URL: httpOriginSchema.default('https://tioanime.com'),
  LATANIME_BASE_URL: httpOriginSchema.default('https://latanime.org'),
  JKANIME_BASE_URL: httpOriginSchema.default('https://jkanime.net'),
  MONOSCHINOS_BASE_URL: httpOriginSchema.default('https://monoschinos.st'),
  MAINTENANCE_PROVIDERS: z.string().default(''),
  MANGADEX_BASE_URL: httpOriginSchema.default('https://api.mangadex.org'),
  NOVELCOOL_BASE_URL: httpOriginSchema.default('https://es.novelcool.com'),
  MANGA_IMAGE_MAX_BYTES: z.coerce.number().int().positive().default(10_485_760),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  CACHE_TTL_LIST_MS: z.coerce.number().int().positive().default(900000),
  CACHE_TTL_SOURCES_MS: z.coerce.number().int().positive().default(300000),
});

export interface EnvConfig {
  PORT: number;
  ALLOWED_ORIGINS: string[];
  ANIMEFLV_BASE_URL: string;
  TIOANIME_BASE_URL: string;
  LATANIME_BASE_URL: string;
  JKANIME_BASE_URL: string;
  MONOSCHINOS_BASE_URL: string;
  MAINTENANCE_PROVIDERS: string[];
  MANGADEX_BASE_URL: string;
  NOVELCOOL_BASE_URL: string;
  MANGA_IMAGE_MAX_BYTES: number;
  UPSTREAM_TIMEOUT_MS: number;
  CACHE_TTL_LIST_MS: number;
  CACHE_TTL_SOURCES_MS: number;
}

/**
 * Parses and validates runtime environment variables using Zod without mutating global state.
 */
export function loadEnv(rawEnv: NodeJS.ProcessEnv = process.env): EnvConfig {
  const parsed = rawEnvSchema.parse(rawEnv);
  const rawOrigins = parsed.ALLOWED_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  const allowedOrigins = z.array(httpOriginSchema).parse(rawOrigins);
  const maintenanceProviders = parsed.MAINTENANCE_PROVIDERS.split(',')
    .map((id) => id.trim().toLowerCase())
    .filter((id) => id.length > 0);

  return {
    PORT: parsed.PORT,
    ALLOWED_ORIGINS: allowedOrigins,
    ANIMEFLV_BASE_URL: parsed.ANIMEFLV_BASE_URL,
    TIOANIME_BASE_URL: parsed.TIOANIME_BASE_URL,
    LATANIME_BASE_URL: parsed.LATANIME_BASE_URL,
    JKANIME_BASE_URL: parsed.JKANIME_BASE_URL,
    MONOSCHINOS_BASE_URL: parsed.MONOSCHINOS_BASE_URL,
    MAINTENANCE_PROVIDERS: maintenanceProviders,
    MANGADEX_BASE_URL: parsed.MANGADEX_BASE_URL,
    NOVELCOOL_BASE_URL: parsed.NOVELCOOL_BASE_URL,
    MANGA_IMAGE_MAX_BYTES: parsed.MANGA_IMAGE_MAX_BYTES,
    UPSTREAM_TIMEOUT_MS: parsed.UPSTREAM_TIMEOUT_MS,
    CACHE_TTL_LIST_MS: parsed.CACHE_TTL_LIST_MS,
    CACHE_TTL_SOURCES_MS: parsed.CACHE_TTL_SOURCES_MS,
  };
}
