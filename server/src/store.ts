import { randomUUID } from 'node:crypto';
import type {
  Item,
  LiveEvent,
  SortField,
  SortOrder,
  Status,
  SummaryResponse,
} from '@live-dashboard/shared';
import { MAX_PAGE_SIZE, STATUSES } from '@live-dashboard/shared';
import {
  InvalidCursorError,
  compareItemToCursor,
  compareItems,
  decodeCursor,
  encodeCursor,
  matchesFilters,
  normalizeLimit,
  sortValueOf,
} from './pagination';
import { hashSeed, mulberry32 } from './prng';

export interface StoreOptions {
  epoch?: string;
  lastEventId?: number;
  nextItemNumber?: number;
  ringBufferSize?: number;
  items?: Iterable<Item>;
  events?: LiveEvent[];
  now?: () => number;
}

export interface ItemQuery {
  status?: Status;
  q?: string;
  sort: SortField;
  order: SortOrder;
  cursor?: string;
  limit?: number;
}

export interface PersistedState {
  version: 1;
  epoch: string;
  lastEventId: number;
  nextItemNumber: number;
  items: Item[];
  events: LiveEvent[];
}

function formatNumber(value: number): string {
  return String(value).padStart(4, '0');
}

function itemIdFor(value: number): string {
  return `item-${formatNumber(value)}`;
}

function itemNameFor(value: number): string {
  return `Item ${formatNumber(value)}`;
}

function pickStatus(roll: number): Status {
  if (roll < 0.55) return 'active';
  if (roll < 0.75) return 'pending';
  if (roll < 0.85) return 'blocked';
  return 'done';
}

export class Store {
  readonly epoch: string;
  readonly ringBufferSize: number;
  private readonly now: () => number;
  private readonly items = new Map<string, Item>();
  private events: LiveEvent[] = [];
  private lastEventId: number;
  private lastEventAt: number | null = null;
  private nextItemNumberValue: number;

  constructor(options: StoreOptions = {}) {
    this.epoch = options.epoch ?? randomUUID();
    this.ringBufferSize = Math.max(1, options.ringBufferSize ?? 10_000);
    this.now = options.now ?? Date.now;
    this.lastEventId = options.lastEventId ?? 0;
    this.nextItemNumberValue = options.nextItemNumber ?? 1;

    if (options.items) {
      for (const item of options.items) {
        this.items.set(item.id, { ...item });
        const match = /^item-(\d+)$/.exec(item.id);
        if (match) {
          this.nextItemNumberValue = Math.max(this.nextItemNumberValue, Number(match[1]) + 1);
        }
      }
    }

    if (options.events?.length) {
      this.events = options.events.slice(-this.ringBufferSize).map((event) => ({ ...event }));
      const last = this.events[this.events.length - 1];
      if (last) {
        this.lastEventId = Math.max(this.lastEventId, last.eventId);
        this.lastEventAt = Date.parse(last.at);
      }
    }
  }

  get size(): number {
    return this.items.size;
  }

  get bufferSize(): number {
    return this.events.length;
  }

  get currentEventId(): number {
    return this.lastEventId;
  }

  get lastEventTimestamp(): number | null {
    return this.lastEventAt;
  }

  allItems(): Item[] {
    return [...this.items.values()];
  }

  getItem(id: string): Item | undefined {
    return this.items.get(id);
  }

  seed(count: number, seedValue: number): void {
    if (this.items.size > 0) return;
    const rng = mulberry32(hashSeed(seedValue ^ 0x51f15e));
    const now = this.now();

    for (let index = 1; index <= count; index += 1) {
      const id = itemIdFor(index);
      const item: Item = {
        id,
        name: itemNameFor(index),
        status: pickStatus(rng()),
        amount: Math.round(100 + rng() * 9_900),
        updatedAt: new Date(now - Math.floor(rng() * 3_600_000)).toISOString(),
        version: 1,
      };
      this.items.set(id, item);
    }
    this.nextItemNumberValue = count + 1;
  }

  allocateItemId(): { id: string; name: string; number: number } {
    let number = this.nextItemNumberValue;
    let id = itemIdFor(number);
    while (this.items.has(id)) {
      number += 1;
      id = itemIdFor(number);
    }
    this.nextItemNumberValue = number + 1;
    return { id, name: itemNameFor(number), number };
  }

  createItem(fields: { id: string; name: string; status: Status; amount: number }): {
    item: Item;
    event: LiveEvent;
  } {
    if (this.items.has(fields.id)) {
      throw new Error(`Item ${fields.id} already exists`);
    }
    const item: Item = {
      ...fields,
      updatedAt: new Date(this.now()).toISOString(),
      version: 1,
    };
    this.items.set(item.id, item);
    const event = this.recordEvent({
      type: 'item.created',
      itemId: item.id,
      version: item.version,
      item,
      at: item.updatedAt,
    });
    return { item, event };
  }

  updateItem(
    id: string,
    patch: Partial<Pick<Item, 'name' | 'status' | 'amount'>>,
  ): { item: Item; event: LiveEvent } | null {
    const existing = this.items.get(id);
    if (!existing) return null;
    const item: Item = {
      ...existing,
      ...patch,
      version: existing.version + 1,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.items.set(id, item);
    const event = this.recordEvent({
      type: 'item.updated',
      itemId: id,
      version: item.version,
      item,
      previousStatus: existing.status,
      at: item.updatedAt,
    });
    return { item, event };
  }

  deleteItem(id: string): { item: Item; event: LiveEvent } | null {
    const existing = this.items.get(id);
    if (!existing) return null;
    this.items.delete(id);
    const event = this.recordEvent({
      type: 'item.deleted',
      itemId: id,
      version: existing.version + 1,
      item: existing,
      previousStatus: existing.status,
      at: new Date(this.now()).toISOString(),
    });
    return { item: existing, event };
  }

  private recordEvent(input: Omit<LiveEvent, 'eventId'>): LiveEvent {
    const event: LiveEvent = { eventId: this.lastEventId + 1, ...input };
    this.lastEventId = event.eventId;
    this.lastEventAt = Date.parse(event.at);
    this.events.push(event);
    if (this.events.length > this.ringBufferSize) {
      this.events.splice(0, this.events.length - this.ringBufferSize);
    }
    return event;
  }

  canResume(lastEventId: number): boolean {
    if (!Number.isInteger(lastEventId) || lastEventId < 0) return false;
    if (lastEventId > this.lastEventId) return false;
    if (lastEventId === this.lastEventId) return true;
    const firstBuffered = this.events[0]?.eventId ?? this.lastEventId + 1;
    return lastEventId >= firstBuffered - 1;
  }

  eventsAfter(lastEventId: number): LiveEvent[] {
    return this.events.filter((event) => event.eventId > lastEventId).map((event) => ({ ...event }));
  }

  getPage(query: ItemQuery) {
    const filtered = this.allItems().filter((item) => matchesFilters(item, query.status, query.q));
    filtered.sort((a, b) => compareItems(a, b, query.sort, query.order));
    const total = filtered.length;
    const limit = Math.min(MAX_PAGE_SIZE, normalizeLimit(query.limit));

    let start = 0;
    if (query.cursor) {
      const cursor = decodeCursor(query.cursor);
      if (cursor.sort !== query.sort || cursor.order !== query.order) {
        throw new InvalidCursorError();
      }
      let low = 0;
      let high = filtered.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const item = filtered[mid];
        if (item && compareItemToCursor(item, cursor) <= 0) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
      start = low;
    }

    const pageItems = filtered.slice(start, start + limit);
    const lastItem = pageItems[pageItems.length - 1];
    const nextCursor =
      start + limit < total && lastItem
        ? encodeCursor({
            sort: query.sort,
            order: query.order,
            v: sortValueOf(lastItem, query.sort),
            id: lastItem.id,
          })
        : null;

    return {
      items: pageItems,
      nextCursor,
      total,
      summary: this.getSummary().byStatus,
      asOfEventId: this.lastEventId,
      epoch: this.epoch,
    };
  }

  getSummary(): SummaryResponse {
    const byStatus = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<
      Status,
      number
    >;
    for (const item of this.items.values()) {
      byStatus[item.status] += 1;
    }
    return {
      total: this.items.size,
      byStatus,
      asOfEventId: this.lastEventId,
      epoch: this.epoch,
    };
  }

  serialize(): PersistedState {
    return {
      version: 1,
      epoch: this.epoch,
      lastEventId: this.lastEventId,
      nextItemNumber: this.nextItemNumberValue,
      items: this.allItems(),
      events: this.events.map((event) => ({ ...event })),
    };
  }

  static fromSnapshot(snapshot: PersistedState, options: Pick<StoreOptions, 'ringBufferSize' | 'now'> = {}): Store {
    return new Store({
      epoch: snapshot.epoch,
      lastEventId: snapshot.lastEventId,
      nextItemNumber: snapshot.nextItemNumber,
      items: snapshot.items,
      events: snapshot.events,
      ringBufferSize: options.ringBufferSize,
      now: options.now,
    });
  }
}
