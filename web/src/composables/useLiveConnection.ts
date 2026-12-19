import { ref, type Ref } from 'vue';
import type {
  BatchMessage,
  HelloMessage,
  LiveEvent,
  PingMessage,
  ReplayMessage,
  ResyncRequiredMessage,
  ServerMessage,
} from '@live-dashboard/shared';

export type ConnectionStatus = 'connected' | 'reconnecting' | 'offline';

export interface LiveConnectionOptions {
  url: string | (() => string);
  getLastEventId: () => number;
  getEpoch: () => string | null;
  onEvents: (events: LiveEvent[]) => void;
  onHello: (hello: HelloMessage) => void;
  onResyncRequired: () => void;
  WebSocketImpl?: new (url: string) => WebSocket;
  random?: () => number;
  minDelayMs?: number;
  maxDelayMs?: number;
  watchdogMs?: number;
  watchdogCheckMs?: number;
  onStatusChange?: (status: ConnectionStatus) => void;
}

export interface LiveConnection {
  status: Ref<ConnectionStatus>;
  connect: () => void;
  disconnect: () => void;
  reconnectNow: () => void;
  dispose: () => void;
}

function isOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

export function useLiveConnection(options: LiveConnectionOptions): LiveConnection {
  const status = ref<ConnectionStatus>('reconnecting');
  const minDelayMs = options.minDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 15_000;
  const random = options.random ?? Math.random;
  const watchdogMs = options.watchdogMs ?? 35_000;
  const watchdogCheckMs = options.watchdogCheckMs ?? 5_000;
  const WebSocketImpl = options.WebSocketImpl ?? (WebSocket as unknown as new (url: string) => WebSocket);

  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let attempt = 0;
  let lastMessageAt = 0;
  let disposed = false;
  let intentionalClose = false;

  const setStatus = (next: ConnectionStatus): void => {
    if (status.value === next) return;
    status.value = next;
    options.onStatusChange?.(next);
  };

  const buildUrl = (): string => {
    const raw = typeof options.url === 'function' ? options.url() : options.url;
    const base =
      typeof window !== 'undefined' && window.location ? window.location.href : 'http://localhost/';
    const url = new URL(raw, base);
    url.searchParams.set('lastEventId', String(options.getLastEventId()));
    const epoch = options.getEpoch();
    if (epoch) url.searchParams.set('epoch', epoch);
    return url.toString();
  };

  const clearReconnectTimer = (): void => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const detachSocket = (target: WebSocket): void => {
    target.onopen = null;
    target.onmessage = null;
    target.onerror = null;
    target.onclose = null;
  };

  const scheduleReconnect = (): void => {
    if (disposed) return;
    if (!isOnline()) {
      setStatus('offline');
      return;
    }
    setStatus('reconnecting');
    const base = Math.min(maxDelayMs, minDelayMs * 2 ** attempt);
    const jitter = 0.5 + random() * 0.5;
    const delay = Math.min(maxDelayMs, Math.round(base * jitter));
    attempt += 1;
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = (): void => {
    if (disposed) return;
    if (!isOnline()) {
      setStatus('offline');
      return;
    }
    if (socket && (socket.readyState === 0 || socket.readyState === 1)) return;

    clearReconnectTimer();
    intentionalClose = false;
    setStatus('reconnecting');

    let nextSocket: WebSocket;
    try {
      nextSocket = new WebSocketImpl(buildUrl());
    } catch {
      scheduleReconnect();
      return;
    }
    socket = nextSocket;

    nextSocket.onopen = () => {
      if (socket !== nextSocket || disposed) return;
      attempt = 0;
      lastMessageAt = Date.now();
      setStatus('connected');
    };

    nextSocket.onmessage = (event: MessageEvent) => {
      if (socket !== nextSocket || disposed) return;
      lastMessageAt = Date.now();
      if (typeof event.data !== 'string') return;
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        return;
      }
      switch (message.type) {
        case 'hello': {
          const hello = message as HelloMessage;
          options.onHello(hello);
          if (!hello.resyncRequired) setStatus('connected');
          break;
        }
        case 'batch': {
          options.onEvents((message as BatchMessage).events);
          break;
        }
        case 'replay': {
          options.onEvents((message as ReplayMessage).events);
          break;
        }
        case 'resync-required': {
          void (message as ResyncRequiredMessage);
          options.onResyncRequired();
          break;
        }
        case 'ping': {
          const ping = message as PingMessage;
          if (nextSocket.readyState === 1) {
            try {
              nextSocket.send(JSON.stringify({ type: 'pong', t: ping.t }));
            } catch {
              // The close handler will schedule a reconnect.
            }
          }
          break;
        }
        case 'pong':
          break;
        default:
          break;
      }
    };

    nextSocket.onerror = () => {
      // Browsers fire close after error; reconnect is scheduled there.
    };

    nextSocket.onclose = () => {
      if (socket !== nextSocket) return;
      socket = null;
      if (disposed || intentionalClose) return;
      scheduleReconnect();
    };
  };

  const disconnect = (): void => {
    intentionalClose = true;
    clearReconnectTimer();
    if (socket) {
      const active = socket;
      socket = null;
      detachSocket(active);
      try {
        active.close();
      } catch {
        // ignore
      }
    }
    if (!disposed) setStatus(isOnline() ? 'reconnecting' : 'offline');
  };

  const reconnectNow = (): void => {
    if (disposed) return;
    attempt = 0;
    clearReconnectTimer();
    if (socket) {
      const active = socket;
      socket = null;
      detachSocket(active);
      try {
        active.close();
      } catch {
        // ignore
      }
    }
    connect();
  };

  const maxSilence = watchdogMs;
  watchdogTimer = setInterval(() => {
    if (disposed || !socket) return;
    if (socket.readyState === 1 && Date.now() - lastMessageAt > maxSilence) {
      const stale = socket;
      socket = null;
      detachSocket(stale);
      try {
        stale.close();
      } catch {
        // ignore
      }
      scheduleReconnect();
    }
  }, watchdogCheckMs);

  const handleOffline = (): void => {
    if (disposed) return;
    clearReconnectTimer();
    setStatus('offline');
  };

  const handleOnline = (): void => {
    if (disposed) return;
    attempt = 0;
    reconnectNow();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    intentionalClose = true;
    clearReconnectTimer();
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (socket) {
      const active = socket;
      socket = null;
      detachSocket(active);
      try {
        active.close();
      } catch {
        // ignore
      }
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    }
  };

  return { status, connect, disconnect, reconnectNow, dispose };
}
