import type { FaultKind, HttpRequest, HttpResponse, SystemsSnapshot } from '../core/types';
import type { VirtualClock } from './clock';
import type { SimHandleResult } from './shopify-sim';

interface WireGorgiasMessage {
  id: number;
  uri: string;
  message_id: string;
  ticket_id: number;
  external_id: string | null;
  public: boolean;
  channel: string;
  via: string;
  source: { type: string };
  sender: { id: number };
  receiver: null;
  from_agent: boolean;
  subject: string;
  body_text: string;
  body_html: string;
  stripped_text: null;
  stripped_html: null;
  stripped_signature: null;
  attachments: unknown[];
  actions: unknown[];
  imported: boolean;
  meta: Record<string, unknown>;
  created_datetime: string;
  processed_datetime: string;
  sent_datetime: string;
  failed_datetime: null;
  opened_datetime: null;
  last_sending_error: null;
  is_retriable: boolean;
}

function jsonResponse(status: number, payload: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  };
}

export interface GorgiasSimulator {
  handle(req: HttpRequest, fault: FaultKind | null): SimHandleResult;
  snapshot(): SystemsSnapshot['gorgias'];
}

export function createGorgiasSimulator(
  ticketFixture: { ticketId: number; customerEmail: string },
  clock: VirtualClock,
): GorgiasSimulator {
  const ticketId = ticketFixture.ticketId;
  const customerEmail = ticketFixture.customerEmail;
  const createdDatetime = new Date(clock.now()).toISOString();
  const messages: WireGorgiasMessage[] = [];
  const tags: string[] = [];
  let nextMessageId = 900001;

  function handle(req: HttpRequest, fault: FaultKind | null): SimHandleResult {
    if (fault === 'error_before_effect') {
      return {
        response: jsonResponse(503, { error: { msg: 'Service Unavailable' } }),
        effectApplied: false,
      };
    }

    if (fault === 'throttled') {
      return {
        response: jsonResponse(
          429,
          { error: { msg: 'Too Many Requests' } },
          {
            'retry-after': '1',
            'x-gorgias-account-api-call-limit': '40/40',
          },
        ),
        effectApplied: false,
      };
    }

    const url = new URL(req.url);
    const pathname = url.pathname;

    // GET /api/tickets/{id}
    const getMatch = /^\/api\/tickets\/(\d+)\/?$/.exec(pathname);
    if (req.method === 'GET' && getMatch) {
      const requestedId = Number.parseInt(getMatch[1]!, 10);
      if (requestedId !== ticketId) {
        return {
          response: jsonResponse(404, { error: { msg: `Ticket ${requestedId} not found.` } }),
          effectApplied: false,
        };
      }

      return {
        response: jsonResponse(200, {
          id: ticketId,
          uri: `/api/tickets/${ticketId}/`,
          status: 'open',
          channel: 'chat',
          via: 'help-center',
          subject: 'Order cancellation request',
          customer: {
            id: 1001,
            email: customerEmail,
            name: 'Shopper',
          },
          messages: [...messages],
          tags: tags.map((name, idx) => ({ id: idx + 1, name })),
          created_datetime: createdDatetime,
          updated_datetime: new Date(clock.now()).toISOString(),
        }),
        effectApplied: true,
      };
    }

    // POST /api/tickets/{id}/messages
    const msgMatch = /^\/api\/tickets\/(\d+)\/messages\/?$/.exec(pathname);
    if (req.method === 'POST' && msgMatch) {
      if (fault === 'rejected') {
        return {
          response: jsonResponse(400, { error: { msg: 'Invalid message payload.' } }),
          effectApplied: false,
        };
      }

      const requestedId = Number.parseInt(msgMatch[1]!, 10);
      if (requestedId !== ticketId) {
        return {
          response: jsonResponse(404, { error: { msg: `Ticket ${requestedId} not found.` } }),
          effectApplied: false,
        };
      }

      let body: {
        channel?: string;
        from_agent?: boolean;
        via?: string;
        public?: boolean;
        sender?: { id?: number };
        body_text?: string;
        body_html?: string;
        external_id?: string;
        subject?: string;
      };
      try {
        body = JSON.parse(req.body ?? '{}') as typeof body;
      } catch {
        return {
          response: jsonResponse(400, { error: { msg: 'Invalid JSON body.' } }),
          effectApplied: false,
        };
      }

      if (!body.channel || typeof body.from_agent !== 'boolean') {
        return {
          response: jsonResponse(400, { error: { msg: 'channel and from_agent are required.' } }),
          effectApplied: false,
        };
      }

      const id = nextMessageId++;
      const nowIso = new Date(clock.now()).toISOString();
      const message: WireGorgiasMessage = {
        id,
        uri: `/api/tickets/${ticketId}/messages/${id}/`,
        message_id: `<msg-${id}@northwind.gorgias.com>`,
        ticket_id: ticketId,
        external_id: body.external_id ?? null,
        public: body.public ?? body.channel !== 'internal-note',
        channel: body.channel,
        via: body.via ?? 'api',
        source: { type: body.channel === 'internal-note' ? 'internal-note' : 'api' },
        sender: { id: body.sender?.id ?? 1 },
        receiver: null,
        from_agent: body.from_agent,
        subject: body.subject ?? '',
        body_text: body.body_text ?? '',
        body_html: body.body_html ?? '',
        stripped_text: null,
        stripped_html: null,
        stripped_signature: null,
        attachments: [],
        actions: [],
        imported: false,
        meta: {},
        created_datetime: nowIso,
        processed_datetime: nowIso,
        sent_datetime: nowIso,
        failed_datetime: null,
        opened_datetime: null,
        last_sending_error: null,
        is_retriable: false,
      };
      messages.push(message);

      return {
        response: jsonResponse(201, message),
        effectApplied: true,
      };
    }

    // POST /api/tickets/{id}/tags
    const tagsMatch = /^\/api\/tickets\/(\d+)\/tags\/?$/.exec(pathname);
    if (req.method === 'POST' && tagsMatch) {
      if (fault === 'rejected') {
        return {
          response: jsonResponse(400, { error: { msg: 'Invalid tags payload.' } }),
          effectApplied: false,
        };
      }

      const requestedId = Number.parseInt(tagsMatch[1]!, 10);
      if (requestedId !== ticketId) {
        return {
          response: jsonResponse(404, { error: { msg: `Ticket ${requestedId} not found.` } }),
          effectApplied: false,
        };
      }

      let body: { names?: string[] };
      try {
        body = JSON.parse(req.body ?? '{}') as { names?: string[] };
      } catch {
        return {
          response: jsonResponse(400, { error: { msg: 'Invalid JSON body.' } }),
          effectApplied: false,
        };
      }

      for (const name of body.names ?? []) {
        if (typeof name === 'string' && name.length > 0 && !tags.includes(name)) {
          tags.push(name);
        }
      }

      return {
        response: {
          status: 201,
          headers: {},
          body: '',
        },
        effectApplied: true,
      };
    }

    return {
      response: jsonResponse(404, { error: { msg: `Unknown Gorgias endpoint: ${req.method} ${pathname}` } }),
      effectApplied: false,
    };
  }

  function snapshot(): SystemsSnapshot['gorgias'] {
    return {
      tags: [...tags],
      internalNotes: messages
        .filter((m) => m.channel === 'internal-note')
        .map((m) => m.body_text),
    };
  }

  return { handle, snapshot };
}
