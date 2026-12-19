import type { Item, Status } from '@live-dashboard/shared';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FILTERS,
  filterAndSort,
  formatAmount,
  matchesFilter,
  shortItemId,
  type FilterState,
} from '../src/lib/query';

function item(id: string, overrides: Partial<Item> = {}): Item {
  return {
    id,
    name: `Item ${id}`,
    status: 'active',
    amount: 100,
    updatedAt: '2026-01-01T10:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

const sample: Item[] = [
  item('item-0003', { name: 'Bravo', status: 'done', amount: 300, updatedAt: '2026-01-03T10:00:00.000Z' }),
  item('item-0001', { name: 'alpha', status: 'active', amount: 100, updatedAt: '2026-01-01T10:00:00.000Z' }),
  item('item-0002', { name: 'Charlie', status: 'pending', amount: 200, updatedAt: '2026-01-02T10:00:00.000Z' }),
];

describe('filterAndSort', () => {
  it('sorts by every supported field in both directions', () => {
    const byId = filterAndSort(sample, { ...DEFAULT_FILTERS });
    expect(byId.map((row) => row.id)).toEqual(['item-0001', 'item-0002', 'item-0003']);

    const byIdDesc = filterAndSort(sample, { ...DEFAULT_FILTERS, order: 'desc' });
    expect(byIdDesc.map((row) => row.id)).toEqual(['item-0003', 'item-0002', 'item-0001']);

    const byName = filterAndSort(sample, { ...DEFAULT_FILTERS, sort: 'name' });
    expect(byName.map((row) => row.name)).toEqual(['alpha', 'Bravo', 'Charlie']);

    const byAmountDesc = filterAndSort(sample, { sort: 'amount', order: 'desc', status: '', q: '' });
    expect(byAmountDesc.map((row) => row.amount)).toEqual([300, 200, 100]);

    const byStatus = filterAndSort(sample, { sort: 'status', order: 'asc', status: '', q: '' });
    expect(byStatus.map((row) => row.status)).toEqual(['active', 'done', 'pending']);

    const byUpdatedDesc = filterAndSort(sample, {
      sort: 'updatedAt',
      order: 'desc',
      status: '',
      q: '',
    });
    expect(byUpdatedDesc.map((row) => row.id)).toEqual(['item-0003', 'item-0002', 'item-0001']);
  });

  it('breaks ties by id consistently', () => {
    const tied = [
      item('item-0002', { amount: 50 }),
      item('item-0001', { amount: 50 }),
      item('item-0003', { amount: 50 }),
    ];
    const asc = filterAndSort(tied, { sort: 'amount', order: 'asc', status: '', q: '' });
    expect(asc.map((row) => row.id)).toEqual(['item-0001', 'item-0002', 'item-0003']);
    const desc = filterAndSort(tied, { sort: 'amount', order: 'desc', status: '', q: '' });
    expect(desc.map((row) => row.id)).toEqual(['item-0003', 'item-0002', 'item-0001']);
  });

  it('filters by status and case-insensitive search across name and id', () => {
    const filter: FilterState = { ...DEFAULT_FILTERS, status: 'active' };
    expect(filterAndSort(sample, filter).map((row) => row.id)).toEqual(['item-0001']);

    const byName = filterAndSort(sample, { ...DEFAULT_FILTERS, q: 'CHARL' });
    expect(byName.map((row) => row.id)).toEqual(['item-0002']);

    const byId = filterAndSort(sample, { ...DEFAULT_FILTERS, q: '0003' });
    expect(byId.map((row) => row.id)).toEqual(['item-0003']);

    const withSpaces = filterAndSort(sample, { ...DEFAULT_FILTERS, q: '  alpha  ', status: 'done' });
    expect(withSpaces).toEqual([]);
  });

  it('does not mutate the source array', () => {
    const source = [...sample];
    filterAndSort(source, { ...DEFAULT_FILTERS, sort: 'amount', order: 'desc' });
    expect(source.map((row) => row.id)).toEqual(sample.map((row) => row.id));
  });
});

describe('matchesFilter', () => {
  it('checks status and trimmed lowercase query', () => {
    const row = item('item-0010', { name: 'Widget Alpha', status: 'pending' });
    const status: Status = 'pending';
    expect(matchesFilter(row, { ...DEFAULT_FILTERS, status })).toBe(true);
    expect(matchesFilter(row, { ...DEFAULT_FILTERS, status: 'blocked' })).toBe(false);
    expect(matchesFilter(row, { ...DEFAULT_FILTERS, q: 'widget' })).toBe(true);
    expect(matchesFilter(row, { ...DEFAULT_FILTERS, q: 'ITEM-0010' })).toBe(true);
    expect(matchesFilter(row, { ...DEFAULT_FILTERS, q: 'nothing' })).toBe(false);
    expect(matchesFilter(row, { ...DEFAULT_FILTERS, q: '   ' })).toBe(true);
  });
});

describe('formatting helpers', () => {
  it('shortens generated ids and keeps other ids intact', () => {
    expect(shortItemId('item-0042')).toBe('#0042');
    expect(shortItemId('custom-id')).toBe('custom-id');
  });

  it('formats amounts with a ruble sign', () => {
    const formatted = formatAmount(12345);
    expect(formatted.replace(/\s/g, ' ')).toBe('12 345 ₽');
  });
});
