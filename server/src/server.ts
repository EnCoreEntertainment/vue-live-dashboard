import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import {
  DEFAULT_PAGE_SIZE,
  isSortField,
  isStatus,
  type ClientMessage,
  type HealthResponse,
  type ItemsResponse,
  type LiveEvent,
  type MetricsResponse,
  type ServerMessage,
  type SummaryResponse,
} from '@live-dashboard/shared';
import type { ServerConfig } from './config';
import type { EventGenerator } from './generator';
import { InvalidCursorError, normalizeLimit } from './pagination';
import type { ItemQuery, Store } from './store';

export interface BuildServerOptions {
  store: Store;
  config: ServerConfig;
  generator?: EventGenerator | null;
  logger?: boolean;
  /**
   * Сбрасывает накопленные, но ещё не разосланные события батчера.
   * Вызывается перед replay при подключении: pending-события уже лежат
   * в ring buffer, и без сброса клиент получил бы их и в replay, и в batch.
   */
  flushPending?: () => void;
}

export interface ServerMetrics {
  eventsSent: number;
  batchesSent: number;
}

export interface BuiltServer {
  app: FastifyInstance;
  broadcast: (events: LiveEvent[]) => void;
  metrics: ServerMetrics;
}

interface ClientMeta {
  isAlive: boolean;
}

const MAX_BUFFERED_BYTES = 1_000_000;

function first(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const item = value[0];
    return typeof item === 'string' ? item : undefined;
  }
  return typeof value === 'string' ? value : undefined;
}

function parseItemsQuery(query: Record<string, unknown>): ItemQuery | string {
  const statusRaw = first(query.status);
  if (statusRaw && !isStatus(statusRaw)) return 'Invalid status';
  const sortRaw = first(query.sort) ?? 'id';
  if (!isSortField(sortRaw)) return 'Invalid sort';
  const orderRaw = first(query.order) ?? 'asc';
  if (orderRaw !== 'asc' && orderRaw !== 'desc') return 'Invalid order';
  const limitRaw = first(query.limit);
  const q = first(query.q);
  const cursor = first(query.cursor);

  return {
    status: isStatus(statusRaw) ? statusRaw : undefined,
    q: q ? q.slice(0, 100) : undefined,
    sort: sortRaw,
    order: orderRaw,
    cursor: cursor || undefined,
    limit: limitRaw === undefined ? DEFAULT_PAGE_SIZE : normalizeLimit(limitRaw),
  };
}

function sendMessage(socket: WebSocket, message: ServerMessage): boolean {
  if (socket.readyState !== 1) return false;
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

export async function buildServer(options: BuildServerOptions): Promise<BuiltServer> {
  const { store, config } = options;
  const logger =
    options.logger === false || config.logLevel === 'silent'
      ? false
      : { level: config.logLevel };
  const app = Fastify({ logger });
  await app.register(websocket);

  const startedAt = Date.now();
  const clients = new Map<WebSocket, ClientMeta>();
  const metrics: ServerMetrics = { eventsSent: 0, batchesSent: 0 };

  const broadcast = (events: LiveEvent[]): void => {
    if (events.length === 0) return;
    const payload: ServerMessage = { type: 'batch', events };
    const encoded = JSON.stringify(payload);
    metrics.batchesSent += 1;
    for (const [socket, meta] of [...clients.entries()]) {
      if (socket.readyState !== 1) {
        clients.delete(socket);
        continue;
      }
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
        clients.delete(socket);
        socket.terminate();
        continue;
      }
      try {
        socket.send(encoded);
        metrics.eventsSent += events.length;
      } catch {
        clients.delete(socket);
        try {
          socket.terminate();
        } catch {
          // ignore
        }
      }
      void meta;
    }
  };

  const heartbeat = setInterval(() => {
    for (const [socket, meta] of [...clients.entries()]) {
      if (!meta.isAlive) {
        clients.delete(socket);
        try {
          socket.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      meta.isAlive = false;
      if (!sendMessage(socket, { type: 'ping', t: Date.now() })) {
        clients.delete(socket);
      }
    }
  }, config.heartbeatIntervalMs);

  app.addHook('onClose', async () => {
    clearInterval(heartbeat);
    for (const socket of clients.keys()) {
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    }
    clients.clear();
  });

  app.get('/healthz', async (): Promise<HealthResponse> => {
    return {
      status: 'ok',
      uptimeSec: Math.round((Date.now() - startedAt) / 1_000),
      wsClients: clients.size,
      epoch: store.epoch,
    };
  });

  app.get('/metrics', async (): Promise<MetricsResponse> => {
    const lastEventAt = store.lastEventTimestamp;
    return {
      wsClients: clients.size,
      eventsGenerated: options.generator?.generatedCount ?? 0,
      eventsSent: metrics.eventsSent,
      batchesSent: metrics.batchesSent,
      lagMs: lastEventAt ? Math.max(0, Date.now() - lastEventAt) : 0,
      bufferSize: store.bufferSize,
      lastEventId: store.currentEventId,
      epoch: store.epoch,
      generatorPaused: options.generator?.paused ?? false,
      uptimeSec: Math.round((Date.now() - startedAt) / 1_000),
    };
  });

  app.get('/api/items', async (request, reply): Promise<ItemsResponse | undefined> => {
    const query = parseItemsQuery(request.query as Record<string, unknown>);
    if (typeof query === 'string') {
      reply.code(400).send({ error: 'Bad Request', message: query });
      return undefined;
    }
    try {
      return store.getPage(query);
    } catch (error) {
      if (error instanceof InvalidCursorError) {
        reply.code(400).send({ error: 'Bad Request', message: 'Invalid cursor' });
        return undefined;
      }
      throw error;
    }
  });

  app.get('/api/summary', async (): Promise<SummaryResponse> => {
    return store.getSummary();
  });

  if (config.testControls) {
    app.post<{ Body: { paused?: boolean } }>('/api/test/generator', async (request) => {
      if (!options.generator) return { paused: false };
      if (request.body?.paused) {
        options.generator.pause();
      } else {
        options.generator.resume();
      }
      return { paused: options.generator.paused };
    });

    app.post('/api/test/disconnect-clients', async () => {
      let closed = 0;
      for (const socket of [...clients.keys()]) {
        clients.delete(socket);
        try {
          socket.terminate();
          closed += 1;
        } catch {
          // ignore already closed sockets
        }
      }
      return { closed };
    });
  }

  app.get('/ws', { websocket: true }, (socket: WebSocket, request: FastifyRequest) => {
    const url = new URL(request.url, 'http://localhost');
    const rawLastEventId = url.searchParams.get('lastEventId');
    const parsedLastEventId =
      rawLastEventId === null || rawLastEventId === '' ? 0 : Number(rawLastEventId);
    const lastEventId =
      Number.isInteger(parsedLastEventId) && parsedLastEventId >= 0 ? parsedLastEventId : -1;
    const clientEpoch = url.searchParams.get('epoch');
    const epochMatches = !clientEpoch || clientEpoch === store.epoch;
    const resume = epochMatches && store.canResume(lastEventId);

    sendMessage(socket, {
      type: 'hello',
      epoch: store.epoch,
      lastEventId: store.currentEventId,
      resyncRequired: !resume,
      serverTime: new Date().toISOString(),
    });

    if (!resume) {
      return;
    }

    // Сначала отдаём pending-батч уже подключённым клиентам и очищаем его,
    // чтобы события не пришли новому клиенту дважды (replay + batch).
    options.flushPending?.();

    const replay = store.eventsAfter(lastEventId);
    if (replay.length > 0) {
      sendMessage(socket, { type: 'replay', events: replay });
    }

    clients.set(socket, { isAlive: true });

    socket.on('message', (raw) => {
      const meta = clients.get(socket);
      if (!meta) return;
      meta.isAlive = true;
      try {
        const message = JSON.parse(raw.toString()) as ClientMessage;
        if (message.type === 'pong') {
          meta.isAlive = true;
        }
      } catch {
        // Ignore malformed client messages; the connection stays alive.
      }
    });

    socket.on('close', () => {
      clients.delete(socket);
    });
    socket.on('error', () => {
      clients.delete(socket);
    });
  });

  return { app, broadcast, metrics };
}
