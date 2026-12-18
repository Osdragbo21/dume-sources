import { z } from 'zod';
import {
  httpUrlSchema,
  type ProviderStatus,
} from '../providers/types.js';

export const mangaLanguageSchema = z
  .string()
  .trim()
  .min(2)
  .max(12)
  .regex(/^[a-z]{2}(?:-[a-z]{2})?$/i, 'Invalid language code')
  .transform((val) => val.toLowerCase());
export type MangaLanguage = z.infer<typeof mangaLanguageSchema>;

export const mangaSearchResultSchema = z.object({
  slug: z.string().min(1),
  title: z.string().min(1),
  coverUrl: httpUrlSchema,
  provider: z.string().min(1),
  type: z.string().min(1).optional(),
});
export type MangaSearchResult = z.infer<typeof mangaSearchResultSchema>;

export const mangaChapterSchema = z.object({
  id: z.string().min(1),
  number: z.number().finite().nonnegative(),
  title: z.string().optional(),
  language: mangaLanguageSchema,
  volume: z.string().nullable().optional(),
  pages: z.number().int().nonnegative().optional(),
  url: httpUrlSchema.optional(),
});
export type MangaChapter = z.infer<typeof mangaChapterSchema>;

export const mangaPageSchema = z.object({
  index: z.number().int().positive(),
  url: httpUrlSchema,
  requiresProxy: z.boolean(),
});
export type MangaPage = z.infer<typeof mangaPageSchema>;

export const mangaProviderInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  languages: z.array(mangaLanguageSchema).optional(),
  status: z.enum(['ok', 'degraded', 'maintenance']).optional(),
});
export type MangaProviderInfo = z.infer<typeof mangaProviderInfoSchema>;

export const mangaSearchResponseSchema = z.object({
  query: z.string().min(1),
  provider: z.string().min(1),
  results: z.array(mangaSearchResultSchema),
});
export type MangaSearchResponse = z.infer<typeof mangaSearchResponseSchema>;

export const mangaChaptersResponseSchema = z.object({
  slug: z.string().min(1),
  provider: z.string().min(1),
  chapters: z.array(mangaChapterSchema),
});
export type MangaChaptersResponse = z.infer<typeof mangaChaptersResponseSchema>;

export const mangaPagesResponseSchema = z.object({
  chapterId: z.string().min(1),
  provider: z.string().min(1),
  pages: z.array(mangaPageSchema),
});
export type MangaPagesResponse = z.infer<typeof mangaPagesResponseSchema>;

export interface MangaChaptersOptions {
  languages?: string[];
}

export interface MangaProvider {
  readonly id: string;
  readonly name: string;
  readonly languages?: readonly string[];
  readonly status?: ProviderStatus;
  readonly probeUrl?: string;
  readonly allowedImageHosts: readonly string[];
  readonly imageReferer?: string;
  search(query: string, signal?: AbortSignal): Promise<MangaSearchResult[]>;
  getChapters(
    slug: string,
    options?: MangaChaptersOptions,
    signal?: AbortSignal,
  ): Promise<MangaChapter[]>;
  getPages(chapterId: string, signal?: AbortSignal): Promise<MangaPage[]>;
}
