// Shared contracts for Stop Safely. Every module builds against this file.
// Changing an exported shape: update docs/SPEC.md and add a line to docs/agents/CHANGES.md in the same change.
//
// Layers
//   Transport  one HTTP call (real fetch, or the simulator world with fault injection)
//   Ports      typed clients for Shopify Admin GraphQL 2026-10, ShipBob 2026-07, Gorgias REST (src/adapters)
//   Engine     runs an action definition as a journaled saga against the ports (src/core, src/actions)
//   Harness    builds a simulated world from a Scenario, runs safe or baseline, checks invariants (src/core/simulate.ts)

// ---------------------------------------------------------------- money and ids

/** Decimal string as Shopify returns it, e.g. "86.00". Never a float. */
export interface Money {
  amount: string;
  currency: string;
}

export type SystemId = 'shopify' | 'warehouse' | 'gorgias';

// ---------------------------------------------------------------- transport and clock

/** Every external call site has a stable label. Faults target these labels and traces group by them. */
export type CallTarget =
  | 'shopify.getOrder'
  | 'shopify.orderCancel'
  | 'shopify.getCancelJob'
  | 'shopify.refundCreate'
  | 'warehouse.findOrder'
  | 'warehouse.hold'
  | 'warehouse.release'
  | 'warehouse.cancel'
  | 'gorgias.getTicket'
  | 'gorgias.addNote'
  | 'gorgias.addTags';

export const CALL_TARGETS: readonly CallTarget[] = [
  'shopify.getOrder',
  'shopify.orderCancel',
  'shopify.getCancelJob',
  'shopify.refundCreate',
  'warehouse.findOrder',
  'warehouse.hold',
  'warehouse.release',
  'warehouse.cancel',
  'gorgias.getTicket',
  'gorgias.addNote',
  'gorgias.addTags',
];

export interface HttpRequest {
  target: CallTarget;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  url: string;
  headers: Record<string, string>;
  /** JSON string or undefined. */
  body?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * One HTTP exchange. Real deployments pass a fetch based transport. The simulator world passes one that
 * routes by host to the Shopify, ShipBob and Gorgias simulators, applies faults and records CallRecords.
 * A transport throws TransportError when no response arrives (network error or timeout).
 */
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

export class TransportError extends Error {
  constructor(
    message: string,
    /** 'timeout': the request may or may not have reached the server. 'network': it did not. */
    readonly kind: 'timeout' | 'network',
  ) {
    super(message);
    this.name = 'TransportError';
  }
}

/** Injectable time. The simulator clock is virtual: sleep advances it instantly and runs due background work. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

// ---------------------------------------------------------------- port errors

/**
 * What an adapter throws when a call did not succeed. The engine decides retries and verification from `kind`:
 *   transient       5xx or network error before the server acted. Safe to retry an idempotent call.
 *   throttled       429 or Shopify THROTTLED. Nothing changed. Wait retryAfterMs, then retry.
 *   rejected        business validation failure (Shopify userErrors, ShipBob 4xx/422, per item failures). Nothing changed.
 *   unknown_effect  no usable response after the request was sent (timeout, 5xx that may follow a commit).
 *                   The write may have happened. Read state before any retry (Shopify's own rule).
 *   auth            401/403. Configuration problem, hand over.
 *   not_found       404 or a lookup that found nothing.
 */
export type PortErrorKind = 'transient' | 'throttled' | 'rejected' | 'unknown_effect' | 'auth' | 'not_found';

export class PortError extends Error {
  constructor(
    readonly system: SystemId,
    readonly target: CallTarget,
    readonly kind: PortErrorKind,
    message: string,
    readonly details: {
      httpStatus?: number;
      retryAfterMs?: number;
      /** Machine code from the API, e.g. Shopify OrderCancelUserErrorCode or ShipBob SHIPMENT_ALREADY_PACKED. */
      code?: string;
    } = {},
  ) {
    super(message);
    this.name = 'PortError';
  }
}

// ---------------------------------------------------------------- Shopify (Admin GraphQL 2026-10)

export type ShopifyFinancialStatus =
  | 'PENDING'
  | 'AUTHORIZED'
  | 'PARTIALLY_PAID'
  | 'PARTIALLY_REFUNDED'
  | 'VOIDED'
  | 'PAID'
  | 'REFUNDED'
  | 'EXPIRED';

export type ShopifyFulfillmentStatus =
  | 'UNFULFILLED'
  | 'PARTIALLY_FULFILLED'
  | 'FULFILLED'
  | 'RESTOCKED'
  | 'PENDING_FULFILLMENT'
  | 'OPEN'
  | 'IN_PROGRESS'
  | 'ON_HOLD'
  | 'SCHEDULED'
  | 'REQUEST_DECLINED'
  | 'FULFILLMENT_NOT_REQUIRED';

export type ShopifyTransactionStatus = 'SUCCESS' | 'FAILURE' | 'PENDING' | 'ERROR' | 'AWAITING_RESPONSE' | 'UNKNOWN';
export type ShopifyTransactionKind =
  | 'SALE'
  | 'CAPTURE'
  | 'AUTHORIZATION'
  | 'VOID'
  | 'REFUND'
  | 'CHANGE'
  | 'EMV_AUTHORIZATION'
  | 'SUGGESTED_REFUND';
export type ShopifyCancelReason = 'CUSTOMER' | 'DECLINED' | 'FRAUD' | 'INVENTORY' | 'STAFF' | 'OTHER';
export type ShopifyCancelJobStatus = 'STARTED' | 'SUCCEEDED' | 'FAILED';

export interface ShopifyTransactionView {
  id: string;
  kind: ShopifyTransactionKind;
  status: ShopifyTransactionStatus;
  amount: Money;
  gateway: string;
  errorCode: string | null;
}

export interface ShopifyRefundView {
  id: string;
  createdAt: string;
  totalRefunded: Money;
  transactions: ShopifyTransactionView[];
}

export interface ShopifyOrderView {
  /** gid://shopify/Order/<n> */
  id: string;
  /** "<n>", the number other systems (ShipBob reference_id) use. */
  legacyId: string;
  /** "#1042" */
  name: string;
  email: string | null;
  createdAt: string;
  cancelledAt: string | null;
  cancelReason: ShopifyCancelReason | null;
  financialStatus: ShopifyFinancialStatus;
  fulfillmentStatus: ShopifyFulfillmentStatus;
  total: Money;
  totalRefunded: Money;
  refunds: ShopifyRefundView[];
  /** Authorizations not yet captured or voided. Shopify refuses orderCancel while any exist. */
  hasPendingAuthorization: boolean;
}

export interface ShopifyPort {
  getOrder(orderId: string): Promise<ShopifyOrderView>;
  /**
   * orderCancel with refundMethod originalPaymentMethodsRefund (when refund), restock and notifyCustomer.
   * Returns the job id to poll. Throws PortError 'rejected' with code = OrderCancelUserErrorCode on userErrors.
   */
  cancelOrder(input: {
    orderId: string;
    reason: ShopifyCancelReason;
    refund: boolean;
    restock: boolean;
    notifyCustomer: boolean;
    /** Max 255 chars, not shown to the customer. The engine puts its run id here. */
    staffNote: string;
  }): Promise<{ jobId: string }>;
  /** node(id) on OrderCancelJobResult. */
  getCancelJob(jobId: string): Promise<{ done: boolean; status: ShopifyCancelJobStatus; errors: { code: string; message: string }[] }>;
  /**
   * refundCreate with @idempotent(key). Refunds `amount` to the original payment method (a refund transaction
   * whose parent is the order's sale or capture). Same key and same variables returns the original refund.
   */
  createRefund(input: { orderId: string; amount: Money; idempotencyKey: string; note: string; notify: boolean }): Promise<ShopifyRefundView>;
}

// ---------------------------------------------------------------- warehouse (ShipBob 2026-07 first)

/** ShipBob Orders.ShipmentViewModel.status, 2026-07. Picking and packing show up in status_details and in hold errors. */
export type ShipBobShipmentStatus =
  | 'None'
  | 'Processing'
  | 'Completed'
  | 'Exception'
  | 'OnHold'
  | 'Cancelled'
  | 'CleanSweeped'
  | 'LabeledCreated'
  | 'ImportReview';

export interface WarehouseShipmentView {
  id: number;
  status: ShipBobShipmentStatus;
  /** Names from status_details, e.g. "Picked", "Packed" when the simulator or ShipBob reports them. */
  statusDetails: string[];
  trackingNumber: string | null;
}

export interface WarehouseOrderView {
  provider: 'shipbob';
  /** ShipBob order id. */
  id: number;
  /** ShipBob reference_id, set to the Shopify legacy order id by the store integration. */
  referenceId: string;
  status: 'Processing' | 'Exception' | 'PartiallyFulfilled' | 'Fulfilled' | 'Cancelled' | 'ImportReview';
  shipments: WarehouseShipmentView[];
}

export interface PerShipmentResult {
  shipmentId: number;
  ok: boolean;
  /** ShipBob error code such as SHIPMENT_ALREADY_PACKED, SHIPMENT_SHIPPED, SHIPMENT_CANCELLED, CONFLICT. */
  code: string | null;
  message: string | null;
}

export interface WarehousePort {
  readonly provider: 'shipbob';
  /** GET /2026-07/order?ReferenceIds=<legacyId>. Null when the warehouse has no such order. */
  findOrder(referenceId: string): Promise<WarehouseOrderView | null>;
  /** POST /2026-07/shipment:bulkPlaceOnHold. Per shipment results; already on hold is an idempotent success. */
  holdShipments(shipmentIds: number[]): Promise<PerShipmentResult[]>;
  /** POST /2026-07/shipment:bulkReleaseHold. */
  releaseShipments(shipmentIds: number[]): Promise<PerShipmentResult[]>;
  /** POST /2026-07/order/{orderId}:cancel. Success, Failure or PartialSuccess with per shipment results. */
  cancelOrder(orderId: number): Promise<{ status: 'Success' | 'Failure' | 'PartialSuccess'; shipments: PerShipmentResult[] }>;
}

// ---------------------------------------------------------------- Gorgias REST

export interface GorgiasPort {
  /**
   * POST /api/tickets/{id}/messages with channel internal-note, from_agent true, via api, sender = the bot user,
   * external_id = the run id. Notes are not idempotent, so after an ambiguous failure the engine calls
   * hasNote before writing again.
   */
  addInternalNote(ticketId: number, note: { bodyText: string; bodyHtml: string; externalId: string }): Promise<{ messageId: number }>;
  /** GET /api/tickets/{id}: true when a message with this external_id is already on the ticket. */
  hasNote(ticketId: number, externalId: string): Promise<boolean>;
  /** POST /api/tickets/{id}/tags with {"names": [...]}. */
  addTags(ticketId: number, tags: string[]): Promise<void>;
}

export interface Ports {
  shopify: ShopifyPort;
  /** Null when the store does not use a connected warehouse (Shopify fulfils itself). */
  warehouse: WarehousePort | null;
  gorgias: GorgiasPort;
}

// ---------------------------------------------------------------- the action contract (what Gorgias sends and gets)

/**
 * Body the Gorgias Custom Action HTTP step POSTs. Field names are snake_case because the merchant types them
 * into the action's JSON body with Gorgias variables (see docs/gorgias-setup.md).
 */
export interface CancelRequest {
  ticket_id: number;
  /** Shopify order id, numeric ("5123456789") or GID. */
  order_id: string;
  /** Email on the Gorgias ticket's customer. Must match the order's email. */
  customer_email: string;
  reason: ShopifyCancelReason;
  /** True when the shopper confirmed in the conversation ("Shopper must validate before action runs" is on). */
  shopper_confirmed: boolean;
}

export type OutcomeCode =
  | 'CANCELLED_REFUNDED'
  | 'CANCELLED_REFUND_PENDING'
  | 'ALREADY_CANCELLED'
  | 'NOT_CANCELLABLE_SHIPPED'
  | 'NOT_CANCELLABLE_AT_WAREHOUSE'
  | 'IN_PROGRESS'
  | 'HANDED_OVER';

export type HandoverReason =
  | 'NOT_CONFIRMED'
  | 'IDENTITY_MISMATCH'
  | 'REFUND_CAP'
  | 'SHOPIFY_CANCEL_FAILED'
  | 'REFUND_FAILED'
  | 'WAREHOUSE_CANCEL_FAILED'
  | 'WAREHOUSE_PARTIAL_CANCEL'
  | 'WAREHOUSE_EXCEPTION'
  | 'DEPENDENCY_DOWN'
  | 'STATE_UNKNOWN';

export type RefundState = 'NONE' | 'PENDING' | 'SUCCESS' | 'FAILED';
export type WarehouseState =
  | 'NOT_CONNECTED'
  | 'OPEN'
  | 'ON_HOLD'
  | 'CANCELLED'
  | 'PARTIALLY_CANCELLED'
  | 'IN_FULFILLMENT'
  | 'SHIPPED';

/**
 * JSON returned to the Gorgias HTTP step. Flat enough for Action output variables (JSONPath like $.outcome,
 * $.refund.status). `say_to_shopper` is factual and never claims more than the systems show.
 */
export interface ActionResponse {
  outcome: OutcomeCode;
  handover_reason: HandoverReason | null;
  say_to_shopper: string;
  order_name: string | null;
  shopify: { status: 'OPEN' | 'CANCELLED' | 'UNKNOWN' };
  refund: { status: RefundState; amount: string | null; currency: string | null };
  warehouse: { status: WarehouseState };
  /** True when calling the action again could finish the job without risk (no irreversible step is half done). */
  safe_to_retry: boolean;
  /** Set with IN_PROGRESS: when AI Agent's follow up should call again. */
  check_again_after_seconds: number | null;
  run_id: string;
}

// ---------------------------------------------------------------- merchant policy

export interface MerchantPolicy {
  storeName: string;
  /** AI refunds above this hand over (Gorgias's own refund caps do not apply to AI Agent). Null = no cap. */
  refundCap: Money | null;
  restock: boolean;
  notifyCustomer: boolean;
  /** When Shopify refuses the cancel after the warehouse hold is placed, keep the hold (nothing ships) and hand over. */
  keepHoldWhenShopifyRefuses: boolean;
  /** Time the synchronous response may take. Longer work continues in the background and answers IN_PROGRESS. */
  responseBudgetMs: number;
  /** Shown to shoppers for pending refunds. */
  pendingRefundWording: string;
  /** Statuses that mean the warehouse is past the point of cancelling. */
  tooLateStatuses: ShipBobShipmentStatus[];
}

export const DEFAULT_POLICY: MerchantPolicy = {
  storeName: 'Northwind Outfitters',
  refundCap: { amount: '400.00', currency: 'USD' },
  restock: true,
  notifyCustomer: true,
  keepHoldWhenShopifyRefuses: true,
  responseBudgetMs: 8000,
  pendingRefundWording: 'Banks usually show it within 5 to 10 business days.',
  tooLateStatuses: ['LabeledCreated', 'Completed'],
};

// ---------------------------------------------------------------- journal (idempotency, resume, single flight)

export type RunStatus = 'running' | 'background' | 'done';

export interface RunState {
  runId: string;
  idempotencyKey: string;
  attempt: number;
  status: RunStatus;
  /** Outputs of completed steps, keyed by step id, so a resumed run skips them. JSON serialisable. */
  steps: Record<string, unknown>;
  response: ActionResponse | null;
  updatedAt: number;
}

/**
 * Durable record of runs. The simulator uses an in memory store, the Worker a Durable Object per order.
 * withLock serialises work on one key, so two concurrent calls for the same order never run steps twice.
 */
export interface JournalStore {
  get(key: string): Promise<RunState | null>;
  put(state: RunState): Promise<void>;
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

// ---------------------------------------------------------------- tracing

export type StepId = string;
export type StepResultKind = 'ok' | 'skipped' | 'stopped' | 'failed' | 'unknown' | 'compensated';

export interface CallRecord {
  id: number;
  system: SystemId;
  target: CallTarget;
  method: string;
  url: string;
  /** GraphQL operation name for Shopify calls. */
  operationName: string | null;
  /** Parsed JSON body with secrets removed. */
  requestBody: unknown;
  /** Null when no response arrived. */
  status: number | null;
  responseBody: unknown;
  startedAt: number;
  endedAt: number;
  fault: FaultKind | null;
  /** Simulator only: whether the write took effect (true for reads that returned). Null on a real transport. */
  effectApplied: boolean | null;
}

export type TraceEvent =
  | { type: 'step_start'; at: number; step: StepId; title: string }
  | { type: 'call'; at: number; step: StepId; callId: number }
  | { type: 'step_end'; at: number; step: StepId; result: StepResultKind; detail: string }
  | { type: 'decision'; at: number; step: StepId; detail: string }
  | { type: 'compensation'; at: number; step: StepId; detail: string }
  | { type: 'respond'; at: number; outcome: OutcomeCode; via: ResponseVia }
  | { type: 'background'; at: number; detail: string };

export type ResponseVia = 'initial' | 'duplicate' | 'follow_up';

export interface NoteRecord {
  ticketId: number;
  bodyText: string;
  bodyHtml: string;
  at: number;
  /** False when Gorgias did not accept it within the budget (it is retried in the background). */
  written: boolean;
}

export interface Trace {
  runId: string;
  mode: RunMode;
  idempotencyKey: string;
  request: CancelRequest;
  startedAt: number;
  endedAt: number;
  events: TraceEvent[];
  calls: CallRecord[];
  responses: { at: number; via: ResponseVia; response: ActionResponse }[];
  /** The last response, after background work and follow ups. */
  final: ActionResponse;
  notes: NoteRecord[];
  tagsAdded: string[];
}

// ---------------------------------------------------------------- faults and scenarios

/**
 *   error_before_effect   5xx or connection refused, the server did nothing
 *   error_after_effect    the write happened, then the response was lost (timeout or 5xx after commit)
 *   throttled             429 or Shopify THROTTLED with Retry-After, nothing happened
 *   slow                  the call takes 6 s longer than usual (budget pressure)
 *   rejected              business refusal (Shopify userErrors, ShipBob 422 or per item failure)
 *   partial               ShipBob cancel returns PartialSuccess (one shipment fails)
 *   job_failed            Shopify orderCancel job ends FAILED
 *   job_slow              Shopify orderCancel job stays STARTED for 20 s
 *   refund_pending        the refund transaction stays PENDING
 *   refund_failed         the refund transaction ends FAILURE
 *   race_packed           the warehouse packs the shipment just before this call
 *   duplicate_call        AI Agent calls the action twice at once (applies to the whole action, target null)
 */
export type FaultKind =
  | 'error_before_effect'
  | 'error_after_effect'
  | 'throttled'
  | 'slow'
  | 'rejected'
  | 'partial'
  | 'job_failed'
  | 'job_slow'
  | 'refund_pending'
  | 'refund_failed'
  | 'race_packed'
  | 'duplicate_call';

export interface FaultSpec {
  /** Null only for duplicate_call. */
  target: CallTarget | null;
  kind: FaultKind;
  /** How many matching calls are affected, counted from the first. Default 1. */
  times?: number;
}

export interface OrderFixture {
  legacyId: string;
  name: string;
  email: string;
  createdAt: string;
  total: Money;
  lineItems: { sku: string; title: string; quantity: number; price: Money }[];
  financialStatus: ShopifyFinancialStatus;
  fulfillmentStatus: ShopifyFulfillmentStatus;
  cancelledAt: string | null;
  hasPendingAuthorization: boolean;
  gateway: 'shopify_payments' | 'paypal';
}

export interface WarehouseFixture {
  orderId: number;
  shipments: { id: number; status: ShipBobShipmentStatus; statusDetails: string[]; skus: string[] }[];
}

export interface Scenario {
  id: string;
  title: string;
  /** One or two plain sentences for the UI. */
  summary: string;
  order: OrderFixture;
  /** Null: the store ships without a connected warehouse. */
  warehouse: WarehouseFixture | null;
  ticket: { ticketId: number; customerEmail: string };
  request: CancelRequest;
  faults: FaultSpec[];
  policy?: Partial<MerchantPolicy>;
  /** Expected safe mode result, asserted by tests for named scenarios. */
  expect: { outcome: OutcomeCode; handoverReason: HandoverReason | null };
  group: 'basics' | 'warehouse' | 'shopify' | 'refund' | 'gorgias' | 'concurrency' | 'policy';
}

// ---------------------------------------------------------------- systems snapshot and invariants

export interface SystemsSnapshot {
  shopify: {
    cancelled: boolean;
    financialStatus: ShopifyFinancialStatus;
    fulfillmentStatus: ShopifyFulfillmentStatus;
    refunds: { id: string; amount: Money; status: ShopifyTransactionStatus }[];
    /** Sum of SUCCESS and PENDING refund transactions. */
    refundedOrPending: Money;
  };
  warehouse: null | {
    orderStatus: WarehouseOrderView['status'];
    shipments: { id: number; status: ShipBobShipmentStatus; onHold: boolean; statusDetails: string[] }[];
  };
  gorgias: { tags: string[]; internalNotes: string[] };
}

export type InvariantId =
  | 'money_once'
  | 'no_refund_and_ship'
  | 'no_cancel_after_pack'
  | 'one_note_on_stop'
  | 'truthful_reply'
  | 'idempotent'
  | 'no_leaked_hold'
  | 'answers_in_budget';

export interface InvariantResult {
  id: InvariantId;
  title: string;
  ok: boolean;
  detail: string;
}

export type RunMode = 'safe' | 'baseline';

export interface SimResult {
  scenario: Scenario;
  mode: RunMode;
  seed: number;
  before: SystemsSnapshot;
  after: SystemsSnapshot;
  trace: Trace;
  invariants: InvariantResult[];
}

// ---------------------------------------------------------------- simulator world (src/sim)

export interface SimWorld {
  clock: Clock;
  /** Routes by host: *.myshopify.com, api.shipbob.com, *.gorgias.com. Applies the scenario faults, records calls. */
  transport: Transport;
  snapshot(): SystemsSnapshot;
  calls(): CallRecord[];
  /**
   * Ports built from the real adapters over this world's transport. Each port method makes exactly one HTTP call.
   * `sink` receives the CallRecord of every call made through these ports (one ports object per invocation, so
   * overlapping runs never mix their calls). All calls also land in calls().
   */
  ports(sink?: (call: CallRecord) => void): Ports;
}

export interface CreateWorldOptions {
  scenario: Scenario;
  seed: number;
}

export type CreateWorld = (opts: CreateWorldOptions) => SimWorld;

// ---------------------------------------------------------------- report (scripts/report.ts writes, web reads)

export interface ModeTally {
  runs: number;
  /** Runs with at least one failed invariant. */
  failures: number;
  byInvariant: Partial<Record<InvariantId, number>>;
}

export interface ReportJson {
  generatedAt: string;
  gitRev: string;
  scenarios: {
    id: string;
    title: string;
    group: Scenario['group'];
    expected: Scenario['expect'];
    safe: { outcome: OutcomeCode; handoverReason: HandoverReason | null; failed: InvariantId[]; firstResponseMs: number };
    baseline: { outcome: OutcomeCode; handoverReason: HandoverReason | null; failed: InvariantId[] };
  }[];
  matrix: {
    target: CallTarget;
    fault: FaultKind;
    times: number;
    base: 'one-shipment' | 'two-shipments';
    safe: ModeTally;
    baseline: ModeTally;
  }[];
  fuzz: { seedFrom: number; seedTo: number; safe: ModeTally; baseline: ModeTally };
  schema: { shopifyVersion: string; operations: { name: string; valid: boolean; errors: string[] }[] };
}

// ---------------------------------------------------------------- engine dependencies (shared by simulate and the Worker)

export interface IdSource {
  /** Unique run id. Deterministic in simulations (derived from the seed). */
  runId(): string;
}

/**
 * One recorder per invocation. The engine marks step boundaries and decisions; the ports' sink feeds it the
 * CallRecords, which it attaches to the current step as 'call' events.
 */
export interface TraceRecorder {
  setStep(step: StepId | null): void;
  event(e: TraceEvent): void;
  call(c: CallRecord): void;
  events(): TraceEvent[];
  calls(): CallRecord[];
}

export interface EngineDeps {
  ports: Ports;
  clock: Clock;
  journal: JournalStore;
  policy: MerchantPolicy;
  ids: IdSource;
  recorder: TraceRecorder;
  /** Used in the idempotency key, e.g. "northwind.myshopify.com". */
  shopDomain: string;
}

/**
 * The action entry point (src/core/engine.ts). Resolves with the synchronous response once it is ready (at the
 * latest when the response budget runs out). `settled` resolves with the full Trace when all work, including
 * background continuation and note retries, has finished.
 */
export type HandleCancel = (
  request: CancelRequest,
  deps: EngineDeps,
  via?: ResponseVia,
) => Promise<{ response: ActionResponse; settled: Promise<Trace> }>;
