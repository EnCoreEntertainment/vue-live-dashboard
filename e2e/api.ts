import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ItemsResponse,
  MetricsResponse,
  SummaryResponse,
} from '@live-dashboard/shared';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = path.join(rootDir, 'server', 'dist', 'index.js');

export const API_PORT = Number(process.env.E2E_API_PORT ?? 3100);
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 4173);
export const API_URL = `http://127.0.0.1:${API_PORT}`;

export interface SnapshotItem {
  id: string;
  version: number;
  status: string;
}

export interface DashboardSnapshot {
  lastEventId: number;
  epoch: string | null;
  loaded: number;
  total: number;
  paused: boolean;
  reloadCount: number;
  duplicatesSkipped: number;
  summary: Record<string, number>;
  items: SnapshotItem[];
}

declare global {
  interface Window {
    __liveDashboard?: {
      snapshot: () => DashboardSnapshot;
    };
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ApiStartOptions {
  env?: Record<string, string>;
}

/**
 * Spawns the built Fastify server as a real child process so tests can stop,
 * restart and corrupt it the same way a demo operator would.
 */
export class ApiServer {
  readonly stateDir: string;
  readonly stateFile: string;
  readonly port = API_PORT;
  readonly url = API_URL;
  private child: ChildProcess | null = null;
  private logs = '';

  constructor() {
    this.stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-dashboard-e2e-'));
    this.stateFile = path.join(this.stateDir, 'state.json');
  }

  get output(): string {
    return this.logs;
  }

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  async start(options: ApiStartOptions = {}): Promise<void> {
    if (this.running) throw new Error('API server is already running');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(this.port),
      SEED: '42',
      EVENT_RATE: '60',
      GENERATOR: 'on',
      INITIAL_ITEMS: '1500',
      MIN_ITEMS: '1000',
      RING_BUFFER_SIZE: '10000',
      LOG_LEVEL: 'warn',
      TEST_CONTROLS: 'on',
      STATE_FILE: this.stateFile,
      ...options.env,
    };

    this.logs = '';
    const child = spawn(process.execPath, [serverEntry], {
      cwd: rootDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout?.on('data', (chunk: Buffer) => {
      this.logs += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.logs += chunk.toString();
    });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        this.child = null;
        throw new Error(`API server exited before becoming healthy:\n${this.logs}`);
      }
      try {
        const response = await fetch(`${this.url}/healthz`);
        if (response.ok) return;
      } catch {
        // Server is still starting.
      }
      await delay(100);
    }

    await this.stop();
    throw new Error(`API server did not become healthy in time:\n${this.logs}`);
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    if (child.exitCode !== null) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
        finish();
      }, 5_000);
      child.once('exit', finish);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }

  async restart(options: ApiStartOptions = {}): Promise<void> {
    await this.stop();
    await this.start(options);
  }

  /** Removes the persisted JSON state, simulating a server that lost its data. */
  deleteState(): void {
    fs.rmSync(this.stateFile, { force: true });
  }

  async cleanup(): Promise<void> {
    await this.stop();
    fs.rmSync(this.stateDir, { recursive: true, force: true });
  }
}

export async function getMetrics(): Promise<MetricsResponse> {
  const response = await fetch(`${API_URL}/metrics`);
  if (!response.ok) throw new Error(`GET /metrics failed: HTTP ${response.status}`);
  return (await response.json()) as MetricsResponse;
}

export async function getSummary(): Promise<SummaryResponse> {
  const response = await fetch(`${API_URL}/api/summary`);
  if (!response.ok) throw new Error(`GET /api/summary failed: HTTP ${response.status}`);
  return (await response.json()) as SummaryResponse;
}

export async function getItems(query = ''): Promise<ItemsResponse> {
  const suffix = query ? `?${query}` : '';
  const response = await fetch(`${API_URL}/api/items${suffix}`);
  if (!response.ok) throw new Error(`GET /api/items failed: HTTP ${response.status}`);
  return (await response.json()) as ItemsResponse;
}

export async function setGeneratorPaused(paused: boolean): Promise<{ paused: boolean }> {
  const response = await fetch(`${API_URL}/api/test/generator`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paused }),
  });
  if (!response.ok) throw new Error(`POST /api/test/generator failed: HTTP ${response.status}`);
  return (await response.json()) as { paused: boolean };
}

/** Test-only control: drops all WS clients while the server keeps generating events. */
export async function disconnectClients(): Promise<{ closed: number }> {
  const response = await fetch(`${API_URL}/api/test/disconnect-clients`, { method: 'POST' });
  if (!response.ok) {
    throw new Error(`POST /api/test/disconnect-clients failed: HTTP ${response.status}`);
  }
  return (await response.json()) as { closed: number };
}
