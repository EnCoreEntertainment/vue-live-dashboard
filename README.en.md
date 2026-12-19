# vue-live-dashboard

[![CI](https://github.com/EnCoreEntertainment/vue-live-dashboard/actions/workflows/ci.yml/badge.svg)](https://github.com/EnCoreEntertainment/vue-live-dashboard/actions/workflows/ci.yml)

[Русский](README.md) · **English**

A live-table demo: **Vue 3 + Vite + TypeScript + Pinia**, **Node 22 + Fastify + ws**.
1000+ rows with virtualization, server-side filtering/sorting/pagination, WebSocket
batches every 100 ms, resume via `lastEventId`, a 10,000-event ring buffer and resync.
The UI is in Russian; documentation is available in Russian and English.

![Live updates and reconnect](docs/demo.gif)

| Light theme | Dark theme |
| --- | --- |
| ![Light](docs/screenshot-light.png) | ![Dark](docs/screenshot-dark.png) |

> CI: <https://github.com/EnCoreEntertainment/vue-live-dashboard/actions>.

## Features

- Library-free virtualization: 48 px rows, overscan 6, ~20–60 rows in the DOM with 1000+ loaded.
- Table: server-side `status`, `q`, `sort`, `order`, keyset `cursor`, `limit`; 300 ms search debounce; “Load 100 more”.
- Live: generator at 20–100 events/s (deterministic seed), 100 ms batches, 1.5 s row highlight, events/s counter.
- Pinia store: batched mutations, dedupe by `eventId`, stale `version` guard, lossless pause/resume.
- Reconnect: backoff 0.5→15 s with 0.5–1.0 jitter, 35 s watchdog, `connected | reconnecting | offline` states.
- Heartbeat: app-level ping/pong every 15 s; a dead client is released in ≤ 30 s.
- Dark/light themes via CSS variables, responsive down to 1024 px.
- Operations: `/healthz`, `/metrics`, JSON persistence on SIGTERM, graceful shutdown.
- Tests: Vitest (server + web), Playwright smoke, soak script; CI, Docker (non-root), gitleaks.

## Architecture

```mermaid
flowchart LR
  G[Generator<br/>40 events/s] --> S[Fastify + Store<br/>ring buffer 10k]
  S -->|GET /api/items<br/>keyset + summary| V[Vue 3 SPA]
  S -->|WS /ws<br/>hello / replay / batch / ping| V
  V --> P[Pinia store<br/>dedupe, gap detection]
  P --> T[Virtualized table]
  S -. SIGTERM .-> F[(JSON state)]
```

npm workspaces monorepo: `shared/` (protocol types), `server/` (Fastify, store,
generator, batcher, pagination, persistence), `web/` (Vue 3, Pinia, components,
composables), `e2e/` (Playwright), `scripts/` (soak, screenshots).

## Quick start

Requires Node.js 22+.

```bash
npm ci
npm run dev        # API :3000 + Vite :5173 (proxies /api and /ws)
npm test           # Vitest: server + web
npm run e2e        # build + Playwright smoke
```

Build and preview: `npm run build && npm start` (API :3000), `npm run preview -w web` (:4173).

Docker (one `make up`):

```bash
docker compose up --build   # UI: http://localhost:8080
make up                     # same
```

- `server` — multi-stage `node:22-alpine`, `USER node`, `/data` volume for state.
- `web` — Vite build + `nginxinc/nginx-unprivileged:1.27-alpine`, proxying `/api`, `/ws`, `/healthz`, `/metrics`.
- Stop: `docker compose down` (or `make down` — also removes the volume).

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST`, `PORT` | `0.0.0.0`, `3000` | API interface and port |
| `SEED` | `42` | Generator seed |
| `EVENT_RATE` | `40` | Events/s (20–100) |
| `INITIAL_ITEMS`, `MIN_ITEMS` | `1500`, `1000` | Initial seed and lower bound |
| `RING_BUFFER_SIZE` | `10000` | Replay buffer depth |
| `STATE_FILE` | `data/state.json` | JSON state (`''` disables it) |
| `STATE_SAVE_INTERVAL_MS` | `30000` | Periodic state save |
| `GENERATOR`, `GENERATOR_INTERVAL_MS` | `on`, `100` | Generator and its tick |
| `BATCH_INTERVAL_MS`, `BATCH_MAX_SIZE` | `100`, `500` | Batcher settings |
| `HEARTBEAT_INTERVAL_MS` | `15000` | App-level ping interval |
| `LOG_LEVEL` | `info` | Fastify log level |
| `TEST_CONTROLS` | `off` | Enables `POST /api/test/*` |
| `VITE_API_TARGET`, `VITE_WS_TARGET` | `localhost:3000` | Vite proxy (dev/preview) |

See `.env.example` for the full list.

## REST API

- `GET /api/items?status=&q=&sort=&order=&cursor=&limit=` — `items`, `nextCursor`, `total`, `summary`, `asOfEventId`, `epoch`. `sort`: `id|name|status|amount|updatedAt`; `limit` 1…1000 (default 100). `summary` is the global status summary at the same `asOfEventId` as the page.
- `GET /api/summary` — `{ total, byStatus, asOfEventId, epoch }`.
- `GET /healthz` — `{ status, uptimeSec, wsClients, epoch }`; `GET /metrics` — clients, events, batches, lag, buffer, `lastEventId`.
- `POST /api/test/generator {paused}` and `POST /api/test/disconnect-clients` — only with `TEST_CONTROLS=on`.

```bash
curl 'http://localhost:3000/api/items?status=active&sort=amount&order=desc&limit=5'
```

The keyset cursor does not drift on live inserts/deletes; `total` may change slightly between requests in a live table.

There is no authorization: `/healthz`, `/metrics` and the API are open; test endpoints are off by default (`TEST_CONTROLS=off`).

## WebSocket protocol

`ws://<host>/ws?lastEventId=<n>&epoch=<string>`

```jsonc
// server → client
{ "type": "hello", "epoch": "e1", "lastEventId": 57, "resyncRequired": false, "serverTime": "..." }
{ "type": "replay", "events": [ /* LiveEvent[] */ ] }
{ "type": "batch", "events": [ /* LiveEvent[] */ ] }
{ "type": "ping", "t": 1765994400000 }

// client → server
{ "type": "pong", "t": 1765994400000 }

// LiveEvent
{ "eventId": 58, "type": "item.updated", "itemId": "item-0007", "version": 3,
  "item": { "id": "item-0007", "name": "Item 0007", "status": "done", "amount": 9812,
            "updatedAt": "2026-12-17T18:00:00.000Z", "version": 3 },
  "previousStatus": "active", "at": "2026-12-17T18:00:00.000Z" }
```

- `hello` is sent before the client is registered for broadcasts; with `resyncRequired: true` (buffer overflow or changed `epoch`) the client gets no batches and reloads the REST snapshot. A separate `resync-required` message is reserved in the contract; currently the signal is the `hello.resyncRequired` flag.
- `replay` and `batch` are ordered by `eventId`; the client drops `eventId <= lastEventId` and triggers a resync on a gap.
- Before `replay` the server flushes the pending batch to already connected clients, so a new client never receives the same events twice.
- On graceful `SIGTERM` state is saved and `epoch` is unchanged. After `kill -9` events are lost, `epoch` changes → resync.
- A slow client is closed by the server when `bufferedAmount > 1 MB`.

## Client

- Initial load is a single `GET /api/items?limit=1000` (items + global `summary` + `asOfEventId`); events that arrive during the request are applied after the snapshot only if `eventId > asOfEventId`.
- Pause buffers events (up to 10,000); resume applies them in one batch; overflow → resync.
- Reconnect: backoff 0.5→15 s with jitter, 35 s watchdog, `connected | reconnecting | offline` states, reacts to browser `online`/`offline`.
- Debug/e2e: `window.__liveDashboard.snapshot()` → `{ lastEventId, epoch, loaded, total, paused, reloadCount, duplicatesSkipped, summary, items }`.

## Tests and checks

```bash
npm run lint && npm run typecheck && npm test && npm run build
npm run e2e        # Playwright, requires Chromium
npm run soak       # soak against a running server (SOAK_URL, SOAK_DURATION_SEC, SOAK_RECONNECT_EVERY_SEC)
npm run screenshots
```

| Check | Result |
| --- | --- |
| Vitest | **72 tests**: 29 server (batcher, ring buffer, generator, pagination, state, WS integration) + 43 web (store, reducer, reconnect composable, virtualization, query) |
| Playwright smoke | **6/6**: load/live/virtualization, debounce/filter/sort, pause, themes/1024 px, API restart + resume, resync |
| Lint / typecheck / build | clean; server ~26 KB ESM, web 93.8 KB JS + 13.4 KB CSS |
| Soak 300 s, reconnect every 10 s | 29 rotations, 11,860 events, **0 duplicates, 0 gaps, 0 resyncs**, `wsClients` max 1 → 0 |
| Client heap, 300 s / 19 reconnects | 3.50 → 3.74 MB (**+0.24 MB**), listeners 46 → 46, 18 rows in the DOM, 0 errors |
| Heartbeat (dead client) | disconnected after 28.9 s, `wsClients` = 0 |
| gitleaks 8.30.1 | `no leaks found` |
| Docker | `server` built, `uid=1000(node)`, `/healthz` and `/api/items` OK; `web` nginx config and `uid=101` verified on a temporary image; the full `web` build runs in CI |

E2E starts the built API (`server/dist/index.js`) and Vite preview; ports are overridable via
`E2E_API_PORT`, `E2E_WEB_PORT`. Without a downloaded browser:
`TMPDIR=/dev/shm/pw-tmp PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npx playwright test`.

## CI

`.github/workflows/ci.yml`, 4 jobs: **quality** (`npm ci`, lint, typecheck, test, build),
**e2e** (build, Chromium, Playwright, report artifact), **docker** (build both images,
non-root check, `docker compose config` and compose smoke test), **gitleaks** (history scan).

## License

[MIT](LICENSE). No secrets or commercial code. Screenshots and the GIF are regenerated with `npm run screenshots`.
