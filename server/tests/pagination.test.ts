import type { Item, SortField, SortOrder, Status } from '@live-dashboard/shared';
import { describe, expect, it } from 'vitest';
import {
  InvalidCursorError,
  compareItemToCursor,
  decodeCursor,
  encodeCursor,
  normalizeLimit,
  sortValueOf,
} from '../src/pagination';
import { Store } from '../src/store';

function makeStore(): Store {
  const store = new Store({ ringBufferSize: 100, now: () => 1_700_000_000_000 });
  store.seed(25, 7);
  return store;
}

function collectAll(
  store: Store,
  query: { sort: SortField; order: SortOrder; status?: Status; q?: string; limit: number },
): Item[] {
  const items: Item[] = [];
  let cursor: string | undefined;
  let guard = 0;
  do {
    const page = store.getPage({ ...query, cursor });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
    guard += 1;
    expect(guard).toBeLessThan(100);
  } while (cursor);
  return items;
}

describe('cursor pagination', () => {
  it('walks all rows without gaps or duplicates', () => {
    const store = makeStore();
    const all = collectAll(store, { sort: 'id', order: 'asc', limit: 4 });
    expect(all).toHaveLength(25);
    expect(new Set(all.map((item) => item.id)).size).toBe(25);
    expect(all.map((item) => item.id)).toEqual(
      [...all].map((item) => item.id).sort((a, b) => a.localeCompare(b)),
    );
  });

  it('supports sorting by amount descending across pages', () => {
    const store = makeStore();
    const all = collectAll(store, { sort: 'amount', order: 'desc', limit: 6 });
    expect(all).toHaveLength(25);
    for (let i = 1; i < all.length; i += 1) {
      expect(all[i - 1]!.amount).toBeGreaterThanOrEqual(all[i]!.amount);
    }
  });

  it('supports sorting by name, status and updatedAt', () => {
    const store = makeStore();
    for (const sort of ['name', 'status', 'updatedAt'] as SortField[]) {
      const all = collectAll(store, { sort, order: 'asc', limit: 5 });
      expect(all).toHaveLength(25);
      expect(new Set(all.map((item) => item.id)).size).toBe(25);
    }
  });

  it('filters by status and search query', () => {
    const store = makeStore();
    const active = store.getPage({ status: 'active', sort: 'id', order: 'asc', limit: 100 });
    expect(active.items.length).toBeGreaterThan(0);
    expect(active.items.every((item) => item.status === 'active')).toBe(true);
    expect(active.total).toBe(active.items.length);

    const search = store.getPage({ q: 'Item 0007', sort: 'id', order: 'asc', limit: 100 });
    expect(search.items.map((item) => item.id)).toEqual(['item-0007']);
    expect(search.total).toBe(1);

    const byId = store.getPage({ q: 'item-0012', sort: 'id', order: 'asc', limit: 100 });
    expect(byId.items.map((item) => item.id)).toEqual(['item-0012']);
  });

  it('returns nextCursor only when more rows exist', () => {
    const store = makeStore();
    const first = store.getPage({ sort: 'id', order: 'asc', limit: 25 });
    expect(first.nextCursor).toBeNull();
    const small = store.getPage({ sort: 'id', order: 'asc', limit: 24 });
    expect(small.nextCursor).not.toBeNull();
    const last = store.getPage({ sort: 'id', order: 'asc', limit: 24, cursor: small.nextCursor ?? undefined });
    expect(last.items).toHaveLength(1);
    expect(last.nextCursor).toBeNull();
  });

  it('rejects malformed or mismatched cursors', () => {
    const store = makeStore();
    expect(() => store.getPage({ sort: 'id', order: 'asc', limit: 5, cursor: 'not-a-cursor' })).toThrow(
      InvalidCursorError,
    );
    const page = store.getPage({ sort: 'id', order: 'asc', limit: 5 });
    expect(() =>
      store.getPage({ sort: 'name', order: 'asc', limit: 5, cursor: page.nextCursor ?? '' }),
    ).toThrow(InvalidCursorError);
  });

  it('comparator matches cursor tie-breaking for synthetic cursor items', () => {
    const store = makeStore();
    const page = store.getPage({ sort: 'name', order: 'desc', limit: 3 });
    const last = page.items[2]!;
    const cursor = decodeCursor(page.nextCursor ?? '');
    expect(cursor.id).toBe(last.id);
    expect(cursor.v).toBe(sortValueOf(last, 'name'));
    const next = store.getPage({ sort: 'name', order: 'desc', limit: 3, cursor: page.nextCursor ?? '' });
    expect(next.items[0]?.id).not.toBe(last.id);
    expect(compareItemToCursor(next.items[0]!, cursor)).toBeGreaterThan(0);
  });

  it('encodes opaque base64url cursors and normalizes limits', () => {
    const encoded = encodeCursor({ sort: 'amount', order: 'desc', v: 100, id: 'item-0001' });
    expect(encoded).not.toMatch(/[+/=]/);
    expect(decodeCursor(encoded)).toEqual({ sort: 'amount', order: 'desc', v: 100, id: 'item-0001' });
    expect(normalizeLimit(undefined)).toBe(100);
    expect(normalizeLimit('0')).toBe(1);
    expect(normalizeLimit('99999')).toBe(1000);
    expect(normalizeLimit('abc')).toBe(100);
  });
});
