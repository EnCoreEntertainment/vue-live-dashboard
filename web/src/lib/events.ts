import type { Item, LiveEvent, Status } from '@live-dashboard/shared';
import type { FilterState } from './query';
import { matchesFilter } from './query';

export interface LiveState {
  /** Items matching the current filter within the loaded window. */
  items: Map<string, Item>;
  /** Global counters by status (independent of the active filter). */
  summary: Record<Status, number>;
  /** Total number of items matching the current filter on the server. */
  total: number;
  lastEventId: number;
  duplicates: number;
}

export interface ApplyBatchResult {
  changed: boolean;
  summaryChanged: boolean;
  totalChanged: boolean;
  processed: number;
  duplicates: number;
  gap: boolean;
  highlights: string[];
}

export function createLiveState(): LiveState {
  return {
    items: new Map(),
    summary: { active: 0, pending: 0, blocked: 0, done: 0 },
    total: 0,
    lastEventId: 0,
    duplicates: 0,
  };
}

/**
 * Apply an ordered batch of WS events to the store state.
 *
 * - Events with `eventId <= lastEventId` are duplicates (replay overlap) and are skipped.
 * - A missing event id (gap) stops the batch; the caller must trigger a REST resync.
 * - Per-item `version` guards against stale out-of-order payloads.
 * - Summary counters are adjusted even for rows outside the loaded window via `previousStatus`.
 */
export function applyEvents(
  state: LiveState,
  events: LiveEvent[],
  filter: FilterState,
): ApplyBatchResult {
  const result: ApplyBatchResult = {
    changed: false,
    summaryChanged: false,
    totalChanged: false,
    processed: 0,
    duplicates: 0,
    gap: false,
    highlights: [],
  };

  const bumpSummary = (status: Status, delta: number): void => {
    const current = state.summary[status] ?? 0;
    const next = Math.max(0, current + delta);
    if (next !== current) {
      state.summary[status] = next;
      result.summaryChanged = true;
    }
  };

  const bumpTotal = (delta: number): void => {
    const next = Math.max(0, state.total + delta);
    if (next !== state.total) {
      state.total = next;
      result.totalChanged = true;
    }
  };

  for (const event of events) {
    if (event.eventId <= state.lastEventId) {
      state.duplicates += 1;
      result.duplicates += 1;
      continue;
    }

    if (event.eventId !== state.lastEventId + 1) {
      result.gap = true;
      break;
    }

    state.lastEventId = event.eventId;
    result.processed += 1;

    const item = event.item;
    if (!item) continue;
    const existing = state.items.get(event.itemId);

    if (event.type === 'item.created') {
      if (existing && item.version <= existing.version) continue;
      bumpSummary(item.status, 1);
      const nowMatches = matchesFilter(item, filter);
      if (nowMatches) {
        if (!existing) bumpTotal(1);
        state.items.set(item.id, item);
        result.changed = true;
        result.highlights.push(item.id);
      } else if (existing) {
        state.items.delete(item.id);
        bumpTotal(-1);
        result.changed = true;
      }
      continue;
    }

    if (event.type === 'item.updated') {
      if (existing && item.version <= existing.version) continue;
      const oldStatus = event.previousStatus ?? existing?.status ?? item.status;
      if (oldStatus !== item.status) {
        bumpSummary(oldStatus, -1);
        bumpSummary(item.status, 1);
      }

      if (existing) {
        if (matchesFilter(item, filter)) {
          state.items.set(item.id, item);
          result.changed = true;
          result.highlights.push(item.id);
        } else {
          state.items.delete(item.id);
          bumpTotal(-1);
          result.changed = true;
        }
      } else {
        const wasMatch = matchesFilter({ ...item, status: oldStatus }, filter);
        const nowMatches = matchesFilter(item, filter);
        if (wasMatch !== nowMatches) bumpTotal(nowMatches ? 1 : -1);
        if (nowMatches && !wasMatch) {
          state.items.set(item.id, item);
          result.changed = true;
          result.highlights.push(item.id);
        }
      }
      continue;
    }

    // item.deleted
    if (existing) {
      state.items.delete(item.id);
      result.changed = true;
    }
    const deletedStatus = event.previousStatus ?? item.status;
    bumpSummary(deletedStatus, -1);
    if (existing || matchesFilter(item, filter)) {
      bumpTotal(-1);
    }
  }

  return result;
}
