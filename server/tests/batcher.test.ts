import type { LiveEvent } from '@live-dashboard/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBatcher } from '../src/batcher';

function makeEvent(eventId: number): LiveEvent {
  return {
    eventId,
    type: 'item.updated',
    itemId: `item-${String(eventId).padStart(4, '0')}`,
    version: eventId,
    at: new Date(1_700_000_000_000 + eventId * 1000).toISOString(),
  };
}

describe('EventBatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flushes accumulated events once per interval and skips empty flushes', () => {
    const onFlush = vi.fn();
    const batcher = new EventBatcher(100, 100, onFlush);
    batcher.start();

    batcher.push(makeEvent(1));
    batcher.push(makeEvent(2));
    vi.advanceTimersByTime(99);
    expect(onFlush).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0]?.[0]).toHaveLength(2);

    vi.advanceTimersByTime(100);
    expect(onFlush).toHaveBeenCalledTimes(1);

    batcher.push(makeEvent(3));
    vi.advanceTimersByTime(100);
    expect(onFlush).toHaveBeenCalledTimes(2);
    expect(onFlush.mock.calls[1]?.[0]?.[0]?.eventId).toBe(3);

    batcher.stop();
  });

  it('flushes immediately when the batch reaches maxSize', () => {
    const onFlush = vi.fn();
    const batcher = new EventBatcher(1000, 3, onFlush);
    batcher.start();

    batcher.push(makeEvent(1));
    batcher.push(makeEvent(2));
    expect(onFlush).not.toHaveBeenCalled();

    batcher.push(makeEvent(3));
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0]?.[0]).toHaveLength(3);
    expect(batcher.pending).toBe(0);

    batcher.stop();
  });

  it('does not flush after stop', () => {
    const onFlush = vi.fn();
    const batcher = new EventBatcher(100, 100, onFlush);
    batcher.start();
    batcher.push(makeEvent(1));
    batcher.stop();
    vi.advanceTimersByTime(500);
    expect(onFlush).not.toHaveBeenCalled();
    expect(batcher.pending).toBe(1);
  });
});
