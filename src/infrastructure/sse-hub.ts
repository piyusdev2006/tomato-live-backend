import type { ServerResponse } from 'node:http';

export interface TrackingEvent {
  event: 'snapshot' | 'status' | 'location' | 'eta' | 'offer' | 'heartbeat';
  order_id: string;
  data: Record<string, unknown>;
  timestamp: string;
}

/**
 * M5: Realtime SSE pub/sub hub.
 * Tracks open Server-Sent Events response streams keyed by orderId.
 * Automatically cleans up dead/closed connections and sends periodic heartbeats
 * so reverse proxies and load balancers never drop idle tracking connections.
 */
export class SseHub {
  private readonly channels = new Map<string, Set<ServerResponse>>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(private readonly heartbeatIntervalMs = 15000) {}

  public start(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const comment = `: heartbeat ${Date.now()}\n\n`;
      for (const [orderId, clients] of this.channels) {
        for (const res of clients) {
          if (res.writableEnded || res.destroyed) {
            clients.delete(res);
            continue;
          }
          try {
            res.write(comment);
          } catch {
            clients.delete(res);
          }
        }
        if (clients.size === 0) {
          this.channels.delete(orderId);
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  public stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const clients of this.channels.values()) {
      for (const res of clients) {
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // ignore
        }
      }
    }
    this.channels.clear();
  }

  public subscribe(orderId: string, res: ServerResponse): () => void {
    let clients = this.channels.get(orderId);
    if (!clients) {
      clients = new Set<ServerResponse>();
      this.channels.set(orderId, clients);
    }
    clients.add(res);

    return () => {
      const set = this.channels.get(orderId);
      if (set) {
        set.delete(res);
        if (set.size === 0) {
          this.channels.delete(orderId);
        }
      }
    };
  }

  public publish(event: TrackingEvent): number {
    const clients = this.channels.get(event.order_id);
    if (!clients || clients.size === 0) return 0;

    const frame =
      `event: ${event.event}\n` +
      `data: ${JSON.stringify({
        order_id: event.order_id,
        event: event.event,
        timestamp: event.timestamp,
        ...event.data,
      })}\n\n`;

    let delivered = 0;
    for (const res of clients) {
      if (res.writableEnded || res.destroyed) {
        clients.delete(res);
        continue;
      }
      try {
        res.write(frame);
        delivered++;
      } catch {
        clients.delete(res);
      }
    }

    if (clients.size === 0) {
      this.channels.delete(event.order_id);
    }
    return delivered;
  }

  public subscriberCount(orderId?: string): number {
    if (orderId) return this.channels.get(orderId)?.size ?? 0;
    let total = 0;
    for (const set of this.channels.values()) {
      total += set.size;
    }
    return total;
  }
}
