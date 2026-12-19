import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadState, saveState } from '../src/state';
import { Store } from '../src/store';

let tempDir: string | null = null;

afterEach(() => {
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('state persistence', () => {
  it('saves and loads state atomically', () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-dashboard-'));
    const file = path.join(tempDir, 'nested', 'state.json');
    const store = new Store({ ringBufferSize: 10, now: () => 1_700_000_000_000 });
    store.seed(3, 11);
    store.updateItem('item-0001', { status: 'blocked' });

    saveState(file, store.serialize());
    expect(fs.existsSync(file)).toBe(true);

    const loaded = loadState(file);
    expect(loaded).not.toBeNull();
    expect(loaded?.epoch).toBe(store.epoch);
    expect(loaded?.lastEventId).toBe(1);
    expect(loaded?.items).toHaveLength(3);
    expect(loaded?.events).toHaveLength(1);

    const restored = Store.fromSnapshot(loaded!, { ringBufferSize: 10 });
    expect(restored.getItem('item-0001')?.status).toBe('blocked');
    expect(restored.canResume(0)).toBe(true);
  });

  it('returns null for missing, corrupted or incompatible files', () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-dashboard-'));
    expect(loadState(path.join(tempDir, 'missing.json'))).toBeNull();

    const corrupted = path.join(tempDir, 'corrupted.json');
    fs.writeFileSync(corrupted, '{not json', 'utf8');
    expect(loadState(corrupted)).toBeNull();

    const incompatible = path.join(tempDir, 'incompatible.json');
    fs.writeFileSync(incompatible, JSON.stringify({ version: 2 }), 'utf8');
    expect(loadState(incompatible)).toBeNull();
  });
});
