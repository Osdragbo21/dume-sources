import 'dotenv/config';
import { createRequire } from 'node:module';
import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { createDefaultMangaRegistry } from './mangaProviders/index.js';
import { createDefaultRegistry } from './providers/index.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version?: string };

const env = loadEnv();
const registry = createDefaultRegistry({
  animeflvBaseUrl: env.ANIMEFLV_BASE_URL,
  tioanimeBaseUrl: env.TIOANIME_BASE_URL,
  latanimeBaseUrl: env.LATANIME_BASE_URL,
  jkanimeBaseUrl: env.JKANIME_BASE_URL,
  monoschinosBaseUrl: env.MONOSCHINOS_BASE_URL,
  maintenanceProviders: env.MAINTENANCE_PROVIDERS,
  timeoutMs: env.UPSTREAM_TIMEOUT_MS,
});

const mangaRegistry = createDefaultMangaRegistry({
  mangadexBaseUrl: env.MANGADEX_BASE_URL,
  novelcoolBaseUrl: env.NOVELCOOL_BASE_URL,
  timeoutMs: env.UPSTREAM_TIMEOUT_MS,
});

const app = createApp({
  version: pkg.version ?? '0.1.0',
  allowedOrigins: env.ALLOWED_ORIGINS,
  registry,
  mangaRegistry,
  listTtlMs: env.CACHE_TTL_LIST_MS,
  sourcesTtlMs: env.CACHE_TTL_SOURCES_MS,
  mangaImageMaxBytes: env.MANGA_IMAGE_MAX_BYTES,
});

app.listen(env.PORT, '0.0.0.0', () => {
  const providerIds = registry
    .list()
    .map((p) => p.id)
    .join(', ');
  const mangaProviderIds = mangaRegistry
    .list()
    .map((p) => p.id)
    .join(', ');
  console.log(
    `[dume-sources] Listening on http://0.0.0.0:${env.PORT} (anime: ${providerIds} | manga: ${mangaProviderIds})`,
  );
});
