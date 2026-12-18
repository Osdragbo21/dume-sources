import { lookup as dnsLookupCallback } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  AppError,
  BadRequestError,
  NotFoundError,
  UpstreamError,
  UpstreamTimeoutError,
} from '../errors/AppError.js';
import type { MangaProvider } from '../mangaProviders/types.js';
import { DEFAULT_SCRAPER_HEADERS, type FetchLike } from './http.js';

export type DnsLookupLike = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupLike = (hostname) =>
  dnsLookupCallback(hostname, { all: true });

const ALLOWED_IMAGE_MIME_RE = /^image\/(?:jpeg|jpg|png|webp|gif|avif)\b/i;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((octet) => Number(octet));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }

  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (parts[2] ?? 0) === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved

  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const family = isIP(ip);
  if (family === 4) {
    return isPrivateIpv4(ip);
  }
  if (family !== 6) {
    return true;
  }

  // Strip optional zone ID (e.g. %eth0)
  const clean = ip.split('%')[0] ?? ip;

  // Handle IPv4-mapped IPv6 addresses in dotted form: ::ffff:127.0.0.1
  const mappedDotted = clean.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mappedDotted?.[1]) {
    return isPrivateIpv4(mappedDotted[1]);
  }

  // Handle IPv4-mapped IPv6 addresses in hex form: ::ffff:7f00:1
  const mappedHex = clean.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex?.[1] && mappedHex[2]) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateIpv4(ipv4);
  }

  if (clean === '::' || clean === '::1') return true;
  if (/^0{0,4}(?::0{0,4}){0,6}:0{0,3}[01]$/.test(clean)) return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/.test(clean) || /^fc|^fd/.test(clean)) return true; // ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(clean)) return true; // link-local fe80::/10
  if (/^ff[0-9a-f]{2}:/.test(clean)) return true; // multicast ff00::/8

  return false;
}

export function matchesAllowedHost(
  hostname: string,
  patterns: readonly string[],
): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host) {
    return false;
  }

  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, '');
    if (!pattern) {
      continue;
    }

    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (suffix && host.endsWith(`.${suffix}`) && host.length > suffix.length + 1) {
        return true;
      }
      continue;
    }

    if (host === pattern) {
      return true;
    }
  }

  return false;
}

export async function validateImageProxyUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
  dnsLookup: DnsLookupLike = defaultDnsLookup,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BadRequestError('Invalid image URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestError('Image proxy only permits https:// URLs');
  }

  if (parsed.username || parsed.password) {
    throw new BadRequestError('Image URL must not contain credentials');
  }

  if (parsed.port && parsed.port !== '443') {
    throw new BadRequestError('Image URL must use standard HTTPS port 443');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    isIP(hostname) !== 0
  ) {
    throw new BadRequestError('Image host is not permitted');
  }

  if (!matchesAllowedHost(hostname, allowedHosts)) {
    throw new BadRequestError(
      `Image host "${hostname}" is not in provider allowlist`,
    );
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dnsLookup(hostname);
  } catch {
    throw new BadRequestError(`Could not resolve image host "${hostname}"`);
  }

  if (addresses.length === 0) {
    throw new BadRequestError(`Could not resolve image host "${hostname}"`);
  }

  for (const record of addresses) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new BadRequestError('Image host resolved to a forbidden IP address');
    }
  }

  return parsed;
}

export interface ProxyMangaImageOptions {
  rawUrl: string;
  provider: MangaProvider;
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  dnsLookup?: DnsLookupLike;
}

export interface ProxyMangaImageResult {
  buffer: Buffer;
  contentType: string;
}

export async function proxyMangaImage(
  options: ProxyMangaImageOptions,
): Promise<ProxyMangaImageResult> {
  const validatedUrl = await validateImageProxyUrl(
    options.rawUrl,
    options.provider.allowedImageHosts,
    options.dnsLookup,
  );

  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_SCRAPER_HEADERS['User-Agent'] ?? 'dume-sources/0.1.0',
    Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
  };
  if (options.provider.imageReferer) {
    headers.Referer = options.provider.imageReferer;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(validatedUrl.toString(), {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: combinedSignal,
    });
  } catch (error) {
    if (timeoutSignal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new UpstreamTimeoutError(
        `Image request timed out after ${options.timeoutMs}ms`,
      );
    }
    if (options.signal?.aborted) {
      throw error;
    }
    throw new UpstreamError('Failed to fetch upstream image', 'UPSTREAM_ERROR');
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new UpstreamError('Image redirects are not allowed', 'UPSTREAM_ERROR');
  }

  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new NotFoundError('Image not found on upstream provider');
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new UpstreamError(
      `Upstream image returned HTTP ${response.status}`,
      'UPSTREAM_ERROR',
    );
  }

  const rawContentType = response.headers.get('content-type') ?? '';
  if (!ALLOWED_IMAGE_MIME_RE.test(rawContentType)) {
    await response.body?.cancel().catch(() => undefined);
    throw new UpstreamError(
      'Upstream response is not a supported image type',
      'UPSTREAM_ERROR',
    );
  }

  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new AppError(
        413,
        'IMAGE_TOO_LARGE',
        `Image exceeds maximum allowed size (${options.maxBytes} bytes)`,
      );
    }
  }

  const body = response.body;
  if (!body) {
    throw new UpstreamError('Upstream image body was empty', 'UPSTREAM_ERROR');
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }

      totalBytes += value.byteLength;
      if (totalBytes > options.maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AppError(
          413,
          'IMAGE_TOO_LARGE',
          `Image exceeds maximum allowed size (${options.maxBytes} bytes)`,
        );
      }

      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    if (timeoutSignal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new UpstreamTimeoutError(
        `Image stream timed out after ${options.timeoutMs}ms`,
      );
    }
    if (options.signal?.aborted) {
      throw error;
    }
    throw new UpstreamError('Failed to read upstream image stream', 'UPSTREAM_ERROR');
  }

  const contentType = rawContentType.split(';')[0]?.trim() || 'image/jpeg';
  return {
    buffer: Buffer.concat(chunks, totalBytes),
    contentType,
  };
}
