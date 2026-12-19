import { defineStore } from 'pinia';
import { computed, reactive, ref, shallowRef } from 'vue';
import {
  INITIAL_WINDOW_SIZE,
  MAX_PAUSE_BUFFER,
  STATUSES,
  type Item,
  type ItemsResponse,
  type LiveEvent,
  type SortField,
  type Status,
} from '@live-dashboard/shared';
import { fetchItems } from '../api';
import { applyEvents as applyEventsToState, createLiveState } from '../lib/events';
import { DEFAULT_FILTERS, filterAndSort, type FilterState } from '../lib/query';

const LOAD_MORE_SIZE = 100;
const HIGHLIGHT_MS = 1_500;
const RATE_WINDOW_MS = 1_000;

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError';
}

function emptySummary(): Record<Status, number> {
  return { active: 0, pending: 0, blocked: 0, done: 0 };
}

export const useItemsStore = defineStore('items', () => {
  const filters = reactive<FilterState>({ ...DEFAULT_FILTERS });

  const items = shallowRef<Item[]>([]);
  const total = ref(0);
  const summary = ref<Record<Status, number>>(emptySummary());
  const lastEventId = ref(0);
  const epoch = ref<string | null>(null);
  const paused = ref(false);
  const pausedCount = ref(0);
  const eventRate = ref(0);
  const highlighted = shallowRef<Set<string>>(new Set());
  const loading = ref(false);
  const loadingMore = ref(false);
  const error = ref<string | null>(null);
  const nextCursor = ref<string | null>(null);
  const resyncRequested = ref(0);
  const duplicatesSkipped = ref(0);
  const reloadCount = ref(0);

  const liveState = createLiveState();
  let pausedBuffer: LiveEvent[] = [];
  let deferredEvents: LiveEvent[] = [];
  let snapshotting = false;
  let loadToken = 0;
  let abortController: AbortController | null = null;
  const highlightTimestamps = new Map<string, number>();
  let rateTimestamps: number[] = [];

  const loaded = computed(() => items.value.length);
  const hasMore = computed(() => nextCursor.value !== null);
  const summaryTotal = computed(() =>
    STATUSES.reduce((sum, status) => sum + (summary.value[status] ?? 0), 0),
  );

  function requestResync(): void {
    resyncRequested.value += 1;
  }

  function syncSummary(): void {
    summary.value = { ...liveState.summary };
  }

  function replaceFromPage(page: ItemsResponse): void {
    liveState.items.clear();
    for (const item of page.items) liveState.items.set(item.id, item);
    liveState.total = page.total;
    liveState.lastEventId = page.asOfEventId;
    liveState.duplicates = 0;
    // The page response carries the global summary as of the same asOfEventId.
    liveState.summary = { ...page.summary };

    duplicatesSkipped.value = 0;
    nextCursor.value = page.nextCursor;
    lastEventId.value = page.asOfEventId;
    epoch.value = page.epoch;
    highlightTimestamps.clear();
    highlighted.value = new Set();

    items.value = filterAndSort(liveState.items.values(), filters);
    total.value = liveState.total;
    syncSummary();
    reloadCount.value += 1;
  }

  function applyResult(result: ReturnType<typeof applyEventsToState>): void {
    if (result.duplicates > 0) {
      duplicatesSkipped.value += result.duplicates;
    }
    if (result.processed > 0) {
      lastEventId.value = liveState.lastEventId;
      const now = Date.now();
      for (let index = 0; index < result.processed; index += 1) {
        rateTimestamps.push(now);
      }
    }
    if (result.changed) {
      items.value = filterAndSort(liveState.items.values(), filters);
    }
    if (result.totalChanged) {
      total.value = liveState.total;
    }
    if (result.summaryChanged) {
      syncSummary();
    }
    if (result.highlights.length > 0) {
      const now = Date.now();
      const next = new Set(highlighted.value);
      for (const id of result.highlights) {
        highlightTimestamps.set(id, now);
        next.add(id);
      }
      highlighted.value = next;
    }
    if (result.gap) {
      requestResync();
    }
  }

  function applyEvents(events: LiveEvent[]): void {
    if (events.length === 0) return;

    if (paused.value) {
      pausedBuffer.push(...events);
      pausedCount.value = pausedBuffer.length;
      if (pausedBuffer.length > MAX_PAUSE_BUFFER) {
        pausedBuffer = [];
        pausedCount.value = 0;
        requestResync();
      }
      return;
    }

    if (snapshotting) {
      deferredEvents.push(...events);
      if (deferredEvents.length > MAX_PAUSE_BUFFER) {
        deferredEvents = [];
        requestResync();
      }
      return;
    }

    applyResult(applyEventsToState(liveState, events, filters));
  }

  function pause(): void {
    if (paused.value) return;
    paused.value = true;
    pausedBuffer = [];
    pausedCount.value = 0;
  }

  function resume(): void {
    if (!paused.value) return;
    paused.value = false;
    const buffered = pausedBuffer;
    pausedBuffer = [];
    pausedCount.value = 0;
    if (buffered.length === 0) return;
    if (snapshotting) {
      deferredEvents.push(...buffered);
      return;
    }
    applyResult(applyEventsToState(liveState, buffered, filters));
  }

  function togglePause(): void {
    if (paused.value) {
      resume();
    } else {
      pause();
    }
  }

  function finishSnapshot(asOfEventId: number): void {
    const pending = deferredEvents;
    deferredEvents = [];
    snapshotting = false;

    const relevant = pending.filter((event) => event.eventId > asOfEventId);
    if (relevant.length === 0) return;

    if (paused.value) {
      pausedBuffer.push(...relevant);
      pausedCount.value = pausedBuffer.length;
      return;
    }

    const first = relevant[0];
    if (first && first.eventId > liveState.lastEventId + 1) {
      requestResync();
      return;
    }

    applyResult(applyEventsToState(liveState, relevant, filters));
  }

  async function loadInitial(): Promise<void> {
    const token = ++loadToken;
    abortController?.abort();
    const controller = new AbortController();
    abortController = controller;
    loading.value = true;
    error.value = null;
    snapshotting = true;
    deferredEvents = [];

    try {
      const page = await fetchItems(
        {
          status: filters.status,
          q: filters.q,
          sort: filters.sort,
          order: filters.order,
          limit: INITIAL_WINDOW_SIZE,
        },
        controller.signal,
      );
      if (token !== loadToken) return;
      replaceFromPage(page);
      finishSnapshot(page.asOfEventId);
    } catch (loadError) {
      if (token !== loadToken || isAbortError(loadError)) return;
      error.value =
        loadError instanceof Error ? `Не удалось загрузить данные: ${loadError.message}` : 'Не удалось загрузить данные';
      finishSnapshot(liveState.lastEventId);
    } finally {
      if (token === loadToken) loading.value = false;
    }
  }

  async function loadMore(): Promise<void> {
    const cursor = nextCursor.value;
    if (loadingMore.value || !cursor) return;
    loadingMore.value = true;
    error.value = null;
    const token = loadToken;
    try {
      const page = await fetchItems({
        status: filters.status,
        q: filters.q,
        sort: filters.sort,
        order: filters.order,
        cursor,
        limit: LOAD_MORE_SIZE,
      });
      if (token !== loadToken) return;
      for (const item of page.items) {
        const existing = liveState.items.get(item.id);
        if (!existing || item.version > existing.version) {
          liveState.items.set(item.id, item);
        }
      }
      liveState.total = page.total;
      nextCursor.value = page.nextCursor;
      items.value = filterAndSort(liveState.items.values(), filters);
      total.value = liveState.total;
    } catch (loadError) {
      if (isAbortError(loadError)) return;
      error.value =
        loadError instanceof Error ? `Не удалось догрузить строки: ${loadError.message}` : 'Не удалось догрузить строки';
    } finally {
      loadingMore.value = false;
    }
  }

  function tick(now = Date.now()): void {
    const rateCutoff = now - RATE_WINDOW_MS;
    if (rateTimestamps.length > 0) {
      rateTimestamps = rateTimestamps.filter((timestamp) => timestamp >= rateCutoff);
    }
    eventRate.value = rateTimestamps.length;

    const highlightCutoff = now - HIGHLIGHT_MS;
    let highlightsChanged = false;
    for (const [id, timestamp] of highlightTimestamps) {
      if (timestamp < highlightCutoff) {
        highlightTimestamps.delete(id);
        highlightsChanged = true;
      }
    }
    if (highlightsChanged) {
      highlighted.value = new Set(highlightTimestamps.keys());
    }
  }

  function setStatus(status: Status | ''): void {
    if (filters.status === status) return;
    filters.status = status;
    void loadInitial();
  }

  function setSearch(q: string): void {
    const next = q.trim();
    if (filters.q === next) return;
    filters.q = next;
    void loadInitial();
  }

  function sortBy(field: SortField): void {
    if (filters.sort === field) {
      filters.order = filters.order === 'asc' ? 'desc' : 'asc';
    } else {
      filters.sort = field;
      filters.order = field === 'updatedAt' || field === 'amount' ? 'desc' : 'asc';
    }
    void loadInitial();
  }

  function dispose(): void {
    loadToken += 1;
    abortController?.abort();
    abortController = null;
    pausedBuffer = [];
    deferredEvents = [];
    rateTimestamps = [];
    highlightTimestamps.clear();
  }

  function debugSnapshot() {
    return {
      lastEventId: lastEventId.value,
      epoch: epoch.value,
      loaded: items.value.length,
      total: total.value,
      paused: paused.value,
      reloadCount: reloadCount.value,
      duplicatesSkipped: duplicatesSkipped.value,
      summary: { ...summary.value },
      items: items.value.map((item) => ({
        id: item.id,
        version: item.version,
        status: item.status,
      })),
    };
  }

  return {
    filters,
    items,
    total,
    summary,
    summaryTotal,
    loaded,
    hasMore,
    lastEventId,
    epoch,
    paused,
    pausedCount,
    eventRate,
    highlighted,
    loading,
    loadingMore,
    error,
    resyncRequested,
    duplicatesSkipped,
    reloadCount,
    applyEvents,
    pause,
    resume,
    togglePause,
    loadInitial,
    loadMore,
    tick,
    setStatus,
    setSearch,
    sortBy,
    dispose,
    debugSnapshot,
  };
});
