import { BadRequestError } from '../errors/AppError.js';
import { AnimeFlvProvider } from './animeflvProvider.js';
import { JkAnimeProvider } from './jkanimeProvider.js';
import { LatAnimeProvider } from './latanimeProvider.js';
import { MonosChinosProvider } from './monoschinosProvider.js';
import { TioAnimeProvider } from './tioanimeProvider.js';
import type { ProviderInfo, ProviderStatus, SourceProvider } from './types.js';

export class ProviderRegistry {
  private readonly providers = new Map<string, SourceProvider>();
  private readonly defaultProviderId: string;
  private readonly maintenanceSet: Set<string>;

  constructor(
    providers: SourceProvider[],
    defaultProviderId = 'animeflv',
    maintenanceProviders: string[] = [],
  ) {
    for (const provider of providers) {
      this.providers.set(provider.id, provider);
    }
    this.defaultProviderId = defaultProviderId;
    this.maintenanceSet = new Set(
      maintenanceProviders.map((id) => id.trim().toLowerCase()).filter(Boolean),
    );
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

  getAll(): SourceProvider[] {
    return Array.from(this.providers.values());
  }

  getStatus(id: string): ProviderStatus {
    const normalized = id.trim().toLowerCase();
    if (this.maintenanceSet.has(normalized)) {
      return 'maintenance';
    }
    return this.providers.get(normalized)?.status ?? 'ok';
  }

  list(): ProviderInfo[] {
    return Array.from(this.providers.values()).map((provider) => {
      const info: ProviderInfo = {
        id: provider.id,
        name: provider.name,
        status: this.getStatus(provider.id),
      };
      if (provider.languages !== undefined) {
        info.languages = [...provider.languages];
      }
      if (provider.supportsDonghua !== undefined) {
        info.supportsDonghua = provider.supportsDonghua;
      }
      return info;
    });
  }
}

export function createDefaultRegistry(options: {
  animeflvBaseUrl?: string;
  tioanimeBaseUrl?: string;
  latanimeBaseUrl?: string;
  jkanimeBaseUrl?: string;
  monoschinosBaseUrl?: string;
  maintenanceProviders?: string[];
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
    options.maintenanceProviders ?? [],
  );
}

export {
  diagnosticStatusSchema,
  diagnosticsResponseSchema,
  episodesResponseSchema,
  healthResponseSchema,
  providerDiagnosticSchema,
  providerInfoSchema,
  providerStatusSchema,
  searchResponseSchema,
  sourcesResponseSchema,
} from './types.js';

export type {
  DiagnosticStatus,
  DiagnosticsResponse,
  EpisodeItem,
  EpisodesResponse,
  HealthResponse,
  ProviderDiagnostic,
  ProviderInfo,
  ProviderStatus,
  SearchResponse,
  SearchResult,
  SourceKind,
  SourceLanguage,
  SourceProvider,
  SourcesResponse,
  VideoSource,
} from './types.js';
