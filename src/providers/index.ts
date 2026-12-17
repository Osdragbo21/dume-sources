import { BadRequestError } from '../errors/AppError.js';
import { AnimeFlvProvider } from './animeflvProvider.js';
import { JkAnimeProvider } from './jkanimeProvider.js';
import { LatAnimeProvider } from './latanimeProvider.js';
import { MonosChinosProvider } from './monoschinosProvider.js';
import { TioAnimeProvider } from './tioanimeProvider.js';
import type { ProviderInfo, SourceProvider } from './types.js';

export class ProviderRegistry {
  private readonly providers = new Map<string, SourceProvider>();
  private readonly defaultProviderId: string;

  constructor(providers: SourceProvider[], defaultProviderId = 'animeflv') {
    for (const provider of providers) {
      this.providers.set(provider.id, provider);
    }
    this.defaultProviderId = defaultProviderId;
  }

  get(id?: string): SourceProvider {
    const targetId = (id ?? this.defaultProviderId).trim().toLowerCase();
    const provider = this.providers.get(targetId);
    if (!provider) {
      const available = Array.from(this.providers.keys()).join(', ');
      throw new BadRequestError(
        `Unknown provider "${targetId}". Available providers: ${available}`,
      );
    }
    return provider;
  }

  list(): ProviderInfo[] {
    return Array.from(this.providers.values()).map((provider) => ({
      id: provider.id,
      name: provider.name,
    }));
  }
}

export function createDefaultRegistry(options: {
  animeflvBaseUrl?: string;
  tioanimeBaseUrl?: string;
  latanimeBaseUrl?: string;
  jkanimeBaseUrl?: string;
  monoschinosBaseUrl?: string;
  timeoutMs?: number;
} = {}): ProviderRegistry {
  return new ProviderRegistry(
    [
      new AnimeFlvProvider({
        baseUrl: options.animeflvBaseUrl,
        timeoutMs: options.timeoutMs,
      }),
      new TioAnimeProvider({
        baseUrl: options.tioanimeBaseUrl,
        timeoutMs: options.timeoutMs,
      }),
      new LatAnimeProvider({
        baseUrl: options.latanimeBaseUrl,
        timeoutMs: options.timeoutMs,
      }),
      new JkAnimeProvider({
        baseUrl: options.jkanimeBaseUrl,
        timeoutMs: options.timeoutMs,
      }),
      new MonosChinosProvider({
        baseUrl: options.monoschinosBaseUrl,
        timeoutMs: options.timeoutMs,
      }),
    ],
    'animeflv',
  );
}

export {
  episodesResponseSchema,
  healthResponseSchema,
  searchResponseSchema,
  sourcesResponseSchema,
} from './types.js';

export type {
  EpisodeItem,
  EpisodesResponse,
  HealthResponse,
  ProviderInfo,
  SearchResponse,
  SearchResult,
  SourceKind,
  SourceLanguage,
  SourceProvider,
  SourcesResponse,
  VideoSource,
} from './types.js';
