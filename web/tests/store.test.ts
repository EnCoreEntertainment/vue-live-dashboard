import type {
  EventType,
  Item,
  ItemsResponse,
  LiveEvent,
  Status,
} from '@live-dashboard/shared';
import { MAX_PAUSE_BUFFER, STATUSES } from '@live-dashboard/shared';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/api', () => ({
  fetchItems: vi.fn(),
}));

import { fetchItems } from '../src/api';
import { useItemsStore } from '../src/stores/items';

const mockedFetchItems = vi.mocked(fetchItems);
const EPOCH = 'epoch-1';

function makeItem(id: string, overrides: Partial<Item> = {}): Item {
  return {
    id,
    name: `Item ${id}`,
    status: 'active',
    amount: 100,
    updatedAt: '2026-01-01T10:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

function makeEvent(
  eventId: number,
  type: EventType,
  item: Item,
  previousStatus?: Status,
): LiveEvent {
  return {
    eventId,
    type,
    itemId: item.id,
    version: item.version,
    item,
    previousStatus,
    at: '2026-01-01T10:00:00.000Z',
  };
}

function makeSummary(byStatus: Partial<Record<Status, number>> = {}): Record<Status, number> {
  return Object.fromEntries(
    STATUSES.map((status) => [status, byStatus[status] ?? 0]),
  ) as Record<Status, number>;
}

function makePage(items: Item[], overrides: Partial<ItemsResponse> = {}): ItemsResponse {
  return {
    items,
    nextCursor: null,
    total: items.length,
    summary: makeSummary(),
    asOfEventId: 0,
    epoch: EPOCH,
    ...overrides,
  };
}

async function setupStore(
  items: Item[],
  options: {
    total?: number;
    nextCursor?: string | null;
    asOfEventId?: number;
    epoch?: string;
    summary?: Partial<Record<Status, number>>;
    filterStatus?: Status | '';
  } = {},
) {
  const store = useItemsStore();
  if (options.filterStatus !== undefined) store.filters.status = options.filterStatus;
  mockedFetchItems.mockResolvedValueOnce(
    makePage(items, {
      total: options.total ?? items.length,
      nextCursor: options.nextCursor ?? null,
      asOfEventId: options.asOfEventId ?? 0,
      epoch: options.epoch ?? EPOCH,
      summary: makeSummary(options.summary),
    }),
  );
  await store.loadInitial();
  return store;
}

beforeEach(() => {
  setActivePinia(createPinia());
  mockedFetchItems.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('items store — initial load', () => {
  it('loads the first 1000-row window and stores summary, cursor and position', async () => {
    const a = makeItem('item-0002', { status: 'pending' });
    const b = makeItem('item-0001', { status: 'active' });
    const store = await setupStore([a, b], {
      total: 1500,
      nextCursor: 'cursor-1',
      asOfEventId: 17,
      summary: { active: 900, pending: 400, blocked: 50, done: 150 },
    });

    expect(mockedFetchItems).toHaveBeenCalledTimes(1);
    expect(mockedFetchItems.mock.calls[0]?.[0]).toEqual({
      status: '',
      q: '',
      sort: 'id',
      order: 'asc',
      limit: 1000,
    });
    expect(mockedFetchItems.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);

    expect(store.items.map((item) => item.id)).toEqual(['item-0001', 'item-0002']);
    expect(store.loaded).toBe(2);
    expect(store.total).toBe(1500);
    expect(store.hasMore).toBe(true);
    expect(store.summary).toEqual({ active: 900, pending: 400, blocked: 50, done: 150 });
    expect(store.summaryTotal).toBe(1500);
    expect(store.lastEventId).toBe(17);
    expect(store.epoch).toBe(EPOCH);
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
    expect(store.debugSnapshot()).toEqual({
      lastEventId: 17,
      epoch: EPOCH,
      loaded: 2,
      total: 1500,
      paused: false,
      reloadCount: 1,
      duplicatesSkipped: 0,
      summary: { active: 900, pending: 400, blocked: 50, done: 150 },
      items: [
        { id: 'item-0001', version: 1, status: 'active' },
        { id: 'item-0002', version: 1, status: 'pending' },
      ],
    });
  });

  it('surfaces an error when the initial request fails', async () => {
    const store = useItemsStore();
    mockedFetchItems.mockRejectedValueOnce(new Error('network down'));
    await store.loadInitial();
    expect(store.loading).toBe(false);
    expect(store.error).toContain('network down');
    expect(store.items).toEqual([]);
  });
});

describe('items store — live events', () => {
  it('applies ordered batches, deduplicates event ids and updates views', async () => {
    const a = makeItem('item-0001');
    const store = await setupStore([a], { summary: { active: 1, pending: 0, blocked: 0, done: 0 } });
    const created = makeEvent(1, 'item.created', makeItem('item-0002'));
    const updated = makeEvent(
      2,
      'item.updated',
      makeItem('item-0002', { status: 'pending', version: 2 }),
      'active',
    );

    store.applyEvents([created, created, updated, updated]);

    expect(store.lastEventId).toBe(2);
    expect(store.duplicatesSkipped).toBe(2);
    expect(store.items).toHaveLength(2);
    expect(store.items[1]).toMatchObject({ id: 'item-0002', status: 'pending', version: 2 });
    expect(store.summary).toEqual({ active: 1, pending: 1, blocked: 0, done: 0 });
    expect(store.total).toBe(2);
    expect(store.highlighted.has('item-0002')).toBe(true);
  });

  it('requests a resync when an event id gap is detected', async () => {
    const a = makeItem('item-0001');
    const store = await setupStore([a], { asOfEventId: 5, summary: { active: 1 } });

    store.applyEvents([
      makeEvent(7, 'item.updated', makeItem('item-0001', { amount: 999, version: 2 }), 'active'),
    ]);

    expect(store.resyncRequested).toBe(1);
    expect(store.lastEventId).toBe(5);
    expect(store.items[0]?.version).toBe(1);
    expect(store.items[0]?.amount).toBe(100);
  });

  it('ignores updates with a stale item version', async () => {
    const a = makeItem('item-0001', { version: 3, amount: 100 });
    const store = await setupStore([a], { summary: { active: 1 } });

    store.applyEvents([
      makeEvent(1, 'item.updated', makeItem('item-0001', { version: 3, amount: 999 }), 'active'),
    ]);

    expect(store.lastEventId).toBe(1);
    expect(store.items[0]?.amount).toBe(100);
    expect(store.total).toBe(1);
  });

  it('filters live events against the active filter and adjusts total', async () => {
    const a = makeItem('item-0001');
    const b = makeItem('item-0002');
    const store = await setupStore([a, b], {
      filterStatus: 'active',
      total: 2,
      summary: { active: 2 },
    });

    const c = makeItem('item-0003', { status: 'pending' });
    const d = makeItem('item-0004', { status: 'active' });
    store.applyEvents([
      makeEvent(1, 'item.created', c),
      makeEvent(2, 'item.created', d),
    ]);
    expect(store.items.map((item) => item.id)).toEqual(['item-0001', 'item-0002', 'item-0004']);
    expect(store.total).toBe(3);
    expect(store.summary).toEqual({ active: 3, pending: 1, blocked: 0, done: 0 });

    store.applyEvents([
      makeEvent(3, 'item.updated', makeItem('item-0001', { status: 'pending', version: 2 }), 'active'),
    ]);
    expect(store.items.map((item) => item.id)).toEqual(['item-0002', 'item-0004']);
    expect(store.total).toBe(2);
    expect(store.summary).toEqual({ active: 2, pending: 2, blocked: 0, done: 0 });

    // item-0003 was outside the visible window; it becomes matching after an update.
    store.applyEvents([
      makeEvent(4, 'item.updated', makeItem('item-0003', { status: 'active', version: 2 }), 'pending'),
    ]);
    expect(store.items.map((item) => item.id)).toEqual([
      'item-0002',
      'item-0003',
      'item-0004',
    ]);
    expect(store.total).toBe(3);
    expect(store.summary).toEqual({ active: 3, pending: 1, blocked: 0, done: 0 });

    store.applyEvents([
      makeEvent(5, 'item.deleted', makeItem('item-0004', { version: 2 }), 'active'),
    ]);
    expect(store.items.map((item) => item.id)).toEqual(['item-0002', 'item-0003']);
    expect(store.total).toBe(2);
    expect(store.summary).toEqual({ active: 2, pending: 1, blocked: 0, done: 0 });
  });

  it('updates global summary for events about rows outside the loaded window', async () => {
    const a = makeItem('item-0001');
    const store = await setupStore([a], {
      total: 5,
      summary: { active: 3, pending: 2 },
    });

    store.applyEvents([
      makeEvent(1, 'item.updated', makeItem('item-9999', { status: 'done', version: 2 }), 'active'),
    ]);
    expect(store.items).toHaveLength(1);
    expect(store.total).toBe(5);
    expect(store.summary).toEqual({ active: 2, pending: 2, blocked: 0, done: 1 });

    store.applyEvents([makeEvent(2, 'item.created', makeItem('item-0002'))]);
    expect(store.items).toHaveLength(2);
    expect(store.total).toBe(6);
    expect(store.summary).toEqual({ active: 3, pending: 2, blocked: 0, done: 1 });
  });
});

describe('items store — pause / resume', () => {
  it('buffers events while paused and applies them on resume', async () => {
    const a = makeItem('item-0001');
    const store = await setupStore([a], { summary: { active: 1 } });

    store.pause();
    expect(store.paused).toBe(true);
    const created = makeEvent(1, 'item.created', makeItem('item-0002'));
    const updated = makeEvent(
      2,
      'item.updated',
      makeItem('item-0002', { status: 'pending', version: 2 }),
      'active',
    );
    store.applyEvents([created]);
    store.applyEvents([updated]);

    expect(store.pausedCount).toBe(2);
    expect(store.items).toHaveLength(1);
    expect(store.lastEventId).toBe(0);
    expect(store.summary).toEqual({ active: 1, pending: 0, blocked: 0, done: 0 });

    store.resume();
    expect(store.paused).toBe(false);
    expect(store.pausedCount).toBe(0);
    expect(store.items).toHaveLength(2);
    expect(store.items[1]).toMatchObject({ id: 'item-0002', status: 'pending', version: 2 });
    expect(store.lastEventId).toBe(2);
    expect(store.summary).toEqual({ active: 1, pending: 1, blocked: 0, done: 0 });
    expect(store.total).toBe(2);
  });

  it('toggles pause and requests resync when the pause buffer overflows', async () => {
    const a = makeItem('item-0001');
    const store = await setupStore([a], { summary: { active: 1 } });

    store.togglePause();
    expect(store.paused).toBe(true);
    store.togglePause();
    expect(store.paused).toBe(false);

    store.pause();
    const events: LiveEvent[] = [];
    for (let index = 1; index <= MAX_PAUSE_BUFFER + 1; index += 1) {
      events.push(
        makeEvent(index, 'item.created', makeItem(`item-${String(index).padStart(5, '0')}`)),
      );
    }
    store.applyEvents(events);

    expect(store.resyncRequested).toBe(1);
    expect(store.pausedCount).toBe(0);
    expect(store.paused).toBe(true);
    store.togglePause();
    expect(store.paused).toBe(false);
  });
});

describe('items store — snapshot consistency', () => {
  it('defers events that arrive during the REST snapshot and applies only newer ones', async () => {
    const store = useItemsStore();
    const a = makeItem('item-0001');
    let resolveItems!: (value: ItemsResponse) => void;
    mockedFetchItems.mockReturnValueOnce(
      new Promise<ItemsResponse>((resolve) => {
        resolveItems = resolve;
      }),
    );

    const loading = store.loadInitial();
    // Events that arrive while the snapshot request is in flight must be buffered.
    store.applyEvents([makeEvent(1, 'item.created', makeItem('item-0002'))]);
    expect(store.items).toHaveLength(0);
    expect(store.lastEventId).toBe(0);

    resolveItems(
      makePage([a], { asOfEventId: 0, total: 1, summary: makeSummary({ active: 1 }) }),
    );
    await loading;

    // Summary from the page response (active: 1) plus the deferred create → active: 2, not 3.
    expect(store.items.map((item) => item.id)).toEqual(['item-0001', 'item-0002']);
    expect(store.lastEventId).toBe(1);
    expect(store.total).toBe(2);
    expect(store.summary).toEqual({ active: 2, pending: 0, blocked: 0, done: 0 });
    expect(store.resyncRequested).toBe(0);
  });

  it('counts an update once when it arrives during the snapshot and changes status', async () => {
    const store = useItemsStore();
    const a = makeItem('item-0001', { status: 'active' });
    let resolveItems!: (value: ItemsResponse) => void;
    mockedFetchItems.mockReturnValueOnce(
      new Promise<ItemsResponse>((resolve) => {
        resolveItems = resolve;
      }),
    );

    const loading = store.loadInitial();
    store.applyEvents([
      makeEvent(1, 'item.updated', makeItem('item-0001', { status: 'done', version: 2 }), 'active'),
    ]);

    resolveItems(
      makePage([a], {
        asOfEventId: 0,
        total: 1,
        summary: makeSummary({ active: 1 }),
      }),
    );
    await loading;

    expect(store.items[0]).toMatchObject({ id: 'item-0001', status: 'done', version: 2 });
    expect(store.summary).toEqual({ active: 0, pending: 0, blocked: 0, done: 1 });
    expect(store.lastEventId).toBe(1);
  });

  it('drops deferred events already included in the snapshot and resyncs on a gap', async () => {
    const store = useItemsStore();
    const a = makeItem('item-0001');
    let resolveItems!: (value: ItemsResponse) => void;
    mockedFetchItems.mockReturnValueOnce(
      new Promise<ItemsResponse>((resolve) => {
        resolveItems = resolve;
      }),
    );

    const loading = store.loadInitial();
    // Event 2 already included in snapshot, event 4 leaves a gap (3 missing).
    store.applyEvents([
      makeEvent(2, 'item.created', makeItem('item-0002')),
      makeEvent(4, 'item.created', makeItem('item-0004')),
    ]);

    resolveItems(
      makePage([a], { asOfEventId: 2, total: 1, summary: makeSummary({ active: 1 }) }),
    );
    await loading;

    expect(store.resyncRequested).toBe(1);
    expect(store.lastEventId).toBe(2);
    expect(store.items.map((item) => item.id)).toEqual(['item-0001']);
    expect(store.summary).toEqual({ active: 1, pending: 0, blocked: 0, done: 0 });
  });
});

describe('items store — pagination and filters', () => {
  it('loads more rows with the cursor and merges by version', async () => {
    const a = makeItem('item-0001', { version: 2, amount: 150 });
    const b = makeItem('item-0002');
    const store = await setupStore([a, b], {
      total: 3,
      nextCursor: 'cursor-1',
      summary: { active: 3 },
    });

    mockedFetchItems.mockResolvedValueOnce(
      makePage(
        [
          makeItem('item-0001', { version: 1, amount: 10 }),
          makeItem('item-0003'),
        ],
        { total: 3, asOfEventId: 0 },
      ),
    );
    await store.loadMore();

    expect(mockedFetchItems).toHaveBeenLastCalledWith({
      status: '',
      q: '',
      sort: 'id',
      order: 'asc',
      cursor: 'cursor-1',
      limit: 100,
    });
    expect(store.items.map((item) => item.id)).toEqual([
      'item-0001',
      'item-0002',
      'item-0003',
    ]);
    // The older duplicate from the second page did not overwrite the newer row.
    expect(store.items[0]).toMatchObject({ id: 'item-0001', version: 2, amount: 150 });
    expect(store.loaded).toBe(3);
    expect(store.total).toBe(3);
    expect(store.hasMore).toBe(false);
    expect(store.loadingMore).toBe(false);

    await store.loadMore();
    expect(mockedFetchItems).toHaveBeenCalledTimes(2);
  });

  it('reloads with trimmed search, status filter and sort parameters', async () => {
    const store = await setupStore([], { total: 0, summary: {} });
    expect(mockedFetchItems).toHaveBeenCalledTimes(1);

    mockedFetchItems.mockResolvedValue(makePage([], { total: 0 }));

    store.setSearch('  hello  ');
    await vi.waitFor(() => expect(store.loading).toBe(false));
    expect(store.filters.q).toBe('hello');
    expect(mockedFetchItems).toHaveBeenLastCalledWith(
      { status: '', q: 'hello', sort: 'id', order: 'asc', limit: 1000 },
      expect.any(AbortSignal),
    );
    const callsAfterSearch = mockedFetchItems.mock.calls.length;

    store.setSearch('hello');
    expect(mockedFetchItems.mock.calls.length).toBe(callsAfterSearch);

    store.setStatus('blocked');
    await vi.waitFor(() => expect(store.loading).toBe(false));
    expect(store.filters.status).toBe('blocked');
    expect(mockedFetchItems).toHaveBeenLastCalledWith(
      { status: 'blocked', q: 'hello', sort: 'id', order: 'asc', limit: 1000 },
      expect.any(AbortSignal),
    );

    store.sortBy('amount');
    await vi.waitFor(() => expect(store.loading).toBe(false));
    expect(store.filters).toMatchObject({ sort: 'amount', order: 'desc' });

    store.sortBy('amount');
    await vi.waitFor(() => expect(store.loading).toBe(false));
    expect(store.filters).toMatchObject({ sort: 'amount', order: 'asc' });

    store.sortBy('name');
    await vi.waitFor(() => expect(store.loading).toBe(false));
    expect(store.filters).toMatchObject({ sort: 'name', order: 'asc' });

    store.sortBy('updatedAt');
    await vi.waitFor(() => expect(store.loading).toBe(false));
    expect(store.filters).toMatchObject({ sort: 'updatedAt', order: 'desc' });
    expect(mockedFetchItems).toHaveBeenLastCalledWith(
      { status: 'blocked', q: 'hello', sort: 'updatedAt', order: 'desc', limit: 1000 },
      expect.any(AbortSignal),
    );

    store.sortBy('id');
    await vi.waitFor(() => expect(store.loading).toBe(false));
    expect(store.filters).toMatchObject({ sort: 'id', order: 'asc' });
  });
});

describe('items store — event rate and highlights', () => {
  it('counts processed events per second and expires highlights', async () => {
    vi.useFakeTimers();
    const start = new Date('2026-01-01T12:00:00.000Z').getTime();
    vi.setSystemTime(start);

    const store = await setupStore([makeItem('item-0001')], { summary: { active: 1 } });
    store.applyEvents([makeEvent(1, 'item.created', makeItem('item-0002'))]);
    expect(store.highlighted.has('item-0002')).toBe(true);

    store.tick();
    expect(store.eventRate).toBe(1);
    expect(store.highlighted.has('item-0002')).toBe(true);

    vi.setSystemTime(start + 999);
    store.tick();
    expect(store.eventRate).toBe(1);

    vi.setSystemTime(start + 1001);
    store.tick();
    expect(store.eventRate).toBe(0);
    expect(store.highlighted.has('item-0002')).toBe(true);

    vi.setSystemTime(start + 1501);
    store.tick();
    expect(store.highlighted.has('item-0002')).toBe(false);
  });
});
