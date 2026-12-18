import {
  diagnosticsResponseSchema,
  type DiagnosticsResponse,
  type ProviderDiagnostic,
  type ProviderStatus,
  type SourceProvider,
} from '../providers/types.js';
import type { ProviderRegistry } from '../providers/index.js';
import { DEFAULT_SCRAPER_HEADERS, type FetchLike } from './http.js';

export interface DiagnosticsOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}

const CLOUDFLARE_CHALLENGE_RE =
  /Just a moment|cf-browser-verification|turnstile|challenge-platform/i;

const HEAD_FALLBACK_STATUSES = new Set([403, 405, 501]);

/**
 * Probes a single provider homepage using HEAD (falling back to GET on 403/405/501)
 * with scraper User-Agent headers and cancels the response body immediately after inspection.
 */
export async function probeProvider(
  provider: SourceProvider,
  status: ProviderStatus,
  options: DiagnosticsOptions = {},
): Promise<ProviderDiagnostic> {
  if (status === 'maintenance') {
    return {
      id: provider.id,
      name: provider.name,
      status: 'maintenance',
      httpStatus: null,
      latencyMs: 0,
    };
  }

  if (!provider.probeUrl) {
    return {
      id: provider.id,
      name: provider.name,
      status: 'error',
      httpStatus: null,
      latencyMs: 0,
    };
  }

  const timeoutMs = options.timeoutMs ?? 3500;
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const startedAt = Date.now();

  try {
    let response = await fetchFn(provider.probeUrl, {
      method: 'HEAD',
      headers: DEFAULT_SCRAPER_HEADERS,
      signal: combinedSignal,
    });

    if (HEAD_FALLBACK_STATUSES.has(response.status)) {
      await cancelBodySafely(response);
      response = await fetchFn(provider.probeUrl, {
        method: 'GET',
        headers: DEFAULT_SCRAPER_HEADERS,
        signal: combinedSignal,
      });
    }

    const cfMitigated = response.headers.get('cf-mitigated') ?? '';
    const isCfHeaderChallenge = /challenge/i.test(cfMitigated);

    if (response.status === 403 || isCfHeaderChallenge) {
      await cancelBodySafely(response);
      return {
        id: provider.id,
        name: provider.name,
        status: 'blocked',
        httpStatus: response.status,
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    }

    if (response.status === 503) {
      const prefix = await readShortPrefixAndCancel(response);
      return {
        id: provider.id,
        name: provider.name,
        status: CLOUDFLARE_CHALLENGE_RE.test(prefix) ? 'blocked' : 'error',
        httpStatus: response.status,
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    }

    await cancelBodySafely(response);

    if (response.status >= 200 && response.status < 400) {
      return {
        id: provider.id,
        name: provider.name,
        status: 'ok',
        httpStatus: response.status,
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    }

    return {
      id: provider.id,
      name: provider.name,
      status: 'error',
      httpStatus: response.status,
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (error) {
    if (timeoutSignal.aborted || isTimeoutError(error)) {
      return {
        id: provider.id,
        name: provider.name,
        status: 'timeout',
        httpStatus: null,
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    }
    if (options.signal?.aborted) {
      throw error;
    }
    return {
      id: provider.id,
      name: provider.name,
      status: 'error',
      httpStatus: null,
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
  }
}

/**
 * Runs parallel diagnostics across all registered providers.
 */
export async function runDiagnostics(
  registry: ProviderRegistry,
  options: DiagnosticsOptions = {},
): Promise<DiagnosticsResponse> {
  const providers = await Promise.all(
    registry
      .getAll()
      .map((provider) =>
        probeProvider(provider, registry.getStatus(provider.id), options),
      ),
  );

  return diagnosticsResponseSchema.parse({
    ok: true,
    checkedAt: new Date().toISOString(),
    providers,
  });
}

async function cancelBodySafely(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore stream cancellation errors on closed or mocked responses.
  }
}

async function readShortPrefixAndCancel(
  response: Response,
  maxBytes = 8192,
): Promise<string> {
  const body = response.body;
  if (!body) {
    return '';
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (totalBytes < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) {
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch {
    // Ignore stream read errors when probing error bodies.
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(merged);
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}
