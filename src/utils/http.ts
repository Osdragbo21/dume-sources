import { NotFoundError, UpstreamError, UpstreamTimeoutError } from '../errors/AppError.js';

export type FetchLike = typeof fetch;

export interface FetchHtmlOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}

export interface FetchResponseOptions extends FetchHtmlOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}

export interface FetchResponseResult {
  body: string;
  headers: Headers;
  status: number;
}

export const DEFAULT_SCRAPER_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
};

const CLOUDFLARE_CHALLENGE_RE =
  /Just a moment|cf-browser-verification|turnstile|challenge-platform/i;

/**
 * Fetches an upstream HTTP resource with defensive timeout and caller AbortSignal propagation,
 * returning both body text and response headers while normalizing errors into AppErrors.
 */
export async function fetchResponse(
  url: string,
  options: FetchResponseOptions,
): Promise<FetchResponseResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: options.method ?? 'GET',
      headers: {
        ...DEFAULT_SCRAPER_HEADERS,
        ...options.headers,
      },
      body: options.body,
      signal: combinedSignal,
    });
  } catch (error) {
    if (timeoutSignal.aborted || isTimeoutError(error)) {
      throw new UpstreamTimeoutError(`Upstream request timed out after ${options.timeoutMs}ms`);
    }
    if (options.signal?.aborted) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(`Failed to fetch upstream URL: ${detail}`, 'UPSTREAM_ERROR');
  }

  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    if (timeoutSignal.aborted || isTimeoutError(error)) {
      throw new UpstreamTimeoutError(`Upstream response timed out after ${options.timeoutMs}ms`);
    }
    if (options.signal?.aborted) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(`Failed to read upstream response: ${detail}`, 'UPSTREAM_ERROR');
  }

  const cfMitigated = response.headers.get('cf-mitigated') ?? '';
  if (
    /challenge/i.test(cfMitigated) ||
    ((response.status === 403 || response.status === 503) &&
      CLOUDFLARE_CHALLENGE_RE.test(body))
  ) {
    throw new UpstreamError(
      'Upstream blocked by Cloudflare anti-bot challenge',
      'UPSTREAM_CHALLENGE',
      { status: response.status },
    );
  }

  if (response.status === 404) {
    throw new NotFoundError('Resource not found on upstream provider');
  }

  if (response.status >= 520 && response.status <= 529) {
    throw new UpstreamError(
      `Upstream origin error (HTTP ${response.status})`,
      'UPSTREAM_ORIGIN_ERROR',
      { status: response.status },
    );
  }

  if (!response.ok) {
    throw new UpstreamError(
      `Upstream returned HTTP ${response.status}`,
      'UPSTREAM_ERROR',
      { status: response.status },
    );
  }

  return {
    body,
    headers: response.headers,
    status: response.status,
  };
}

/**
 * Fetches an HTML document with defensive timeout and caller AbortSignal propagation,
 * normalizing HTTP/network/Cloudflare errors into structured AppErrors.
 */
export async function fetchHtml(
  url: string,
  options: FetchHtmlOptions,
): Promise<string> {
  const result = await fetchResponse(url, options);
  return result.body;
}

/**
 * Extracts cookie `name=value` pairs from Set-Cookie headers for subsequent AJAX calls.
 */
export function extractCookieHeader(headers: Headers): string {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    const list = withGetSetCookie.getSetCookie();
    if (list.length > 0) {
      return list
        .map((cookie) => cookie.split(';')[0]?.trim() ?? '')
        .filter((pair) => pair.includes('='))
        .join('; ');
    }
  }

  const single = headers.get('set-cookie');
  if (!single) {
    return '';
  }

  return single
    .split(/,(?=[^;,\s]+=)/)
    .map((cookie) => cookie.split(';')[0]?.trim() ?? '')
    .filter((pair) => pair.includes('='))
    .join('; ');
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}
