/**
 * Shared protocol contract between the Fastify server and the Vue client.
 * This package is source-only: tsup bundles it for the server and Vite for the web app.
 */

export const STATUSES = ['active', 'pending', 'blocked', 'done'] as const;
export type Status = (typeof STATUSES)[number];

export function isStatus(value: unknown): value is Status {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

export interface Item {
  id: string;
  name: string;
  status: Status;
  amount: number;
  updatedAt: string;
  version: number;
}

export const SORT_FIELDS = ['id', 'name', 'status', 'amount', 'updatedAt'] as const;
export type SortField = (typeof SORT_FIELDS)[number];
export type SortOrder = 'asc' | 'desc';

export function isSortField(value: unknown): value is SortField {
  return typeof value === 'string' && (SORT_FIELDS as readonly string[]).includes(value);
}

/** Shared filter used by both the server query and the client live reducer. */
export function matchesItem(item: Item, status?: Status, q?: string): boolean {
  if (status && item.status !== status) return false;
  const needle = q?.trim().toLowerCase();
  if (needle && !item.name.toLowerCase().includes(needle) && !item.id.toLowerCase().includes(needle)) {
    return false;
  }
  return true;
}

function compareRawValue(
  aValue: string | number,
  bValue: string | number,
  sort: SortField,
): number {
  if (sort === 'amount') return Number(aValue) - Number(bValue);
  if (sort === 'updatedAt') return Date.parse(String(aValue)) - Date.parse(String(bValue));
  return String(aValue).localeCompare(String(bValue));
}

/** Stable comparator: the id tie-breaker matches the server keyset cursor. */
export function compareItems(a: Item, b: Item, sort: SortField, order: SortOrder): number {
  const base = compareRawValue(a[sort], b[sort], sort);
  const withTieBreak = base !== 0 ? base : a.id.localeCompare(b.id);
  return order === 'asc' ? withTieBreak : -withTieBreak;
}

export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 1000;
export const INITIAL_WINDOW_SIZE = 1000;
export const MAX_PAUSE_BUFFER = 10_000;

export type EventType = 'item.created' | 'item.updated' | 'item.deleted';

/**
 * Event envelope used by both the ring buffer and WebSocket batches.
 * `item` is always the new item for created/updated and the deleted snapshot for deleted.
 * `previousStatus` lets the client keep summary counters accurate even for rows outside the loaded window.
 */
export interface LiveEvent {
  eventId: number;
  type: EventType;
  itemId: string;
  version: number;
  item?: Item;
  previousStatus?: Status;
  at: string;
}

/**
 * GET /api/items response. `asOfEventId` is the server event position at snapshot time.
 * `summary` is the global by-status counter snapshot taken at the same event position,
 * so the client can bootstrap items, filter total and summary without a second request
 * (and without double-counting events that happen between two requests).
 */
export interface ItemsResponse {
  items: Item[];
  nextCursor: string | null;
  /** Number of items matching the active filter. */
  total: number;
  /** Global counters by status across all items, ignoring the active filter. */
  summary: Record<Status, number>;
  asOfEventId: number;
  epoch: string;
}

export interface SummaryResponse {
  total: number;
  byStatus: Record<Status, number>;
  asOfEventId: number;
  epoch: string;
}

export interface MetricsResponse {
  wsClients: number;
  eventsGenerated: number;
  eventsSent: number;
  batchesSent: number;
  lagMs: number;
  bufferSize: number;
  lastEventId: number;
  epoch: string;
  generatorPaused: boolean;
  uptimeSec: number;
}

export interface HealthResponse {
  status: 'ok';
  uptimeSec: number;
  wsClients: number;
  epoch: string;
}

// ---------------------------------------------------------------------------
// WebSocket messages
// ---------------------------------------------------------------------------

export interface HelloMessage {
  type: 'hello';
  epoch: string;
  lastEventId: number;
  /** true when the client must refetch REST before applying live events */
  resyncRequired: boolean;
  serverTime: string;
}

export interface BatchMessage {
  type: 'batch';
  events: LiveEvent[];
}

export interface ReplayMessage {
  type: 'replay';
  events: LiveEvent[];
}

export interface ResyncRequiredMessage {
  type: 'resync-required';
  lastEventId: number;
}

export interface PingMessage {
  type: 'ping';
  t: number;
}

export interface PongMessage {
  type: 'pong';
  t: number;
}

export type ServerMessage =
  | HelloMessage
  | BatchMessage
  | ReplayMessage
  | ResyncRequiredMessage
  | PingMessage
  | PongMessage;

export interface ClientPongMessage {
  type: 'pong';
  t?: number;
}

export type ClientMessage = ClientPongMessage;
