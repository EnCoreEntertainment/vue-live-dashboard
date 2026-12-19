import type { LiveEvent } from '@live-dashboard/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useLiveConnection,
  type LiveConnection,
  type LiveConnectionOptions,
} from '../src/composables/useLiveConnection';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('socket is not open');
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  emit(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }

  serverClose(): void {
    this.readyState = 3;
    this.onclose?.(new Event('close') as CloseEvent);
  }
}

const active: LiveConnection[] = [];

function latest(): FakeWebSocket {
  const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!socket) throw new Error('no socket was created');
  return socket;
}

function createConnection(
  options: Partial<LiveConnectionOptions> & {
    lastEventId?: number;
    epoch?: string | null;
  } = {},
) {
  let lastEventId = options.lastEventId ?? 0;
  let epoch: string | null = options.epoch ?? null;
  const onEvents = vi.fn<(events: LiveEvent[]) => void>();
  const onHello = vi.fn();
  const onResyncRequired = vi.fn();
  const onStatusChange = vi.fn();

  const connection = useLiveConnection({
    url: 'ws://localhost:3000/ws',
    getLastEventId: () => lastEventId,
    getEpoch: () => epoch,
    onEvents,
    onHello,
    onResyncRequired,
    onStatusChange,
    WebSocketImpl: FakeWebSocket as unknown as new (url: string) => WebSocket,
    random: () => 1,
    ...options,
  });
  active.push(connection);

  return {
    connection,
    onEvents,
    onHello,
    onResyncRequired,
    onStatusChange,
    setLastEventId: (value: number) => {
      lastEventId = value;
    },
    setEpoch: (value: string | null) => {
      epoch = value;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
  FakeWebSocket.instances = [];
});

afterEach(() => {
  for (const connection of active.splice(0)) connection.dispose();
  FakeWebSocket.instances = [];
  vi.useRealTimers();
});

describe('useLiveConnection — protocol', () => {
  it('passes lastEventId and epoch in the URL and dispatches server messages', () => {
    const ctx = createConnection({ lastEventId: 41, epoch: 'epoch-abc' });
    ctx.connection.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    const socket = latest();
    expect(socket.url).toBe('ws://localhost:3000/ws?lastEventId=41&epoch=epoch-abc');
    expect(ctx.connection.status.value).toBe('reconnecting');

    socket.open();
    expect(ctx.connection.status.value).toBe('connected');

    const hello = {
      type: 'hello',
      epoch: 'epoch-abc',
      lastEventId: 50,
      resyncRequired: false,
      serverTime: '2026-01-01T12:00:00.000Z',
    };
    socket.emit(hello);
    expect(ctx.onHello).toHaveBeenCalledWith(hello);

    const events: LiveEvent[] = [
      {
        eventId: 51,
        type: 'item.updated',
        itemId: 'item-0001',
        version: 2,
        at: '2026-01-01T12:00:00.000Z',
      },
    ];
    socket.emit({ type: 'batch', events });
    expect(ctx.onEvents).toHaveBeenLastCalledWith(events);

    socket.emit({ type: 'replay', events });
    expect(ctx.onEvents).toHaveBeenLastCalledWith(events);
    expect(ctx.onEvents).toHaveBeenCalledTimes(2);

    socket.emit({ type: 'resync-required', lastEventId: 77 });
    expect(ctx.onResyncRequired).toHaveBeenCalledTimes(1);

    // Garbage and non-string frames are ignored without killing the connection.
    expect(() => socket.emit({ type: 'unknown' })).not.toThrow();
    expect(() => socket.onmessage?.({ data: 123 } as MessageEvent)).not.toThrow();
    expect(() => socket.onmessage?.({ data: '{broken' } as MessageEvent)).not.toThrow();
    expect(ctx.connection.status.value).toBe('connected');
  });

  it('omits the epoch parameter until an epoch is known and re-reads it on reconnect', () => {
    const ctx = createConnection();
    ctx.connection.connect();
    expect(latest().url).toBe('ws://localhost:3000/ws?lastEventId=0');

    latest().open();
    latest().serverClose();
    ctx.setLastEventId(9);
    ctx.setEpoch('epoch-2');
    vi.advanceTimersByTime(500);
    expect(latest().url).toBe('ws://localhost:3000/ws?lastEventId=9&epoch=epoch-2');
  });

  it('answers server pings with pong frames', () => {
    const ctx = createConnection();
    ctx.connection.connect();
    const socket = latest();
    socket.open();
    socket.emit({ type: 'ping', t: 1234 });
    expect(socket.sent).toEqual([JSON.stringify({ type: 'pong', t: 1234 })]);
    socket.emit({ type: 'ping', t: 5678 });
    expect(socket.sent).toHaveLength(2);
  });
});

describe('useLiveConnection — reconnect with exponential backoff', () => {
  it('doubles the delay 500 → 1000 → 2000 ms and resets after a successful open', () => {
    const ctx = createConnection();
    ctx.connection.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);

    latest().serverClose();
    expect(ctx.connection.status.value).toBe('reconnecting');
    vi.advanceTimersByTime(499);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    latest().serverClose();
    vi.advanceTimersByTime(999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(3);

    latest().serverClose();
    vi.advanceTimersByTime(1999);
    expect(FakeWebSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(4);

    // A successful connection resets the attempt counter back to the base delay.
    latest().open();
    expect(ctx.connection.status.value).toBe('connected');
    latest().serverClose();
    vi.advanceTimersByTime(500);
    expect(FakeWebSocket.instances).toHaveLength(5);
  });

  it('applies 0.5–1.0 jitter and caps the delay at maxDelayMs', () => {
    createConnection({ random: () => 0, minDelayMs: 500, maxDelayMs: 15_000 });
    const attempt = createConnection({
      random: () => 0,
      minDelayMs: 500,
      maxDelayMs: 15_000,
    });
    attempt.connection.connect();
    latest().serverClose();
    vi.advanceTimersByTime(249);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    attempt.connection.dispose();

    FakeWebSocket.instances = [];
    const capped = createConnection({ random: () => 1, minDelayMs: 10_000, maxDelayMs: 15_000 });
    capped.connection.connect();
    latest().serverClose();
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    latest().serverClose();
    vi.advanceTimersByTime(14_999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });
});

describe('useLiveConnection — heartbeat watchdog', () => {
  it('drops a silent socket after watchdogMs and reconnects', () => {
    const ctx = createConnection({ watchdogMs: 35_000, watchdogCheckMs: 5_000, random: () => 1 });
    ctx.connection.connect();
    const first = latest();
    first.open();

    vi.advanceTimersByTime(34_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    vi.advanceTimersByTime(7_000);
    expect(first.closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(ctx.connection.status.value).toBe('reconnecting');
  });

  it('keeps the socket while pings or batches keep arriving', () => {
    const ctx = createConnection({ watchdogMs: 35_000, watchdogCheckMs: 5_000 });
    ctx.connection.connect();
    const socket = latest();
    socket.open();

    vi.advanceTimersByTime(30_000);
    socket.emit({ type: 'ping', t: 1 });
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(socket.closed).toBe(false);

    vi.advanceTimersByTime(21_000);
    expect(socket.closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

describe('useLiveConnection — lifecycle and browser connectivity', () => {
  it('disconnect closes without auto-reconnecting; reconnectNow reconnects immediately', () => {
    const ctx = createConnection();
    ctx.connection.connect();
    const first = latest();
    first.open();

    ctx.connection.disconnect();
    expect(first.closed).toBe(true);
    expect(ctx.connection.status.value).toBe('reconnecting');
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    ctx.setLastEventId(12);
    ctx.connection.reconnectNow();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(latest().url).toBe('ws://localhost:3000/ws?lastEventId=12');
    latest().open();
    expect(ctx.connection.status.value).toBe('connected');
  });

  it('dispose cancels timers, closes the socket and removes window listeners', () => {
    const ctx = createConnection();
    ctx.connection.connect();
    const socket = latest();
    socket.open();

    ctx.connection.dispose();
    expect(socket.closed).toBe(true);
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    window.dispatchEvent(new Event('offline'));
    expect(ctx.connection.status.value).toBe('connected');
    window.dispatchEvent(new Event('online'));
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('goes offline without scheduling reconnects and resumes on the online event', () => {
    const original = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
    let online = true;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => online,
    });
    try {
      const ctx = createConnection();
      ctx.connection.connect();
      const first = latest();
      first.open();

      window.dispatchEvent(new Event('offline'));
      expect(ctx.connection.status.value).toBe('offline');
      online = false;
      first.serverClose();
      vi.advanceTimersByTime(30_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(ctx.connection.status.value).toBe('offline');

      online = true;
      window.dispatchEvent(new Event('online'));
      expect(FakeWebSocket.instances).toHaveLength(2);
      latest().open();
      expect(ctx.connection.status.value).toBe('connected');
    } finally {
      if (original) {
        Object.defineProperty(Navigator.prototype, 'onLine', original);
      } else {
        delete (navigator as unknown as Record<string, unknown>).onLine;
      }
    }
  });
});
