import type { Item, ItemsResponse, Status, SummaryResponse } from '@live-dashboard/shared';

export interface ItemsParams {
  status?: Status | '';
  q?: string;
  sort: string;
  order: string;
  cursor?: string | null;
  limit?: number;
}

function buildItemsUrl(params: ItemsParams): string {
  const search = new URLSearchParams();
  if (params.status) search.set('status', params.status);
  if (params.q) search.set('q', params.q);
  search.set('sort', params.sort);
  search.set('order', params.order);
  if (params.cursor) search.set('cursor', params.cursor);
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  return `/api/items?${search.toString()}`;
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      // ignore non-JSON error bodies
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export async function fetchItems(params: ItemsParams, signal?: AbortSignal) {
  const response = await fetch(buildItemsUrl(params), {
    signal,
    headers: { accept: 'application/json' },
  });
  return readJson<ItemsResponse>(response);
}

export async function fetchSummary(signal?: AbortSignal): Promise<SummaryResponse> {
  const response = await fetch('/api/summary', {
    signal,
    headers: { accept: 'application/json' },
  });
  return readJson<SummaryResponse>(response);
}

export type { Item };
