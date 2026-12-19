import type { Item, LiveEvent, Status } from '@live-dashboard/shared';
import { hashSeed, mulberry32 } from './prng';
import type { Store } from './store';

export interface GeneratorOptions {
  rate: number;
  seed: number;
  minItems: number;
  intervalMs: number;
  onEvent: (event: LiveEvent) => void;
}

const UPDATE_STATUS_CHANCE = 0.35;

export class EventGenerator {
  private readonly rng: () => number;
  private timer: NodeJS.Timeout | null = null;
  private accumulator = 0;
  private pausedFlag = false;
  private generated = 0;

  constructor(
    private readonly store: Store,
    private readonly options: GeneratorOptions,
  ) {
    this.rng = mulberry32(hashSeed(options.seed ^ 0x9e3779b9));
  }

  get paused(): boolean {
    return this.pausedFlag;
  }

  get generatedCount(): number {
    return this.generated;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.options.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  pause(): void {
    this.pausedFlag = true;
  }

  resume(): void {
    this.pausedFlag = false;
  }

  /** Deterministic step used by tests and by the interval timer. */
  tick(now = Date.now()): void {
    if (this.pausedFlag) return;
    this.accumulator += (this.options.rate * this.options.intervalMs) / 1_000;
    let count = Math.floor(this.accumulator);
    this.accumulator -= count;
    while (count > 0) {
      this.generateOne(now);
      count -= 1;
    }
  }

  private pickStatus(): Status {
    const roll = this.rng();
    if (roll < 0.55) return 'active';
    if (roll < 0.75) return 'pending';
    if (roll < 0.85) return 'blocked';
    return 'done';
  }

  private generateOne(now: number): void {
    const items = this.store.allItems();
    const roll = this.rng();

    if (items.length < this.options.minItems || roll < 0.06) {
      const allocated = this.store.allocateItemId();
      const { event } = this.store.createItem({
        id: allocated.id,
        name: allocated.name,
        status: this.pickStatus(),
        amount: Math.round(100 + this.rng() * 9_900),
      });
      this.emit(event);
      return;
    }

    if (roll < 0.12 && items.length > this.options.minItems) {
      const item = items[Math.floor(this.rng() * items.length)];
      if (item) {
        const result = this.store.deleteItem(item.id);
        if (result) this.emit(result.event);
      }
      return;
    }

    const item = items[Math.floor(this.rng() * items.length)];
    if (!item) return;
    const patch: Partial<Pick<Item, 'status' | 'amount'>> =
      this.rng() < UPDATE_STATUS_CHANCE
        ? { status: this.pickStatus() }
        : { amount: Math.round(100 + this.rng() * 9_900) };
    const result = this.store.updateItem(item.id, patch);
    if (result) this.emit(result.event);
    void now;
  }

  private emit(event: LiveEvent): void {
    this.generated += 1;
    this.options.onEvent(event);
  }
}
