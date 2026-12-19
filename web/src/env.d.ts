/// <reference types="vite/client" />

import type { Item, Status } from '@live-dashboard/shared';

export interface DashboardSnapshot {
  lastEventId: number;
  epoch: string | null;
  loaded: number;
  total: number;
  paused: boolean;
  reloadCount: number;
  duplicatesSkipped: number;
  summary: Record<Status, number>;
  items: Array<Pick<Item, 'id' | 'version' | 'status'>>;
}

declare global {
  interface Window {
    /** Read-only test hook exposed by main.ts for Playwright consistency checks. */
    __liveDashboard?: {
      snapshot: () => DashboardSnapshot;
    };
  }
}

export {};
