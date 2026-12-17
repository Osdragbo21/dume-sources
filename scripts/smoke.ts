import 'dotenv/config';
import { loadEnv } from '../src/config/env.js';
import { AppError } from '../src/errors/AppError.js';
import { createDefaultRegistry } from '../src/providers/index.js';

async function runSmoke(): Promise<void> {
  const env = loadEnv();
  const registry = createDefaultRegistry({
    animeflvBaseUrl: env.ANIMEFLV_BASE_URL,
    tioanimeBaseUrl: env.TIOANIME_BASE_URL,
    latanimeBaseUrl: env.LATANIME_BASE_URL,
    jkanimeBaseUrl: env.JKANIME_BASE_URL,
    monoschinosBaseUrl: env.MONOSCHINOS_BASE_URL,
    timeoutMs: env.UPSTREAM_TIMEOUT_MS,
  });

  const providerArg = process.argv.find((arg) => arg.startsWith('--provider='));
  const targetIds = providerArg
    ? [providerArg.slice('--provider='.length).trim().toLowerCase()]
    : registry.list().map((p) => p.id);

  let successCount = 0;

  for (const id of targetIds) {
    const provider = registry.get(id);
    const t0 = Date.now();
    console.log(`\n=== Smoke check: ${provider.name} (${provider.id}) ===`);

    try {
      const searchResults = await provider.search('naruto');
      const firstResult = searchResults[0];
      console.log(
        `  search("naruto"): ${searchResults.length} results${firstResult ? ` (top: "${firstResult.title}" [${firstResult.slug}])` : ''}`,
      );
      if (!firstResult) {
        throw new Error('Search returned 0 results');
      }

      const episodes = await provider.getEpisodes(firstResult.slug);
      const firstEp = episodes[0];
      console.log(
        `  getEpisodes("${firstResult.slug}"): ${episodes.length} episodes${firstEp ? ` (first: ep ${firstEp.number}, last: ep ${episodes[episodes.length - 1]?.number})` : ''}`,
      );
      if (!firstEp) {
        throw new Error('Episodes list was empty');
      }

      const sources = await provider.getSources(firstResult.slug, firstEp.number);
      console.log(
        `  getSources("${firstResult.slug}", ${firstEp.number}): ${sources.length} sources in ${Date.now() - t0}ms`,
      );
      for (const src of sources.slice(0, 3)) {
        console.log(
          `    - [prio ${src.priority}] [${src.language}] [${src.kind}] ${src.server}: ${src.url}`,
        );
      }

      successCount += 1;
    } catch (error) {
      const elapsed = Date.now() - t0;
      if (error instanceof AppError) {
        console.error(
          `  FAILED (${elapsed}ms): HTTP ${error.statusCode} [${error.code}] ${error.message}`,
        );
      } else {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`  FAILED (${elapsed}ms): ${msg}`);
      }
    }
  }

  console.log(`\nSmoke summary: ${successCount}/${targetIds.length} provider(s) active.`);
  if (providerArg && successCount === 0) {
    process.exitCode = 1;
  } else if (successCount === 0) {
    process.exitCode = 1;
  }
}

void runSmoke();
