import { PortError, TransportError, type CallTarget, type GorgiasPort, type Transport } from '../core/types';
import { getHeader, parseRetryAfterMs } from './transport';

export interface GorgiasPortConfig {
  domain: string;
  email: string;
  apiKey: string;
  botUserId: number;
}

interface WireTicketMessage {
  id: number;
  external_id?: string | null;
  channel?: string;
}

interface WireTicket {
  id: number;
  messages?: WireTicketMessage[] | null;
}

function toBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function normalizeHost(domain: string): string {
  const cleaned = domain.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return cleaned.includes('.') ? cleaned : `${cleaned}.gorgias.com`;
}

function extractGorgiasErrorMessage(body: string): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (parsed && typeof parsed.error === 'object' && parsed.error !== null) {
      const errObj = parsed.error as Record<string, unknown>;
      if (typeof errObj.msg === 'string') return errObj.msg;
      if (typeof errObj.message === 'string') return errObj.message;
    }
    if (typeof parsed.error === 'string') return parsed.error;
    if (typeof parsed.message === 'string') return parsed.message;
  } catch {
    // Ignore non-JSON body.
  }
  return undefined;
}

export function createGorgiasPort(config: GorgiasPortConfig, transport: Transport): GorgiasPort {
  const baseUrl = `https://${normalizeHost(config.domain)}`;
  const authHeader = `Basic ${toBase64(`${config.email}:${config.apiKey}`)}`;

  async function request(
    target: CallTarget,
    method: 'GET' | 'POST',
    path: string,
    body: unknown | undefined,
    isWrite: boolean,
  ): Promise<{ status: number; body: string }> {
    const headers: Record<string, string> = {
      Authorization: authHeader,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response;
    try {
      response = await transport({
        target,
        method,
        url: `${baseUrl}${path}`,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      if (err instanceof TransportError) {
        if (err.kind === 'timeout') {
          throw new PortError(
            'gorgias',
            target,
            isWrite ? 'unknown_effect' : 'transient',
            err.message,
          );
        }
        throw new PortError('gorgias', target, 'transient', err.message);
      }
      throw new PortError(
        'gorgias',
        target,
        isWrite ? 'unknown_effect' : 'transient',
        err instanceof Error ? err.message : String(err),
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new PortError('gorgias', target, 'auth', `Gorgias authentication failed (${response.status})`, {
        httpStatus: response.status,
      });
    }

    if (response.status === 404) {
      throw new PortError('gorgias', target, 'not_found', 'Gorgias ticket not found', {
        httpStatus: 404,
      });
    }

    if (response.status === 429) {
      const retryHeader = getHeader(response.headers, 'retry-after');
      throw new PortError(
        'gorgias',
        target,
        'throttled',
        extractGorgiasErrorMessage(response.body) ?? 'Gorgias rate limit exceeded (HTTP 429)',
        {
          httpStatus: 429,
          retryAfterMs: parseRetryAfterMs(retryHeader, 1000),
          code: 'RATE_LIMITED',
        },
      );
    }

    if (response.status >= 500) {
      throw new PortError('gorgias', target, 'transient', `Gorgias server error (HTTP ${response.status})`, {
        httpStatus: response.status,
      });
    }

    if (response.status < 200 || response.status >= 300) {
      throw new PortError(
        'gorgias',
        target,
        'rejected',
        extractGorgiasErrorMessage(response.body) ?? `Gorgias request rejected (HTTP ${response.status})`,
        { httpStatus: response.status },
      );
    }

    return { status: response.status, body: response.body };
  }

  return {
    async addInternalNote(ticketId, note): Promise<{ messageId: number }> {
      const res = await request(
        'gorgias.addNote',
        'POST',
        `/api/tickets/${ticketId}/messages`,
        {
          channel: 'internal-note',
          from_agent: true,
          via: 'api',
          public: false,
          sender: { id: config.botUserId },
          body_text: note.bodyText,
          body_html: note.bodyHtml,
          external_id: note.externalId,
        },
        true,
      );

      let parsed: WireTicketMessage;
      try {
        parsed = JSON.parse(res.body) as WireTicketMessage;
      } catch {
        throw new PortError('gorgias', 'gorgias.addNote', 'unknown_effect', 'Gorgias returned invalid JSON', {
          httpStatus: res.status,
        });
      }

      return { messageId: parsed.id };
    },

    async hasNote(ticketId: number, externalId: string): Promise<boolean> {
      const res = await request('gorgias.getTicket', 'GET', `/api/tickets/${ticketId}`, undefined, false);
      let parsed: WireTicket;
      try {
        parsed = JSON.parse(res.body) as WireTicket;
      } catch {
        throw new PortError('gorgias', 'gorgias.getTicket', 'transient', 'Gorgias returned invalid JSON', {
          httpStatus: res.status,
        });
      }
      return Array.isArray(parsed.messages) && parsed.messages.some((m) => m.external_id === externalId);
    },

    async addTags(ticketId: number, tags: string[]): Promise<void> {
      await request(
        'gorgias.addTags',
        'POST',
        `/api/tickets/${ticketId}/tags`,
        { names: tags },
        true,
      );
    },
  };
}
