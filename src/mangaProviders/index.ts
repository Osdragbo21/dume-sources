import { BadRequestError } from '../errors/AppError.js';
import { MangaDexProvider } from './mangadexProvider.js';
import { NovelCoolProvider } from './novelcoolProvider.js';
import type { MangaProvider, MangaProviderInfo } from './types.js';

export class MangaProviderRegistry {
  private readonly providers = new Map<string, MangaProvider>();
  private readonly defaultProviderId: string;

  constructor(providers: MangaProvider[], defaultProviderId = 'mangadex') {
    for (const provider of providers) {
      this.providers.set(provider.id, provider);
    }
    this.defaultProviderId = defaultProviderId;
  }

  get(id?: string): MangaProvider {
    const targetId = (id ?? this.defaultProviderId).trim().toLowerCase();
    const provider = this.providers.get(targetId);
    if (!provider) {
      const available = Array.from(this.providers.keys()).join(', ');
      throw new BadRequestError(
        `Unknown manga provider "${targetId}". Available providers: ${available}`,
      );
    }
    return provider;
  }

  getAll(): MangaProvider[] {
    return Array.from(this.providers.values());
  }

  list(): MangaProviderInfo[] {
    return Array.from(this.providers.values()).map((provider) => {
      const info: MangaProviderInfo = {
        id: provider.id,
        name: provider.name,
        status: provider.status ?? 'ok',
      };
      if (provider.languages !== undefined) {
        info.languages = [...provider.languages];
      }
      return info;
    });
  }
}

export function createDefaultMangaRegistry(options: {
  mangadexBaseUrl?: string;
  novelcoolBaseUrl?: string;
  timeoutMs?: number;
} = {}): MangaProviderRegistry {
  return new MangaProviderRegistry(
    [
      new MangaDexProvider({
        baseUrl: options.mangadexBaseUrl,
        timeoutMs: options.timeoutMs,
      }),
      new NovelCoolProvider({
        baseUrl: options.novelcoolBaseUrl,
        timeoutMs: options.timeoutMs,
      }),
    ],
    'mangadex',
  );
}

export {
  mangaChapterSchema,
  mangaChaptersResponseSchema,
  mangaLanguageSchema,
  mangaPageSchema,
  mangaPagesResponseSchema,
  mangaProviderInfoSchema,
  mangaSearchResponseSchema,
  mangaSearchResultSchema,
} from './types.js';

export type {
  MangaChapter,
  MangaChaptersOptions,
  MangaChaptersResponse,
  MangaLanguage,
  MangaPage,
  MangaPagesResponse,
  MangaProvider,
  MangaProviderInfo,
  MangaSearchResponse,
  MangaSearchResult,
} from './types.js';
