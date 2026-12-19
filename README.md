# vue-live-dashboard

[![CI](https://github.com/EnCoreEntertainment/vue-live-dashboard/actions/workflows/ci.yml/badge.svg)](https://github.com/EnCoreEntertainment/vue-live-dashboard/actions/workflows/ci.yml)

**Русский** · [English](README.en.md)

Демо live-таблицы: **Vue 3 + Vite + TypeScript + Pinia**, **Node 22 + Fastify + ws**.
1000+ строк с виртуализацией, серверные фильтр/сортировка/пагинация, WebSocket-батчи
каждые 100 мс, resume через `lastEventId`, кольцевой буфер 10 000 событий и resync.
UI — на русском; документация — на русском и английском.

![Живые обновления и переподключение](docs/demo.gif)

| Светлая тема | Тёмная тема |
| --- | --- |
| ![Светлая](docs/screenshot-light.png) | ![Тёмная](docs/screenshot-dark.png) |

> Ссылка на CI: <https://github.com/EnCoreEntertainment/vue-live-dashboard/actions>.

## Возможности

- Виртуализация без библиотек: строка 48 px, overscan 6, в DOM ~20–60 строк при 1000+ загруженных.
- Таблица: серверные `status`, `q`, `sort`, `order`, keyset-`cursor`, `limit`; поиск с debounce 300 мс; «Загрузить ещё 100».
- Live: генератор 20–100 событий/с (детерминированный сид), батчи раз в 100 мс, подсветка строк 1.5 с, счётчик событий/с.
- Pinia store: батч-мутации, дедупликация по `eventId`, защита от stale `version`, пауза/возобновление без потерь.
- Reconnect: backoff 0.5→15 с с jitter 0.5–1.0, watchdog 35 с, статусы `connected | reconnecting | offline`.
- Heartbeat: app-level ping/pong каждые 15 с, мёртвый клиент освобождается ≤ 30 с.
- Темы dark/light на CSS-переменных, адаптивность от 1024 px.
- Операционное: `/healthz`, `/metrics`, JSON-персистентность при SIGTERM, graceful shutdown.
- Тесты: Vitest (server + web), Playwright smoke, soak-скрипт; CI, Docker (non-root), gitleaks.

## Архитектура

```mermaid
flowchart LR
  G[Генератор<br/>40 событий/с] --> S[Fastify + Store<br/>ring buffer 10k]
  S -->|GET /api/items<br/>keyset + summary| V[Vue 3 SPA]
  S -->|WS /ws<br/>hello / replay / batch / ping| V
  V --> P[Pinia store<br/>дедупликация, gap detection]
  P --> T[Виртуализированная таблица]
  S -. SIGTERM .-> F[(JSON state)]
```

Монорепозиторий npm workspaces: `shared/` (типы протокола), `server/` (Fastify, store,
генератор, батчер, пагинация, состояние), `web/` (Vue 3, Pinia, компоненты, composables),
`e2e/` (Playwright), `scripts/` (soak, скриншоты).

## Быстрый старт

Нужен Node.js 22+.

```bash
npm ci
npm run dev        # API :3000 + Vite :5173 (проксирует /api и /ws)
npm test           # Vitest: server + web
npm run e2e        # build + Playwright smoke
```

Сборка и предпросмотр: `npm run build && npm start` (API :3000), `npm run preview -w web` (:4173).

Docker (один `make up`):

```bash
docker compose up --build   # UI: http://localhost:8080
make up                     # то же самое
```

- `server` — multi-stage `node:22-alpine`, `USER node`, volume `/data` для состояния.
- `web` — сборка Vite + `nginxinc/nginx-unprivileged:1.27-alpine`, проксирует `/api`, `/ws`, `/healthz`, `/metrics`.
- Остановка: `docker compose down` (или `make down` — с удалением volume).

## Конфигурация

| Переменная | По умолчанию | Назначение |
| --- | --- | --- |
| `HOST`, `PORT` | `0.0.0.0`, `3000` | Интерфейс и порт API |
| `SEED` | `42` | Сид генератора |
| `EVENT_RATE` | `40` | Событий/с (20–100) |
| `INITIAL_ITEMS`, `MIN_ITEMS` | `1500`, `1000` | Стартовый сид и нижняя граница |
| `RING_BUFFER_SIZE` | `10000` | Глубина буфера для replay |
| `STATE_FILE` | `data/state.json` | JSON-состояние (`''` отключает) |
| `STATE_SAVE_INTERVAL_MS` | `30000` | Периодическое сохранение |
| `GENERATOR`, `GENERATOR_INTERVAL_MS` | `on`, `100` | Генератор и его тик |
| `BATCH_INTERVAL_MS`, `BATCH_MAX_SIZE` | `100`, `500` | Параметры батчера |
| `HEARTBEAT_INTERVAL_MS` | `15000` | Период app-level ping |
| `LOG_LEVEL` | `info` | Уровень логов Fastify |
| `TEST_CONTROLS` | `off` | Включает `POST /api/test/*` |
| `VITE_API_TARGET`, `VITE_WS_TARGET` | `localhost:3000` | Прокси Vite (dev/preview) |

Полный список — в `.env.example`.

## REST API

- `GET /api/items?status=&q=&sort=&order=&cursor=&limit=` — `items`, `nextCursor`, `total`, `summary`, `asOfEventId`, `epoch`. `sort`: `id|name|status|amount|updatedAt`; `limit` 1…1000 (по умолчанию 100). `summary` — глобальная сводка на тот же `asOfEventId`, что и страница.
- `GET /api/summary` — `{ total, byStatus, asOfEventId, epoch }`.
- `GET /healthz` — `{ status, uptimeSec, wsClients, epoch }`; `GET /metrics` — клиенты, события, батчи, лаг, буфер, `lastEventId`.
- `POST /api/test/generator {paused}` и `POST /api/test/disconnect-clients` — только при `TEST_CONTROLS=on`.

```bash
curl 'http://localhost:3000/api/items?status=active&sort=amount&order=desc&limit=5'
```

Keyset-курсор не «съезжает» при live-вставках/удалениях; `total` в live-таблице может слегка меняться между запросами.

Авторизации нет: `/healthz`, `/metrics` и API открыты; тестовые endpoints выключены по умолчанию (`TEST_CONTROLS=off`).

## WebSocket-протокол

`ws://<host>/ws?lastEventId=<n>&epoch=<string>`

```jsonc
// сервер → клиент
{ "type": "hello", "epoch": "e1", "lastEventId": 57, "resyncRequired": false, "serverTime": "..." }
{ "type": "replay", "events": [ /* LiveEvent[] */ ] }
{ "type": "batch", "events": [ /* LiveEvent[] */ ] }
{ "type": "ping", "t": 1765994400000 }

// клиент → сервер
{ "type": "pong", "t": 1765994400000 }

// LiveEvent
{ "eventId": 58, "type": "item.updated", "itemId": "item-0007", "version": 3,
  "item": { "id": "item-0007", "name": "Item 0007", "status": "done", "amount": 9812,
            "updatedAt": "2026-12-17T18:00:00.000Z", "version": 3 },
  "previousStatus": "active", "at": "2026-12-17T18:00:00.000Z" }
```

- `hello` приходит до регистрации в рассылке; при `resyncRequired: true` (буфер переполнен или сменился `epoch`) клиент не получает батчи и перезагружает REST-снапшот. Отдельное сообщение `resync-required` зарезервировано в контракте — сейчас сигнал передаётся флагом `hello.resyncRequired`.
- `replay` и `batch` упорядочены по `eventId`; клиент отбрасывает `eventId <= lastEventId` и при разрыве инициирует resync.
- Перед `replay` сервер сбрасывает pending-батч уже подключённым клиентам — новый клиент не получает события дважды.
- При штатном `SIGTERM` состояние сохраняется, `epoch` не меняется. При `kill -9` события теряются, `epoch` новый → resync.
- Медленный клиент закрывается сервером, когда `bufferedAmount > 1 МБ`.

## Клиент

- Стартовая загрузка — один `GET /api/items?limit=1000` (items + глобальный `summary` + `asOfEventId`); события, пришедшие во время запроса, применяются после снапшота только если `eventId > asOfEventId`.
- Пауза копит события (до 10 000), resume применяет их одним батчем; переполнение → resync.
- Переподключение: backoff 0.5→15 с с jitter, watchdog 35 с, статусы `connected | reconnecting | offline`, реакция на `online`/`offline` браузера.
- Отладка/e2e: `window.__liveDashboard.snapshot()` → `{ lastEventId, epoch, loaded, total, paused, reloadCount, duplicatesSkipped, summary, items }`.

## Тесты и проверки

```bash
npm run lint && npm run typecheck && npm test && npm run build
npm run e2e        # Playwright, нужен Chromium
npm run soak       # soak против запущенного сервера (SOAK_URL, SOAK_DURATION_SEC, SOAK_RECONNECT_EVERY_SEC)
npm run screenshots
```

| Проверка | Результат |
| --- | --- |
| Vitest | **72 теста**: 29 server (батчер, ring buffer, генератор, пагинация, состояние, WS-интеграция) + 43 web (store, reducer, reconnect-composable, виртуализация, query) |
| Playwright smoke | **6/6**: загрузка/live/виртуализация, debounce/фильтр/сортировка, пауза, темы/1024px, рестарт API + resume, resync |
| Lint / typecheck / build | чисто; server ~26 КБ ESM, web 93.8 КБ JS + 13.4 КБ CSS |
| Soak 300 с, реконнект каждые 10 с | 29 ротаций, 11 860 событий, **0 дублей, 0 разрывов, 0 resync**, `wsClients` max 1 → 0 |
| Heap клиента, 300 с / 19 реконнектов | 3.50 → 3.74 МБ (**+0.24 МБ**), listeners 46 → 46, DOM-строк 18, ошибок 0 |
| Heartbeat (мёртвый клиент) | отключён через 28.9 с, `wsClients` = 0 |
| gitleaks 8.30.1 | `no leaks found` |
| Docker | `server` собран, `uid=1000(node)`, `/healthz` и `/api/items` OK; `web` nginx-конфиг и `uid=101` проверены на временном образе; полная сборка `web` — в CI |

E2E поднимает собранный API (`server/dist/index.js`) и Vite preview; порты переопределяются
`E2E_API_PORT`, `E2E_WEB_PORT`. Без скачанного браузера:
`TMPDIR=/dev/shm/pw-tmp PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npx playwright test`.

## CI

`.github/workflows/ci.yml`, 4 job: **quality** (`npm ci`, lint, typecheck, test, build),
**e2e** (сборка, Chromium, Playwright, artifact отчёта), **docker** (сборка обоих образов,
проверка non-root, `docker compose config` и smoke compose), **gitleaks** (скан истории).

## Лицензия

[MIT](LICENSE). Секретов и коммерческого кода нет. Скриншоты и GIF пересобираются `npm run screenshots`.
