import { compareItems, matchesItem } from '@live-dashboard/shared';
import type { Item, SortField, SortOrder } from '@live-dashboard/shared';

export { compareItems };
export { matchesItem as matchesFilters };

export class InvalidCursorError extends Error {
  constructor() {
    super('Invalid cursor');
    this.name = 'InvalidCursorError';
  }
}

export interface CursorPayload {
  sort: SortField;
  order: SortOrder;
  v: string | number;
  id: string;
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): CursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<CursorPayload>;
    const validSort = ['id', 'name', 'status', 'amount', 'updatedAt'].includes(parsed.sort ?? '');
    const validOrder = parsed.order === 'asc' || parsed.order === 'desc';
    const validValue = typeof parsed.v === 'string' || typeof parsed.v === 'number';
    if (!validSort || !validOrder || !validValue || typeof parsed.id !== 'string') {
      throw new InvalidCursorError();
    }
    return parsed as CursorPayload;
  } catch (error) {
    if (error instanceof InvalidCursorError) throw error;
    throw new InvalidCursorError();
  }
}

function compareRaw(
  aValue: string | number,
  bValue: string | number,
  sort: SortField,
): number {
  if (sort === 'amount') {
    return Number(aValue) - Number(bValue);
  }
  if (sort === 'updatedAt') {
    return Date.parse(String(aValue)) - Date.parse(String(bValue));
  }
  return String(aValue).localeCompare(String(bValue));
}

export function compareItemToCursor(item: Item, cursor: CursorPayload): number {
  const base = compareRaw(item[cursor.sort], cursor.v, cursor.sort);
  const withTieBreak = base !== 0 ? base : item.id.localeCompare(cursor.id);
  return cursor.order === 'asc' ? withTieBreak : -withTieBreak;
}

export function sortValueOf(item: Item, sort: SortField): string | number {
  return item[sort];
}

export function normalizeLimit(raw: unknown): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value)) return 100;
  return Math.min(1000, Math.max(1, Math.floor(value)));
}
