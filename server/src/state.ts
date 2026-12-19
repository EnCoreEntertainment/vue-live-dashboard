import fs from 'node:fs';
import path from 'node:path';
import type { PersistedState } from './store';

function isValidState(value: unknown): value is PersistedState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PersistedState>;
  return (
    candidate.version === 1 &&
    typeof candidate.epoch === 'string' &&
    typeof candidate.lastEventId === 'number' &&
    typeof candidate.nextItemNumber === 'number' &&
    Array.isArray(candidate.items) &&
    Array.isArray(candidate.events)
  );
}

export function loadState(file: string): PersistedState | null {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isValidState(parsed)) {
      console.warn(`[state] ${file} has an unsupported shape, starting fresh`);
      return null;
    }
    return parsed;
  } catch (error) {
    console.warn(`[state] failed to load ${file}:`, error);
    return null;
  }
}

export function saveState(file: string, state: PersistedState): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state), 'utf8');
    fs.renameSync(temp, file);
  } catch (error) {
    console.error(`[state] failed to save ${file}:`, error);
  }
}
