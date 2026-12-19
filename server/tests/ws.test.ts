import type { AddressInfo } from 'node:net';
import type {
  BatchMessage,
  HelloMessage,
  ItemsResponse,
  MetricsResponse,
  ReplayMessage,
  ServerMessage,
} from '@live-dashboard/shared';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBatcher } from '../src/batcher';
import type { ServerConfig } from '../src/config';
import { loadConfig } from '../src/config';
import { buildServer, type BuiltServer } from '../src/server';
import { Store } from '../src/store';

interface Context {
  store: Store;
  built: BuiltServer;
  batcher: EventBatcher;
  url: string;
  port: number;
  config: ServerConfig;
  close: () => Promise<void>;
}

const sockets: WebSocket[] = [];
const contexts: Context[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    try {
      socket.terminate();
    } catch {
      // ignore
    }
  }
  for (const context of contexts.splice(0)) {
    await context.close();
  }
});

function testConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const config = loadConfig({
    ...process.env,
    STATE_FILE: '',
    GENERATOR: 'off',
    LOG_LEVEL: 'silent',
    TEST_CONTROLS: 'on',
    HEARTBEAT_INTERVAL_MS: '60',
    HEARTBEAT_TIMEOUT_MS: '120',
    BATCH_INTERVAL_MS: '20',
    GENERATOR_INTERVAL_MS: '20',
  });
  return { ...config, ...overrides };
}

async function setup(overrides: Partial<ServerConfig> = {}): Promise<Context> {
  const config = testConfig(overrides);
  const store = new Store({ ringBufferSize: config.ringBufferSize, now: () => 1_700_000_000_000 });
  store.seed(10, 42);
  const batcherHolder: { current: EventBatcher | null } = { current: null };
  const built = await buildServer({
    store,
    config,
    logger: false,
    flushPending: () => batcherHolder.current?.flush(),
  });
  const batcher = new EventBatcher(config.batchIntervalMs, config.batchMaxSize, built.broadcast);
  batcherHolder.current = batcher;
  await built.app.listen({ host: '127.0.0.1', port: 0 });
  const address = built.app.server.address() as AddressInfo;
  const context: Context = {
    store,
    built,
    batcher,
    port: address.port,
    url: `ws://127.0.0.1:${address.port}/ws`,
    config,
    close: async () => {
      batcher.stop();
      await built.app.close();
    },
  };
  contexts.push(context);
  return context;
}

interface Collector {
  messages: ServerMessage[];
  waitFor: (predicate: (message: ServerMessage) => boolean, timeoutMs?: number) => Promise<ServerMessage>;
}

function collect(socket: WebSocket, options: { autoPong?: boolean } = {}): Collector {
  const messages: ServerMessage[] = [];
  const waiters = new Set<() => void>();
  const collector: Collector = {
    messages,
    async waitFor(predicate, timeoutMs = 2000) {
      const started = Date.now();
      for (;;) {
        const found = messages.find(predicate);
        if (found) return found;
        if (Date.now() - started > timeoutMs) {
          throw new Error(`Timed out waiting for WS message. Received: ${JSON.stringify(messages)}`);
        }
        await new Promise<void>((resolve) => {
          waiters.add(resolve);
          setTimeout(() => {
            waiters.delete(resolve);
            resolve();
          }, 20);
        });
      }
    },
  };

  socket.on('message', (data) => {
    let message: ServerMessage;
    try {
      message = JSON.parse(data.toString()) as ServerMessage;
    } catch {
      return;
    }
    messages.push(message);
    for (const resolve of [...waiters]) resolve();
    if (options.autoPong && message.type === 'ping') {
      socket.send(JSON.stringify({ type: 'pong', t: message.t }));
    }
  });

  return collector;
}

async function openSocket(url: string, autoPong = false): Promise<{ socket: WebSocket; collector: Collector }> {
  const socket = new WebSocket(url);
  sockets.push(socket);
  const collector = collect(socket, { autoPong });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return { socket, collector };
}

describe('WebSocket integration', () => {
  it('sends hello, batches events every interval and reports metrics', async () => {
    const ctx = await setup();
    const { collector } = await openSocket(`${ctx.url}?lastEventId=0`);
    const hello = (await collector.waitFor((message) => message.type === 'hello')) as HelloMessage;
    expect(hello.resyncRequired).toBe(false);
    expect(hello.epoch).toBe(ctx.store.epoch);
    expect(hello.lastEventId).toBe(0);

    ctx.batcher.start();
    const updated = ctx.store.updateItem('item-0001', { amount: 777 });
    ctx.batcher.push(updated!.event);

    const batch = (await collector.waitFor((message) => message.type === 'batch')) as BatchMessage;
    expect(batch.events).toHaveLength(1);
    expect(batch.events[0]?.eventId).toBe(1);
    expect(batch.events[0]?.item?.amount).toBe(777);

    const metricsResponse = await ctx.built.app.inject({ method: 'GET', url: '/metrics' });
    const metrics = metricsResponse.json<MetricsResponse>();
    expect(metrics.wsClients).toBe(1);
    expect(metrics.eventsSent).toBe(1);
    expect(metrics.batchesSent).toBe(1);
    expect(metrics.bufferSize).toBe(1);
    expect(metrics.lastEventId).toBe(1);
    ctx.batcher.flush();
  });

  it('replays missed events after reconnect using lastEventId', async () => {
    const ctx = await setup();
    const first = await openSocket(`${ctx.url}?lastEventId=0`);
    const hello = (await first.collector.waitFor((message) => message.type === 'hello')) as HelloMessage;
    expect(hello.resyncRequired).toBe(false);
    first.socket.close();

    ctx.store.updateItem('item-0001', { amount: 111 });
    ctx.store.updateItem('item-0002', { amount: 222 });
    ctx.store.updateItem('item-0003', { amount: 333 });

    const second = await openSocket(
      `${ctx.url}?lastEventId=1&epoch=${encodeURIComponent(hello.epoch)}`,
    );
    const resumeHello = (await second.collector.waitFor(
      (message) => message.type === 'hello',
    )) as HelloMessage;
    expect(resumeHello.resyncRequired).toBe(false);
    const replay = (await second.collector.waitFor((message) => message.type === 'replay')) as ReplayMessage;
    expect(replay.events.map((event) => event.eventId)).toEqual([2, 3]);

    ctx.batcher.start();
    const next = ctx.store.updateItem('item-0004', { amount: 444 });
    ctx.batcher.push(next!.event);
    const batch = (await second.collector.waitFor((message) => message.type === 'batch')) as BatchMessage;
    expect(batch.events[0]?.eventId).toBe(4);
  });

  it('replays pending batched events without duplicating them in the next batch', async () => {
    const ctx = await setup({ batchIntervalMs: 60_000 });
    const first = await openSocket(`${ctx.url}?lastEventId=0`);
    const firstHello = (await first.collector.waitFor(
      (message) => message.type === 'hello',
    )) as HelloMessage;
    expect(firstHello.resyncRequired).toBe(false);

    // События уже в store/ring buffer, но батчер ещё не разослал их.
    const one = ctx.store.updateItem('item-0001', { amount: 111 })!;
    const two = ctx.store.updateItem('item-0002', { amount: 222 })!;
    ctx.batcher.push(one.event);
    ctx.batcher.push(two.event);

    const second = await openSocket(
      `${ctx.url}?lastEventId=0&epoch=${encodeURIComponent(firstHello.epoch)}`,
    );
    const resumeHello = (await second.collector.waitFor(
      (message) => message.type === 'hello',
    )) as HelloMessage;
    expect(resumeHello.resyncRequired).toBe(false);

    // Pending-батч ушёл первому клиенту, второй получил эти же события в replay.
    const replay = (await second.collector.waitFor(
      (message) => message.type === 'replay',
    )) as ReplayMessage;
    expect(replay.events.map((event) => event.eventId)).toEqual([1, 2]);
    const firstBatch = (await first.collector.waitFor(
      (message) => message.type === 'batch',
    )) as BatchMessage;
    expect(firstBatch.events.map((event) => event.eventId)).toEqual([1, 2]);

    // Следующий батч содержит только новое событие и не повторяет replay.
    const three = ctx.store.updateItem('item-0003', { amount: 333 })!;
    ctx.batcher.push(three.event);
    ctx.batcher.flush();
    const secondBatch = (await second.collector.waitFor(
      (message) => message.type === 'batch',
    )) as BatchMessage;
    expect(secondBatch.events.map((event) => event.eventId)).toEqual([3]);
  });

  it('answers resyncRequired when the ring buffer overflowed or the epoch changed', async () => {
    const ctx = await setup({ ringBufferSize: 2 });
    ctx.store.updateItem('item-0001', { amount: 1 });
    ctx.store.updateItem('item-0002', { amount: 2 });
    ctx.store.updateItem('item-0003', { amount: 3 });

    const overflow = await openSocket(`${ctx.url}?lastEventId=0`);
    const hello = (await overflow.collector.waitFor((message) => message.type === 'hello')) as HelloMessage;
    expect(hello.resyncRequired).toBe(true);
    expect(hello.lastEventId).toBe(3);
    expect(overflow.collector.messages.some((message) => message.type === 'replay')).toBe(false);

    const wrongEpoch = await openSocket(`${ctx.url}?lastEventId=2&epoch=other-epoch`);
    const epochHello = (await wrongEpoch.collector.waitFor(
      (message) => message.type === 'hello',
    )) as HelloMessage;
    expect(epochHello.resyncRequired).toBe(true);
  });

  it('serves filtered, sorted and cursor-paginated REST responses', async () => {
    const ctx = await setup();
    const firstResponse = await ctx.built.app.inject({
      method: 'GET',
      url: '/api/items?limit=4&sort=id&order=asc',
    });
    expect(firstResponse.statusCode).toBe(200);
    const first = firstResponse.json<ItemsResponse>();
    expect(first.items).toHaveLength(4);
    expect(first.total).toBe(10);
    expect(first.nextCursor).not.toBeNull();
    expect(first.epoch).toBe(ctx.store.epoch);
    expect(first.summary).toEqual(ctx.store.getSummary().byStatus);
    expect(first.asOfEventId).toBe(ctx.store.currentEventId);

    const secondResponse = await ctx.built.app.inject({
      method: 'GET',
      url: `/api/items?limit=4&sort=id&order=asc&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
    });
    const second = secondResponse.json<ItemsResponse>();
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(8);

    const summary = (await ctx.built.app.inject({ method: 'GET', url: '/api/summary' })).json<{
      total: number;
      byStatus: Record<string, number>;
    }>();
    expect(summary.total).toBe(10);
    expect(Object.values(summary.byStatus).reduce((sum, value) => sum + value, 0)).toBe(10);

    const filtered = (
      await ctx.built.app.inject({ method: 'GET', url: '/api/items?status=active&q=Item%20000&limit=100' })
    ).json<ItemsResponse>();
    expect(filtered.items.every((item) => item.status === 'active')).toBe(true);
    // The page summary is global (independent of the status filter).
    expect(filtered.summary).toEqual(summary.byStatus);

    const badStatus = await ctx.built.app.inject({ method: 'GET', url: '/api/items?status=nope' });
    expect(badStatus.statusCode).toBe(400);
    const badSort = await ctx.built.app.inject({ method: 'GET', url: '/api/items?sort=nope' });
    expect(badSort.statusCode).toBe(400);
    const badCursor = await ctx.built.app.inject({ method: 'GET', url: '/api/items?cursor=garbage' });
    expect(badCursor.statusCode).toBe(400);

    const health = (await ctx.built.app.inject({ method: 'GET', url: '/healthz' })).json<{ status: string }>();
    expect(health.status).toBe('ok');
  });

  it('closes a dead connection when the client does not answer heartbeat pings', async () => {
    const ctx = await setup({ heartbeatIntervalMs: 25, heartbeatTimeoutMs: 50, ringBufferSize: 10 });
    const dead = await openSocket(`${ctx.url}?lastEventId=0`, false);
    await dead.collector.waitFor((message) => message.type === 'hello');

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('socket was not closed')), 1000);
      dead.socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    expect(dead.collector.messages.some((message) => message.type === 'ping')).toBe(true);
  });

  it('keeps an alive connection that answers pings', async () => {
    const ctx = await setup({ heartbeatIntervalMs: 25, heartbeatTimeoutMs: 50, ringBufferSize: 10 });
    const alive = await openSocket(`${ctx.url}?lastEventId=0`, true);
    await alive.collector.waitFor((message) => message.type === 'hello');
    await new Promise((resolve) => setTimeout(resolve, 180));

    expect(alive.socket.readyState).toBe(WebSocket.OPEN);
    const metrics = (await ctx.built.app.inject({ method: 'GET', url: '/metrics' })).json<MetricsResponse>();
    expect(metrics.wsClients).toBe(1);
    expect(metrics.generatorPaused).toBe(false);
  });

  it('closes every connected client via the test control (used by e2e for replay)', async () => {
    const ctx = await setup();
    const first = await openSocket(`${ctx.url}?lastEventId=0`, true);
    const second = await openSocket(`${ctx.url}?lastEventId=0`, true);
    await first.collector.waitFor((message) => message.type === 'hello');
    await second.collector.waitFor((message) => message.type === 'hello');
    expect((await ctx.built.app.inject({ method: 'GET', url: '/metrics' })).json<MetricsResponse>().wsClients).toBe(2);

    const closed = Promise.all(
      [first, second].map(
        (client) =>
          new Promise<void>((resolve) => client.socket.once('close', () => resolve())),
      ),
    );
    const response = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/test/disconnect-clients',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ closed: 2 });
    await closed;

    expect((await ctx.built.app.inject({ method: 'GET', url: '/metrics' })).json<MetricsResponse>().wsClients).toBe(0);
  });

  it('toggles the generator via test controls only when enabled', async () => {
    const ctx = await setup();
    const pause = await ctx.built.app.inject({
      method: 'POST',
      url: '/api/test/generator',
      payload: { paused: true },
    });
    expect(pause.statusCode).toBe(200);
    expect(pause.json()).toEqual({ paused: false });

    const disabled = await setup({ testControls: false });
    const missing = await disabled.built.app.inject({
      method: 'POST',
      url: '/api/test/generator',
      payload: { paused: true },
    });
    expect(missing.statusCode).toBe(404);
  });
});
