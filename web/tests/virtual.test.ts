import { describe, expect, it } from 'vitest';
import { getVirtualRange } from '../src/lib/virtual';

describe('getVirtualRange', () => {
  it('returns an empty range for an empty list or zero row height', () => {
    expect(
      getVirtualRange({ scrollTop: 0, viewportHeight: 500, rowHeight: 48, total: 0 }),
    ).toEqual({ start: 0, end: 0, offset: 0, totalHeight: 0 });
    expect(
      getVirtualRange({ scrollTop: 0, viewportHeight: 500, rowHeight: 0, total: 10 }),
    ).toEqual({ start: 0, end: 0, offset: 0, totalHeight: 0 });
  });

  it('renders only the visible slice plus overscan at the top', () => {
    const range = getVirtualRange({
      scrollTop: 0,
      viewportHeight: 480,
      rowHeight: 48,
      total: 1000,
      overscan: 6,
    });
    // visibleCount = ceil(480 / 48) + 1 = 11, end = 11 + 6 = 17
    expect(range).toEqual({ start: 0, end: 17, offset: 0, totalHeight: 48_000 });
    expect(range.end - range.start).toBeLessThan(40);
  });

  it('keeps the DOM window small in the middle of a 1000+ row list', () => {
    const range = getVirtualRange({
      scrollTop: 4800,
      viewportHeight: 480,
      rowHeight: 48,
      total: 1500,
      overscan: 6,
    });
    expect(range.start).toBe(94);
    expect(range.end).toBe(117);
    expect(range.offset).toBe(94 * 48);
    expect(range.totalHeight).toBe(1500 * 48);
    expect(range.end - range.start).toBe(23);
  });

  it('clamps the window at the bottom of the list', () => {
    const range = getVirtualRange({
      scrollTop: 48_000 - 480,
      viewportHeight: 480,
      rowHeight: 48,
      total: 1000,
      overscan: 6,
    });
    expect(range.start).toBe(984);
    expect(range.end).toBe(1000);
    expect(range.offset).toBe(984 * 48);
  });

  it('handles short lists, negative scroll and over-scrolled positions', () => {
    expect(
      getVirtualRange({ scrollTop: 1000, viewportHeight: 500, rowHeight: 48, total: 5 }),
    ).toEqual({ start: 0, end: 5, offset: 0, totalHeight: 240 });

    const negative = getVirtualRange({
      scrollTop: -120,
      viewportHeight: 480,
      rowHeight: 48,
      total: 1000,
      overscan: 2,
    });
    expect(negative.start).toBe(0);
    expect(negative.end).toBe(13);

    const beyond = getVirtualRange({
      scrollTop: 999_999,
      viewportHeight: 480,
      rowHeight: 48,
      total: 1000,
      overscan: 6,
    });
    expect(beyond.start).toBeLessThan(1000);
    expect(beyond.end).toBe(1000);
  });

  it('supports zero overscan and a zero-height viewport', () => {
    const noOverscan = getVirtualRange({
      scrollTop: 480,
      viewportHeight: 480,
      rowHeight: 48,
      total: 1000,
      overscan: 0,
    });
    expect(noOverscan).toEqual({ start: 10, end: 21, offset: 480, totalHeight: 48_000 });

    const zeroViewport = getVirtualRange({
      scrollTop: 0,
      viewportHeight: 0,
      rowHeight: 48,
      total: 100,
      overscan: 0,
    });
    expect(zeroViewport).toEqual({ start: 0, end: 1, offset: 0, totalHeight: 4800 });
  });
});
