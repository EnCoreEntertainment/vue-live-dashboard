#!/usr/bin/env node
/**
 * Soak-тест live-потока (F-08): держит WebSocket-подключение, периодически
 * переподключается с lastEventId/epoch и проверяет, что:
 *  - события не теряются и не дублируются (replay из кольцевого буфера);
 *  - сервер не накапливает «мёртвые» WS-соединения (wsClients ≤ 1);
 *  - после завершения wsClients = 0, /healthz и /api/summary согласованы.
 *
 * Запуск (сервер уже работает):
 *   npm run soak
 *   SOAK_DURATION_SEC=300 SOAK_RECONNECT_EVERY_SEC=10 npm run soak
 */
import process from 'node:process';

const baseUrl = (process.env.SOAK_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const durationSec = Number(process.env.SOAK_DURATION_SEC ?? 60);
const reconnectEverySec = Number(process.env.SOAK_RECONNECT_EVERY_SEC ?? 10);
const sampleEveryMs = Number(process.env.SOAK_SAMPLE_EVERY_MS ?? 2_000);

if (typeof WebSocket !== 'function') {
  console.error('Нужен Node.js 22+ с глобальным WebSocket.');
  process.exit(1);
}
if (!Number.isFinite(durationSec) || durationSec <= 0) {
  console.error('SOAK_DURATION_SEC должен быть положительным числом.');
  process.exit(1);
}
if (!Number.isFinite(reconnectEverySec) || reconnectEverySec <= 0) {
  console.error('SOAK_RECONNECT_EVERY_SEC должен быть положительным числом.');
  process.exit(1);
}

const wsUrl = new URL('/ws', baseUrl);
wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(path) {
  const response = await fetch(new URL(path, baseUrl));
  if (!response.ok) throw new Error(`GET ${path} → HTTP ${response.status}`);
  return response.json();
}

const startedAt = Date.now();
const stats = {
  connects: 0,
  rotations: 0,
  hellos: 0,
  replays: 0,
  replayEvents: 0,
  batches: 0,
  received: 0,
  duplicates: 0,
  gaps: 0,
  resyncs: 0,
  pings: 0,
  samples: 0,
  maxWsClients: 0,
};

let lastEventId = 0;
let epoch = null;
let socket = null;
let finished = false;
let reconnectTimer = null;
let rotationTimer = null;
let sampleTimer = null;

function elapsed() {
  return ((Date.now() - startedAt) / 1_000).toFixed(1);
}

function log(message) {
  console.log(`[${elapsed()}s] ${message}`);
}

function acceptEvents(events) {
  if (!Array.isArray(events)) return;
  for (const event of events) {
    if (!event || typeof event.eventId !== 'number') continue;
    if (event.eventId <= lastEventId) {
      stats.duplicates += 1;
      continue;
    }
    if (event.eventId !== lastEventId + 1) {
      stats.gaps += 1;
      log(`разрыв последовательности: ожидался ${lastEventId + 1}, пришёл ${event.eventId}`);
    }
    lastEventId = event.eventId;
    stats.received += 1;
  }
}

function scheduleReconnect() {
  if (finished || reconnectTimer) return;
  // Небольшая задержка вместо мгновенного переподключения — как у клиента.
  const delay = 250 + Math.round(Math.random() * 250);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect() {
  if (finished) return;
  const url = new URL(wsUrl);
  url.searchParams.set('lastEventId', String(lastEventId));
  if (epoch) url.searchParams.set('epoch', epoch);

  const ws = new WebSocket(url);
  socket = ws;
  stats.connects += 1;

  ws.addEventListener('open', () => {
    log(`WS открыт (lastEventId=${lastEventId}, epoch=${epoch ?? '—'})`);
  });

  ws.addEventListener('message', (event) => {
    // После ротации старый сокет может доставить уже буферизованные сообщения.
    // Реальный клиент отписывает обработчики при закрытии; soak делает то же,
    // иначе replay на новом сокете и «хвост» старого дают ложные дубли.
    if (socket !== ws) return;
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }

    if (message.type === 'hello') {
      stats.hellos += 1;
      if (typeof message.epoch === 'string') epoch = message.epoch;
      if (message.resyncRequired) {
        stats.resyncs += 1;
        if (typeof message.lastEventId === 'number') lastEventId = message.lastEventId;
        log(`resyncRequired=true → принимаем позицию ${lastEventId} и переподключаемся`);
        try {
          ws.close(1012, 'resync');
        } catch {
          // ignore
        }
      }
      return;
    }

    if (message.type === 'replay') {
      stats.replays += 1;
      stats.replayEvents += message.events?.length ?? 0;
      acceptEvents(message.events);
      return;
    }

    if (message.type === 'batch') {
      stats.batches += 1;
      acceptEvents(message.events);
      return;
    }

    if (message.type === 'ping') {
      stats.pings += 1;
      try {
        ws.send(JSON.stringify({ type: 'pong', t: message.t }));
      } catch {
        // ignore
      }
      return;
    }

    if (message.type === 'resync-required') {
      stats.resyncs += 1;
    }
  });

  ws.addEventListener('close', () => {
    if (socket !== ws) return;
    socket = null;
    if (!finished) scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    // За ошибкой всегда следует close — переподключение запланирует он.
  });
}

function rotate() {
  if (finished) return;
  stats.rotations += 1;
  const current = socket;
  if (
    current &&
    (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING)
  ) {
    log(`плановая ротация #${stats.rotations}: закрываем WS, переподключимся с lastEventId=${lastEventId}`);
    try {
      current.close(1000, 'soak-rotation');
    } catch {
      // ignore
    }
    return;
  }
  if (!reconnectTimer) connect();
}

async function sample() {
  try {
    const metrics = await fetchJson('/metrics');
    stats.samples += 1;
    stats.maxWsClients = Math.max(stats.maxWsClients, metrics.wsClients);
    if (stats.samples % 2 === 1) {
      log(
        `/metrics: wsClients=${metrics.wsClients}, generated=${metrics.eventsGenerated}, ` +
          `sent=${metrics.eventsSent}, buffer=${metrics.bufferSize}, lag=${metrics.lagMs}ms; ` +
          `получено=${stats.received}, дублей=${stats.duplicates}, разрывов=${stats.gaps}`,
      );
    }
  } catch (error) {
    log(`/metrics недоступен: ${error.message}`);
  }
}

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      return await fetchJson('/healthz');
    } catch {
      await sleep(200);
    }
  }
  throw new Error(`Сервер ${baseUrl} не отвечает на /healthz`);
}

async function finish(initialEpoch) {
  finished = true;
  clearInterval(rotationTimer);
  clearInterval(sampleTimer);
  clearTimeout(reconnectTimer);

  const current = socket;
  socket = null;
  if (current) {
    try {
      current.close(1000, 'soak-finished');
    } catch {
      // ignore
    }
  }

  let metrics = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(150);
    try {
      metrics = await fetchJson('/metrics');
      if (metrics.wsClients === 0) break;
    } catch {
      // сервер мог ещё не ответить — повторим
    }
  }

  const [health, summary, page] = await Promise.all([
    fetchJson('/healthz'),
    fetchJson('/api/summary'),
    fetchJson('/api/items?limit=1&sort=id&order=asc'),
  ]);

  const summarySum = Object.values(summary.byStatus ?? {}).reduce((sum, value) => sum + value, 0);
  const pageSummarySum = Object.values(page.summary ?? {}).reduce((sum, value) => sum + value, 0);
  const checks = [
    ['получены live-события', stats.received > 0],
    ['нет дублей eventId', stats.duplicates === 0],
    ['нет разрывов последовательности eventId', stats.gaps === 0],
    ['resync-required не потребовался (буфера хватило)', stats.resyncs === 0],
    ['на сервере не более 1 WS-клиента', stats.maxWsClients <= 1],
    ['после закрытия wsClients = 0', metrics?.wsClients === 0],
    ['/healthz отвечает ok', health?.status === 'ok'],
    ['/api/summary: сумма статусов = total', summarySum === summary?.total],
    ['/api/items: summary согласован с total', pageSummarySum === page?.total],
    [
      'epoch не менялся за время soak',
      Boolean(initialEpoch) && summary?.epoch === initialEpoch && health?.epoch === initialEpoch,
    ],
    [
      'lastEventId не отстал от сервера',
      typeof metrics?.lastEventId === 'number' && lastEventId <= metrics.lastEventId,
    ],
  ];

  console.log('\n=== Итог soak-теста ===');
  console.log(
    JSON.stringify(
      {
        baseUrl,
        durationSec,
        reconnectEverySec,
        stats,
        server: {
          health,
          metrics,
          summaryTotal: summary?.total,
          summaryByStatus: summary?.byStatus,
          pageTotal: page?.total,
          clientLastEventId: lastEventId,
        },
      },
      null,
      2,
    ),
  );

  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`${ok ? '✓' : '✗'} ${name}`);
    if (!ok) failed += 1;
  }

  if (failed > 0) {
    console.error(`\nПровалено проверок: ${failed}`);
    process.exitCode = 1;
  } else {
    console.log('\nВсе проверки пройдены.');
  }
}

async function main() {
  console.log(
    `Soak: ${baseUrl}, ${durationSec}s, переподключение каждые ${reconnectEverySec}s, ` +
      `выборка /metrics каждые ${sampleEveryMs / 1_000}s`,
  );
  await waitForServer();
  const initialMetrics = await fetchJson('/metrics');
  lastEventId = initialMetrics.lastEventId;
  epoch = initialMetrics.epoch;
  console.log(
    `Стартовая позиция: lastEventId=${lastEventId}, epoch=${epoch}, буфер=${initialMetrics.bufferSize}`,
  );

  connect();
  sampleTimer = setInterval(sample, sampleEveryMs);
  rotationTimer = setInterval(rotate, reconnectEverySec * 1_000);

  await sleep(durationSec * 1_000);
  await finish(initialMetrics.epoch);
}

process.on('SIGINT', () => {
  console.log('\nПрервано пользователем.');
  process.exit(130);
});

main().catch((error) => {
  console.error('Soak завершился с ошибкой:', error);
  process.exitCode = 1;
});
