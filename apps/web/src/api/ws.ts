import { getToken } from './client';

export interface WsEnvelope<T = unknown> {
  type: string;
  data: T;
  ts?: string;
}

export type WsStatus = 'connecting' | 'open' | 'closed';

export interface WsClientOptions {
  /** Reconnect backoff base (ms). */
  reconnectBaseMs?: number;
  onStatus?: (status: WsStatus) => void;
}

/**
 * Reconnecting WebSocket client for the daemon's `/ws/*` endpoints.
 * Auth is passed as `?token=` (daemon verifies in the upgrade request).
 */
export class WsClient {
  private socket: WebSocket | undefined;
  private reconnectTimer: number | undefined;
  private attempts = 0;
  private manuallyClosed = false;
  private readonly listeners = new Map<string, Set<(data: any) => void>>();
  private readonly statusListeners = new Set<(status: WsStatus) => void>();

  constructor(
    private readonly path: string,
    private readonly options: WsClientOptions = {},
  ) {}

  connect(): void {
    this.manuallyClosed = false;
    this.open();
  }

  private open(): void {
    this.emitStatus('connecting');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getToken();
    const url = `${protocol}//${window.location.host}${this.path}${this.path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token ?? '')}`;
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.attempts = 0;
      this.emitStatus('open');
    };
    socket.onmessage = (event) => {
      let envelope: WsEnvelope;
      try {
        envelope = JSON.parse(String(event.data)) as WsEnvelope;
      } catch {
        return;
      }
      for (const listener of this.listeners.get(envelope.type) ?? []) {
        try {
          listener(envelope.data);
        } catch {
          // listener errors must not break the stream
        }
      }
      for (const listener of this.listeners.get('*') ?? []) {
        try {
          listener(envelope);
        } catch {
          // ignore
        }
      }
    };
    socket.onclose = () => {
      this.emitStatus('closed');
      if (!this.manuallyClosed) this.scheduleReconnect();
    };
    socket.onerror = () => {
      // onclose follows and handles reconnect
    };
  }

  private scheduleReconnect(): void {
    if (this.manuallyClosed) return;
    const base = this.options.reconnectBaseMs ?? 1000;
    const delay = Math.min(base * 2 ** Math.min(this.attempts, 5), 15_000);
    this.attempts += 1;
    this.reconnectTimer = window.setTimeout(() => this.open(), delay);
  }

  on<T = unknown>(type: string, listener: (data: T) => void): () => void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener as (data: unknown) => void);
    this.listeners.set(type, set);
    return () => {
      set.delete(listener as (data: unknown) => void);
    };
  }

  onStatus(listener: (status: WsStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private emitStatus(status: WsStatus): void {
    for (const listener of this.statusListeners) listener(status);
    this.options.onStatus?.(status);
  }

  send(type: string, data: unknown = {}): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type, data }));
    }
  }

  close(): void {
    this.manuallyClosed = true;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = undefined;
    this.listeners.clear();
    this.statusListeners.clear();
  }
}

/** Base URL of the daemon (empty string in same-origin deployments). */
export function apiBase(): string {
  return import.meta.env.VITE_API_BASE ?? '';
}
