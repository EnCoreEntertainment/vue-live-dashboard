<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type { HelloMessage, Status } from '@live-dashboard/shared';
import ItemsTable from './components/ItemsTable.vue';
import SummaryCards from './components/SummaryCards.vue';
import { useLiveConnection, type LiveConnection } from './composables/useLiveConnection';
import { useTheme } from './composables/useTheme';
import { useItemsStore } from './stores/items';

const store = useItemsStore();
const { theme, toggleTheme } = useTheme();
const searchInput = ref('');

let searchTimer: ReturnType<typeof setTimeout> | null = null;
let rateTimer: ReturnType<typeof setInterval> | null = null;
let resyncing = false;
let unmounted = false;

watch(searchInput, (value) => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    store.setSearch(value);
  }, 300);
});

let connection: LiveConnection;

async function handleResync(): Promise<void> {
  if (resyncing) return;
  resyncing = true;
  try {
    connection.disconnect();
    await store.loadInitial();
  } finally {
    if (!unmounted) connection.connect();
    resyncing = false;
  }
}

function onHello(hello: HelloMessage): void {
  if (store.epoch && hello.epoch !== store.epoch) {
    void handleResync();
    return;
  }
  if (!store.epoch) {
    store.epoch = hello.epoch;
  }
  if (hello.resyncRequired) {
    void handleResync();
  }
}

connection = useLiveConnection({
  url: () => `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws`,
  getLastEventId: () => store.lastEventId,
  getEpoch: () => store.epoch,
  onEvents: (events) => store.applyEvents(events),
  onHello,
  onResyncRequired: () => {
    void handleResync();
  },
});

const status = connection.status;
const statusLabel = computed(() => {
  if (status.value === 'connected') return 'Подключено';
  if (status.value === 'offline') return 'Офлайн';
  return 'Переподключение';
});

watch(
  () => store.resyncRequested,
  () => {
    void handleResync();
  },
);

function onStatusChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value as Status | '';
  store.setStatus(value);
}

onMounted(async () => {
  await store.loadInitial();
  if (unmounted) return;
  connection.connect();
  rateTimer = setInterval(() => {
    store.tick();
  }, 500);
});

onUnmounted(() => {
  unmounted = true;
  if (searchTimer) clearTimeout(searchTimer);
  if (rateTimer) clearInterval(rateTimer);
  connection.dispose();
  store.dispose();
});
</script>

<template>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <div class="logo" aria-hidden="true">
          <span class="logo-pulse"></span>
        </div>
        <div class="brand-text">
          <h1>Live Dashboard</h1>
          <p>Vue 3 · Pinia · Fastify · WebSocket</p>
        </div>
      </div>

      <div class="topbar-stats">
        <div class="stat">
          <span class="stat-label">События / с</span>
          <span class="stat-value" data-testid="events-per-sec">{{ store.eventRate }}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Последнее событие</span>
          <span class="stat-value mono" data-testid="last-event-id">#{{ store.lastEventId }}</span>
        </div>
        <div
          class="connection"
          :data-status="status"
          data-testid="connection-status"
          role="status"
          aria-live="polite"
        >
          <span class="connection-dot"></span>
          <span>{{ statusLabel }}</span>
        </div>
        <button
          type="button"
          class="icon-btn"
          data-testid="theme-toggle"
          :title="theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'"
          :aria-label="theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'"
          @click="toggleTheme"
        >
          <svg v-if="theme === 'dark'" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <circle cx="12" cy="12" r="4.2" fill="currentColor" />
            <path
              d="M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
            />
          </svg>
          <svg v-else viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              d="M20.2 14.6A8.3 8.3 0 0 1 9.4 3.8a.8.8 0 0 0-1-.9A9.4 9.4 0 1 0 21 16a.8.8 0 0 0-.8-1.4Z"
              fill="currentColor"
            />
          </svg>
        </button>
      </div>
    </header>

    <main class="main">
      <SummaryCards :summary="store.summary" :total="store.summaryTotal" />

      <section class="panel" aria-label="Таблица элементов">
        <div class="toolbar">
          <div class="toolbar-left">
            <label class="search-box">
              <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
                <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8" />
                <path d="m16 16 4.5 4.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
              </svg>
              <input
                v-model="searchInput"
                type="search"
                placeholder="Поиск по названию или ID…"
                aria-label="Поиск"
                autocomplete="off"
                data-testid="search-input"
              />
            </label>
            <select
              class="select"
              :value="store.filters.status"
              aria-label="Фильтр по статусу"
              data-testid="status-filter"
              @change="onStatusChange"
            >
              <option value="">Все статусы</option>
              <option value="active">Активные</option>
              <option value="pending">В ожидании</option>
              <option value="blocked">Заблокированы</option>
              <option value="done">Завершены</option>
            </select>
          </div>
          <div class="toolbar-right">
            <button
              type="button"
              class="btn btn-ghost"
              :class="{ 'is-active': store.paused }"
              data-testid="pause-toggle"
              @click="store.togglePause()"
            >
              <span class="btn-glyph" aria-hidden="true">{{ store.paused ? '▶' : '❚❚' }}</span>
              {{ store.paused ? 'Продолжить' : 'Пауза' }}
            </button>
          </div>
        </div>

        <div v-if="store.paused" class="banner banner-paused" data-testid="paused-banner">
          Поток на паузе — в буфере {{ store.pausedCount }} событий. Таблица обновится после возобновления.
        </div>
        <div v-if="store.error" class="banner banner-error" role="alert">{{ store.error }}</div>

        <ItemsTable
          :items="store.items"
          :highlighted="store.highlighted"
          :sort="store.filters.sort"
          :order="store.filters.order"
          :loading="store.loading"
          :reload-key="store.reloadCount"
          @sort="store.sortBy"
        />

        <footer class="table-footer">
          <span class="footer-count" data-testid="footer-count">
            Показано <strong data-testid="loaded-count">{{ store.loaded.toLocaleString('ru-RU') }}</strong> из
            <strong data-testid="total-count">{{ store.total.toLocaleString('ru-RU') }}</strong>
          </span>
          <button
            v-if="store.hasMore"
            type="button"
            class="btn btn-primary"
            :disabled="store.loadingMore"
            data-testid="load-more"
            @click="store.loadMore()"
          >
            {{ store.loadingMore ? 'Загрузка…' : 'Загрузить ещё 100' }}
          </button>
          <span v-else class="footer-muted">Все строки загружены</span>
        </footer>
      </section>

      <footer class="page-footer">
        Батчи событий 100 мс · heartbeat 15 с · ring buffer 10 000 событий · виртуализация DOM
      </footer>
    </main>
  </div>
</template>
