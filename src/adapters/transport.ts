import { TransportError, type HttpRequest, type HttpResponse, type Transport } from '../core/types';

const SECRET_HEADERS = new Set(['authorization', 'x-shopify-access-token']);

/**
 * Return a shallow copy of headers with sensitive authentication values replaced by '[REDACTED]'.
 */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SECRET_HEADERS.has(key.toLowerCase()) ? '[REDACTED]' : value;
  }
  return out;
}

/**
 * Case-insensitive header lookup.
 */
export function getHeader(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}

/**
 * Parse a retry-after header (numeric seconds) into milliseconds.
 */
export function parseRetryAfterMs(value: string | undefined, fallbackMs: number): number {
  if (!value) return fallbackMs;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return fallbackMs;
}

export interface FetchTransportOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Real HTTP transport backed by the Fetch API. Works in Node 18+, Cloudflare Workers, and browsers.
 */
export function createFetchTransport(opts: FetchTransportOptions = {}): Transport {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs;

  return async (req: HttpRequest): Promise<HttpResponse> => {
    const controller = timeoutMs !== undefined && timeoutMs > 0 ? new AbortController() : null;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    if (controller && timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    try {
      const response = await fetchImpl(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller?.signal,
      });

      const body = await response.text();
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });

      return {
        status: response.status,
        headers,
        body,
      };
    } catch (err) {
      if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
        throw new TransportError(`Request to ${req.target} timed out`, 'timeout');
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new TransportError(`Network error calling ${req.target}: ${message}`, 'network');
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };
}
