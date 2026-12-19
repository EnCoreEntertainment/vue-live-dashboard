import { describe, expect, it } from 'vitest';
import { Store } from '../src/store';

function makeStore(ringBufferSize = 3): Store {
  const store = new Store({ ringBufferSize, now: () => 1_700_000_000_000 });
  store.seed(5, 42);
  return store;
}

describe('Store events and ring buffer', () => {
  it('creates monotonic event ids with versions and previous status', () => {
    const store = makeStore(100);
    const before = store.getItem('item-0001');
    expect(before?.version).toBe(1);

    const updated = store.updateItem('item-0001', { status: 'blocked', amount: 777 });
    expect(updated?.item.version).toBe(2);
    expect(updated?.event.eventId).toBe(1);
    expect(updated?.event.type).toBe('item.updated');
    expect(updated?.event.previousStatus).toBe(before?.status);
    expect(updated?.event.item?.status).toBe('blocked');

    const deleted = store.deleteItem('item-0002');
    expect(deleted?.event.type).toBe('item.deleted');
    expect(deleted?.event.item?.id).toBe('item-0002');
    expect(deleted?.event.version).toBe(2);
    expect(store.getItem('item-0002')).toBeUndefined();
    expect(store.currentEventId).toBe(2);
  });

  it('keeps only the last N events and reports resume eligibility', () => {
    const store = makeStore(3);
    let lastEvent = 0;
    for (let i = 0; i < 5; i += 1) {
      const result = store.updateItem(`item-000${i + 1}`, { amount: 100 + i });
      lastEvent = result?.event.eventId ?? lastEvent;
    }
    expect(lastEvent).toBe(5);
    expect(store.bufferSize).toBe(3);
    expect(store.eventsAfter(0).map((event) => event.eventId)).toEqual([3, 4, 5]);
    expect(store.eventsAfter(2).map((event) => event.eventId)).toEqual([3, 4, 5]);
    expect(store.eventsAfter(5)).toEqual([]);

    expect(store.canResume(0)).toBe(false);
    expect(store.canResume(1)).toBe(false);
    expect(store.canResume(2)).toBe(true);
    expect(store.canResume(4)).toBe(true);
    expect(store.canResume(5)).toBe(true);
    expect(store.canResume(6)).toBe(false);
    expect(store.canResume(-1)).toBe(false);
  });

  it('serializes and restores state with the same epoch and position', () => {
    const store = makeStore(10);
    store.updateItem('item-0001', { amount: 123 });
    store.updateItem('item-0002', { status: 'done' });
    const snapshot = store.serialize();

    const restored = Store.fromSnapshot(snapshot, { ringBufferSize: 10, now: () => 1_700_000_000_500 });
    expect(restored.epoch).toBe(store.epoch);
    expect(restored.currentEventId).toBe(2);
    expect(restored.bufferSize).toBe(2);
    expect(restored.getItem('item-0001')?.amount).toBe(123);
    expect(restored.getItem('item-0002')?.status).toBe('done');
    expect(restored.canResume(0)).toBe(true);
    expect(restored.eventsAfter(1)).toHaveLength(1);

    const created = restored.createItem({
      id: restored.allocateItemId().id,
      name: 'Item 0006',
      status: 'pending',
      amount: 500,
    });
    expect(created.event.eventId).toBe(3);
    expect(created.item.id).toBe('item-0006');
  });

  it('computes summary by status', () => {
    const store = makeStore(10);
    const summary = store.getSummary();
    expect(summary.total).toBe(5);
    expect(Object.values(summary.byStatus).reduce((sum, value) => sum + value, 0)).toBe(5);
    const before = store.getItem('item-0001')?.status;
    store.updateItem('item-0001', { status: before === 'done' ? 'active' : 'done' });
    const after = store.getSummary();
    expect(after.total).toBe(5);
    expect(after.byStatus.done).toBe(summary.byStatus.done + 1);
  });
});
