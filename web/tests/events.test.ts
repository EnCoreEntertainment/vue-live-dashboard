import type { EventType, Item, LiveEvent, Status } from '@live-dashboard/shared';
import { describe, expect, it } from 'vitest';
import { applyEvents, createLiveState, type LiveState } from '../src/lib/events';
import type { FilterState } from '../src/lib/query';

const ALL: FilterState = { status: '', q: '', sort: 'id', order: 'asc' };
const ACTIVE_ONLY: FilterState = { status: 'active', q: '', sort: 'id', order: 'asc' };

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

describe('applyEvents (pure reducer)', () => {
  it('applies created, updated and deleted events and keeps summary and total in sync', () => {
    const state: LiveState = createLiveState();
    const first = makeItem('item-0001', { status: 'active' });
    const second = makeItem('item-0002', { status: 'pending' });

    const created = applyEvents(
      state,
      [
        makeEvent(1, 'item.created', first),
        makeEvent(2, 'item.created', second),
      ],
      ALL,
    );
    expect(created.processed).toBe(2);
    expect(created.changed).toBe(true);
    expect(created.summaryChanged).toBe(true);
    expect(created.totalChanged).toBe(true);
    expect(created.highlights).toEqual(['item-0001', 'item-0002']);
    expect(state.lastEventId).toBe(2);
    expect(state.items.size).toBe(2);
    expect(state.total).toBe(2);
    expect(state.summary).toEqual({ active: 1, pending: 1, blocked: 0, done: 0 });

    const updatedItem = makeItem('item-0001', { status: 'blocked', version: 2 });
    const updated = applyEvents(
      state,
      [makeEvent(3, 'item.updated', updatedItem, 'active')],
      ALL,
    );
    expect(updated.changed).toBe(true);
    expect(updated.summaryChanged).toBe(true);
    expect(updated.totalChanged).toBe(false);
    expect(state.summary).toEqual({ active: 0, pending: 1, blocked: 1, done: 0 });
    expect(state.items.get('item-0001')?.version).toBe(2);
    expect(state.total).toBe(2);

    const deleted = applyEvents(
      state,
      [makeEvent(4, 'item.deleted', makeItem('item-0002', { status: 'pending', version: 2 }), 'pending')],
      ALL,
    );
    expect(deleted.changed).toBe(true);
    expect(deleted.totalChanged).toBe(true);
    expect(state.items.has('item-0002')).toBe(false);
    expect(state.total).toBe(1);
    expect(state.summary).toEqual({ active: 0, pending: 0, blocked: 1, done: 0 });
    expect(state.lastEventId).toBe(4);
  });

  it('skips duplicate event ids and stops the batch at the first gap', () => {
    const state = createLiveState();
    state.lastEventId = 5;

    const duplicate = applyEvents(
      state,
      [
        makeEvent(4, 'item.created', makeItem('item-0004')),
        makeEvent(5, 'item.created', makeItem('item-0005')),
      ],
      ALL,
    );
    expect(duplicate.duplicates).toBe(2);
    expect(duplicate.processed).toBe(0);
    expect(duplicate.gap).toBe(false);
    expect(state.lastEventId).toBe(5);
    expect(state.items.size).toBe(0);
    expect(state.duplicates).toBe(2);

    const gap = applyEvents(
      state,
      [
        makeEvent(7, 'item.created', makeItem('item-0007')),
        makeEvent(8, 'item.created', makeItem('item-0008')),
      ],
      ALL,
    );
    expect(gap.gap).toBe(true);
    expect(gap.processed).toBe(0);
    expect(gap.changed).toBe(false);
    expect(state.lastEventId).toBe(5);
    expect(state.items.size).toBe(0);
  });

  it('ignores stale item versions even when the event id is new', () => {
    const state = createLiveState();
    const current = makeItem('item-0001', { version: 3, amount: 100 });
    applyEvents(state, [makeEvent(1, 'item.created', current)], ALL);

    const stale = applyEvents(
      state,
      [
        makeEvent(2, 'item.updated', makeItem('item-0001', { version: 3, amount: 999 }), 'active'),
        makeEvent(3, 'item.updated', makeItem('item-0001', { version: 2, amount: 555 }), 'active'),
      ],
      ALL,
    );
    expect(stale.processed).toBe(2);
    expect(stale.changed).toBe(false);
    expect(stale.summaryChanged).toBe(false);
    expect(state.lastEventId).toBe(3);
    expect(state.items.get('item-0001')?.amount).toBe(100);
  });

  it('maintains a filtered view: adds matching rows, removes rows that stop matching', () => {
    const state = createLiveState();
    state.summary = { active: 2, pending: 0, blocked: 0, done: 0 };
    state.items.set('item-0001', makeItem('item-0001'));
    state.items.set('item-0002', makeItem('item-0002'));
    state.total = 2;

    const createdOutside = applyEvents(
      state,
      [makeEvent(1, 'item.created', makeItem('item-0003', { status: 'pending' }))],
      ACTIVE_ONLY,
    );
    expect(createdOutside.changed).toBe(false);
    expect(createdOutside.summaryChanged).toBe(true);
    expect(createdOutside.totalChanged).toBe(false);
    expect(state.items.has('item-0003')).toBe(false);
    expect(state.total).toBe(2);
    expect(state.summary).toEqual({ active: 2, pending: 1, blocked: 0, done: 0 });

    const createdInside = applyEvents(
      state,
      [makeEvent(2, 'item.created', makeItem('item-0004', { status: 'active' }))],
      ACTIVE_ONLY,
    );
    expect(createdInside.totalChanged).toBe(true);
    expect(state.items.has('item-0004')).toBe(true);
    expect(state.total).toBe(3);
    expect(state.summary).toEqual({ active: 3, pending: 1, blocked: 0, done: 0 });

    const updatedAway = applyEvents(
      state,
      [makeEvent(3, 'item.updated', makeItem('item-0001', { status: 'pending', version: 2 }), 'active')],
      ACTIVE_ONLY,
    );
    expect(updatedAway.changed).toBe(true);
    expect(updatedAway.totalChanged).toBe(true);
    expect(updatedAway.summaryChanged).toBe(true);
    expect(state.items.has('item-0001')).toBe(false);
    expect(state.total).toBe(2);
    expect(state.summary).toEqual({ active: 2, pending: 2, blocked: 0, done: 0 });

    // item-0003 is outside the loaded view but becomes matching.
    const updatedIntoView = applyEvents(
      state,
      [makeEvent(4, 'item.updated', makeItem('item-0003', { status: 'active', version: 2 }), 'pending')],
      ACTIVE_ONLY,
    );
    expect(updatedIntoView.changed).toBe(true);
    expect(updatedIntoView.totalChanged).toBe(true);
    expect(updatedIntoView.highlights).toEqual(['item-0003']);
    expect(state.items.has('item-0003')).toBe(true);
    expect(state.total).toBe(3);
    expect(state.summary).toEqual({ active: 3, pending: 1, blocked: 0, done: 0 });

    const deleted = applyEvents(
      state,
      [makeEvent(5, 'item.deleted', makeItem('item-0004', { status: 'active', version: 2 }), 'active')],
      ACTIVE_ONLY,
    );
    expect(deleted.changed).toBe(true);
    expect(deleted.totalChanged).toBe(true);
    expect(state.items.has('item-0004')).toBe(false);
    expect(state.total).toBe(2);
    expect(state.summary).toEqual({ active: 2, pending: 1, blocked: 0, done: 0 });

    // Deleting an item that neither matches the filter nor is loaded only touches summary.
    const deletedOutside = applyEvents(
      state,
      [makeEvent(6, 'item.deleted', makeItem('item-0009', { status: 'pending', version: 2 }), 'pending')],
      ACTIVE_ONLY,
    );
    expect(deletedOutside.changed).toBe(false);
    expect(deletedOutside.totalChanged).toBe(false);
    expect(deletedOutside.summaryChanged).toBe(true);
    expect(state.total).toBe(2);
    expect(state.summary).toEqual({ active: 2, pending: 0, blocked: 0, done: 0 });
  });

  it('keeps global summary accurate for rows outside the loaded window', () => {
    const state = createLiveState();
    state.summary = { active: 3, pending: 2, blocked: 0, done: 0 };
    state.items.set('item-0001', makeItem('item-0001'));
    state.total = 5;

    const updated = applyEvents(
      state,
      [makeEvent(1, 'item.updated', makeItem('item-9999', { status: 'done', version: 2 }), 'active')],
      ALL,
    );
    expect(updated.changed).toBe(false);
    expect(updated.highlights).toEqual([]);
    expect(updated.summaryChanged).toBe(true);
    expect(updated.totalChanged).toBe(false);
    expect(state.items.size).toBe(1);
    expect(state.items.has('item-9999')).toBe(false);
    expect(state.total).toBe(5);
    expect(state.summary).toEqual({ active: 2, pending: 2, blocked: 0, done: 1 });

    const created = applyEvents(
      state,
      [makeEvent(2, 'item.created', makeItem('item-0002', { status: 'active' }))],
      ALL,
    );
    expect(created.changed).toBe(true);
    expect(created.totalChanged).toBe(true);
    expect(state.items.has('item-0002')).toBe(true);
    expect(state.total).toBe(6);
    expect(state.summary).toEqual({ active: 3, pending: 2, blocked: 0, done: 1 });
  });
});
