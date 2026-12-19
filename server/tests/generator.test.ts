import type { LiveEvent } from '@live-dashboard/shared';
import { describe, expect, it } from 'vitest';
import { EventGenerator } from '../src/generator';
import { Store } from '../src/store';

function makeStore(): Store {
  const store = new Store({ ringBufferSize: 1000, now: () => 1_700_000_000_000 });
  store.seed(10, 42);
  return store;
}

describe('EventGenerator', () => {
  it('produces a deterministic stream for the same seed and fixed clock', () => {
    const run = () => {
      const store = makeStore();
      const events: LiveEvent[] = [];
      const generator = new EventGenerator(store, {
        rate: 20,
        seed: 42,
        minItems: 5,
        intervalMs: 100,
        onEvent: (event) => events.push(event),
      });
      generator.tick(1_700_000_000_000);
      generator.tick(1_700_000_000_100);
      return { events, snapshot: store.serialize() };
    };

    const first = run();
    const second = run();
    expect(first.events.length).toBe(4);
    expect(first.events).toEqual(second.events);
    expect(first.snapshot.items).toEqual(second.snapshot.items);
    expect(first.events.map((event) => event.eventId)).toEqual([1, 2, 3, 4]);
  });

  it('can be paused and resumed', () => {
    const store = makeStore();
    const events: LiveEvent[] = [];
    const generator = new EventGenerator(store, {
      rate: 20,
      seed: 1,
      minItems: 5,
      intervalMs: 100,
      onEvent: (event) => events.push(event),
    });
    generator.pause();
    generator.tick();
    expect(events).toHaveLength(0);
    generator.resume();
    generator.tick();
    expect(events).toHaveLength(2);
    expect(generator.generatedCount).toBe(2);
  });

  it('keeps the data set at or above minItems', () => {
    const store = makeStore();
    const generator = new EventGenerator(store, {
      rate: 50,
      seed: 5,
      minItems: 10,
      intervalMs: 100,
      onEvent: () => undefined,
    });
    for (let i = 0; i < 40; i += 1) generator.tick();
    expect(store.size).toBeGreaterThanOrEqual(10);
  });
});
