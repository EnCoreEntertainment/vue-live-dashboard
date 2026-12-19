import type { Item, SortField, SortOrder, Status } from '@live-dashboard/shared';
import { compareItems, matchesItem } from '@live-dashboard/shared';

export interface FilterState {
  status: Status | '';
  q: string;
  sort: SortField;
  order: SortOrder;
}

export const DEFAULT_FILTERS: FilterState = {
  status: '',
  q: '',
  sort: 'id',
  order: 'asc',
};

export function matchesFilter(item: Item, filter: FilterState): boolean {
  return matchesItem(item, filter.status || undefined, filter.q);
}

export function filterAndSort(items: Iterable<Item>, filter: FilterState): Item[] {
  return [...items]
    .filter((item) => matchesFilter(item, filter))
    .sort((a, b) => compareItems(a, b, filter.sort, filter.order));
}

export const STATUS_LABELS: Record<Status, string> = {
  active: 'Активен',
  pending: 'В ожидании',
  blocked: 'Заблокирован',
  done: 'Завершён',
};

export const STATUS_SHORT_LABELS: Record<Status, string> = {
  active: 'Активные',
  pending: 'В ожидании',
  blocked: 'Заблокированы',
  done: 'Завершены',
};

const amountFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const timeFormatter = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function formatAmount(amount: number): string {
  return `${amountFormatter.format(amount)} ₽`;
}

export function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return timeFormatter.format(date);
}

export function shortItemId(id: string): string {
  const match = /^item-(\d+)$/.exec(id);
  return match ? `#${match[1]}` : id;
}
