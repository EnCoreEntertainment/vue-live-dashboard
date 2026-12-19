import path from 'node:path';

export interface ServerConfig {
  host: string;
  port: number;
  seed: number;
  eventRate: number;
  ringBufferSize: number;
  stateFile: string | null;
  stateSaveIntervalMs: number;
  generator: boolean;
  logLevel: string;
  batchIntervalMs: number;
  batchMaxSize: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  testControls: boolean;
  initialItems: number;
  minItems: number;
  generatorIntervalMs: number;
}

function readNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function readBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const stateFileRaw = env.STATE_FILE ?? 'data/state.json';
  const stateFile = stateFileRaw.trim() === '' ? null : path.resolve(process.cwd(), stateFileRaw);

  return {
    host: env.HOST ?? '0.0.0.0',
    port: readNumber(env, 'PORT', 3000),
    seed: readNumber(env, 'SEED', 42),
    eventRate: Math.min(500, Math.max(0, readNumber(env, 'EVENT_RATE', 40))),
    ringBufferSize: Math.max(1, Math.floor(readNumber(env, 'RING_BUFFER_SIZE', 10_000))),
    stateFile,
    stateSaveIntervalMs: Math.max(1_000, readNumber(env, 'STATE_SAVE_INTERVAL_MS', 30_000)),
    generator: readBoolean(env, 'GENERATOR', true),
    logLevel: env.LOG_LEVEL ?? 'info',
    batchIntervalMs: Math.max(1, readNumber(env, 'BATCH_INTERVAL_MS', 100)),
    batchMaxSize: Math.max(1, readNumber(env, 'BATCH_MAX_SIZE', 500)),
    heartbeatIntervalMs: Math.max(10, readNumber(env, 'HEARTBEAT_INTERVAL_MS', 15_000)),
    heartbeatTimeoutMs: Math.max(10, readNumber(env, 'HEARTBEAT_TIMEOUT_MS', 30_000)),
    testControls: readBoolean(env, 'TEST_CONTROLS', false),
    initialItems: Math.max(1, Math.floor(readNumber(env, 'INITIAL_ITEMS', 1_500))),
    minItems: Math.max(1, Math.floor(readNumber(env, 'MIN_ITEMS', 1_000))),
    generatorIntervalMs: Math.max(1, readNumber(env, 'GENERATOR_INTERVAL_MS', 100)),
  };
}
