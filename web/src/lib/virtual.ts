export interface VirtualRange {
  start: number;
  end: number;
  offset: number;
  totalHeight: number;
}

export interface VirtualRangeInput {
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  total: number;
  overscan?: number;
}

/**
 * Pure virtualization math: given the scroll offset and viewport size,
 * return the slice of rows that needs to exist in the DOM.
 */
export function getVirtualRange({
  scrollTop,
  viewportHeight,
  rowHeight,
  total,
  overscan = 6,
}: VirtualRangeInput): VirtualRange {
  if (total <= 0 || rowHeight <= 0) {
    return { start: 0, end: 0, offset: 0, totalHeight: 0 };
  }

  const safeScrollTop = Math.max(0, scrollTop);
  const safeViewportHeight = Math.max(0, viewportHeight);
  const totalHeight = total * rowHeight;
  // Ignore over-scrolling past the real content bounds.
  const clampedScrollTop = Math.min(safeScrollTop, Math.max(0, totalHeight - safeViewportHeight));
  const firstVisible = Math.floor(clampedScrollTop / rowHeight);
  const visibleCount = Math.ceil(safeViewportHeight / rowHeight) + 1;

  const start = Math.max(0, Math.min(total - 1, firstVisible - overscan));
  const end = Math.min(total, Math.max(start, firstVisible + visibleCount + overscan));

  return {
    start,
    end,
    offset: start * rowHeight,
    totalHeight,
  };
}
