import type { LiveEvent } from '@live-dashboard/shared';

export class EventBatcher {
  private readonly buffer: LiveEvent[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly intervalMs: number,
    private readonly maxSize: number,
    private readonly onFlush: (events: LiveEvent[]) => void,
  ) {}

  get pending(): number {
    return this.buffer.length;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.flush(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  push(event: LiveEvent): void {
    this.buffer.push(event);
    if (this.buffer.length >= this.maxSize) {
      this.flush();
    }
  }

  flush(): void {
    if (this.buffer.length === 0) return;
    const events = this.buffer.splice(0, this.buffer.length);
    this.onFlush(events);
  }
}
