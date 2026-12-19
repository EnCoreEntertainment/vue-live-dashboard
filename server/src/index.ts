import type { LiveEvent } from '@live-dashboard/shared';
import { EventBatcher } from './batcher';
import { loadConfig } from './config';
import { EventGenerator } from './generator';
import { buildServer } from './server';
import { loadState, saveState } from './state';
import { Store } from './store';

async function main(): Promise<void> {
  const config = loadConfig();
  const persisted = config.stateFile ? loadState(config.stateFile) : null;
  const store = persisted
    ? Store.fromSnapshot(persisted, { ringBufferSize: config.ringBufferSize })
    : new Store({ ringBufferSize: config.ringBufferSize });

  if (!persisted) {
    store.seed(config.initialItems, config.seed);
  }

  let broadcast: ((events: LiveEvent[]) => void) | null = null;
  const batcher = new EventBatcher(config.batchIntervalMs, config.batchMaxSize, (events) => {
    broadcast?.(events);
  });
  const generator = new EventGenerator(store, {
    rate: config.eventRate,
    seed: config.seed,
    minItems: config.minItems,
    intervalMs: config.generatorIntervalMs,
    onEvent: (event) => batcher.push(event),
  });

  const built = await buildServer({
    store,
    config,
    generator,
    flushPending: () => batcher.flush(),
  });
  broadcast = built.broadcast;
  const { app } = built;

  if (config.generator) {
    batcher.start();
    generator.start();
  } else {
    generator.pause();
  }

  const persist = (): void => {
    if (config.stateFile) {
      saveState(config.stateFile, store.serialize());
    }
  };

  let saveTimer: NodeJS.Timeout | null = null;
  if (config.stateFile) {
    persist();
    saveTimer = setInterval(persist, config.stateSaveIntervalMs);
  }

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    {
      host: config.host,
      port: config.port,
      items: store.size,
      seed: config.seed,
      eventRate: config.eventRate,
      ringBufferSize: config.ringBufferSize,
      stateFile: config.stateFile,
      restored: Boolean(persisted),
    },
    'live dashboard server ready',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    if (saveTimer) clearInterval(saveTimer);
    generator.stop();
    batcher.flush();
    batcher.stop();
    await app.close();
    persist();
    process.exit(0);
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
