import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseTioAnimeEpisodesHtml,
  parseTioAnimeSearchHtml,
  parseTioAnimeSourcesHtml,
} from '../src/providers/tioanimeProvider.js';

const FIXTURES_DIR = join(process.cwd(), 'tests', 'fixtures', 'tioanime');
const readFixture = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8');

describe('tioanimeProvider', () => {
  const baseUrl = 'https://tioanime.com';

  it('parses search results from ul.animes li article.anime', () => {
    const html = readFixture('search.html');
    const results = parseTioAnimeSearchHtml(html, baseUrl);

    expect(results).toEqual([
      {
        slug: 'naruto',
        title: 'Naruto',
        type: 'Anime',
        coverUrl: 'https://tioanime.com/uploads/portadas/2.jpg',
        provider: 'tioanime',
      },
      {
        slug: 'naruto-shippuden-hd',
        title: 'Naruto Shippuden',
        type: 'Anime',
        coverUrl: 'https://tioanime.com/uploads/portadas/3.jpg',
        provider: 'tioanime',
      },
    ]);
  });

  it('deduplicates repeated episodes and sorts ascending', () => {
    const html = readFixture('anime-episodes.html');
    const episodes = parseTioAnimeEpisodesHtml(html, 'naruto', baseUrl);

    expect(episodes).toEqual([
      { number: 1, url: 'https://tioanime.com/ver/naruto-1' },
      { number: 2, url: 'https://tioanime.com/ver/naruto-2' },
      { number: 3, url: 'https://tioanime.com/ver/naruto-3' },
      { number: 4, url: 'https://tioanime.com/ver/naruto-4' },
      { number: 5, url: 'https://tioanime.com/ver/naruto-5' },
    ]);
  });

  it('parses tuple var videos and orders by server priority', () => {
    const html = readFixture('episode-videos.html');
    const sources = parseTioAnimeSourcesHtml(html, baseUrl);

    expect(sources).toEqual([
      {
        server: 'YourUpload',
        kind: 'embed',
        url: 'https://www.yourupload.com/embed/D1OgmRtniGT7',
        language: 'SUB',
        priority: 2,
      },
      {
        server: 'Okru',
        kind: 'embed',
        url: 'https://ok.ru/videoembed/4492069046794',
        language: 'SUB',
        priority: 3,
      },
      {
        server: 'Mega',
        kind: 'embed',
        url: 'https://mega.nz/embed/!BTU1DKKR!RLPNcC8oh',
        language: 'SUB',
        priority: 5,
      },
      {
        server: 'Amus',
        kind: 'embed',
        url: 'https://v.tioanime.com/embed.php?s=amus&v=abc',
        language: 'SUB',
        priority: 7,
      },
      {
        server: 'Netu',
        kind: 'embed',
        url: 'https://hqq.tv/player/embed_player.php?vid=265236',
        language: 'SUB',
        priority: 8,
      },
    ]);
  });
});
