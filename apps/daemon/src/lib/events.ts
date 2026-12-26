import type { DeployEvent, LogEntry, WsChannel } from '@pulldeck/shared';

export type EventHandler<T> = (payload: T) => void;

/**
 * Tiny in-process pub/sub used to fan out events to WebSocket subscribers.
 * Kept synchronous and dependency-free; slow subscribers are isolated by try/catch.
 */
export class EventBus {
  private readonly deploySubscribers = new Map<string, Set<EventHandler<DeployEvent>>>();
  private readonly logSubscribers = new Set<EventHandler<LogEntry>>();
  private readonly eventSubscribers = new Set<EventHandler<WsEvent>>();

  subscribeDeploy(deploymentId: string, handler: EventHandler<DeployEvent>): () => void {
    const set = this.deploySubscribers.get(deploymentId) ?? new Set();
    set.add(handler);
    this.deploySubscribers.set(deploymentId, set);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.deploySubscribers.delete(deploymentId);
    };
  }

  emitDeploy(event: DeployEvent): void {
    for (const handler of this.deploySubscribers.get(event.deploymentId) ?? []) {
      try {
        handler(event);
      } catch {
        // isolate subscriber failures
      }
    }
  }

  subscribeLogs(handler: EventHandler<LogEntry>): () => void {
    this.logSubscribers.add(handler);
    return () => this.logSubscribers.delete(handler);
  }

  emitLog(entry: LogEntry): void {
    for (const handler of this.logSubscribers) {
      try {
        handler(entry);
      } catch {
        // ignore
      }
    }
  }

  subscribeEvents(handler: EventHandler<WsEvent>): () => void {
    this.eventSubscribers.add(handler);
    return () => this.eventSubscribers.delete(handler);
  }

  emitEvent(event: WsEvent): void {
    for (const handler of this.eventSubscribers) {
      try {
        handler(event);
      } catch {
        // ignore
      }
    }
  }
}

export interface WsEvent {
  channel: WsChannel;
  type: string;
  data: unknown;
}
