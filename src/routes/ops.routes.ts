import type { FastifyInstance } from 'fastify';
import type { Database } from '../infrastructure/db.js';
import type { LocationStore } from '../infrastructure/location-store.js';
import type { DispatchQueue } from '../infrastructure/queue.js';
import type { SseHub } from '../infrastructure/sse-hub.js';
import type { DispatchWorker } from '../services/dispatch.worker.js';
import type { SupportService } from '../services/support.service.js';

export function registerOpsRoutes(
  app: FastifyInstance,
  deps: {
    db: Database;
    locationStore: LocationStore;
    dispatchQueue: DispatchQueue;
    dispatchWorker: DispatchWorker;
    sseHub: SseHub;
    supportService: SupportService;
  }
): void {
  const { db, locationStore, dispatchQueue, dispatchWorker, sseHub, supportService } = deps;

  app.get(
    '/api/health',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Service liveness and readiness check',
      },
    },
    async () => {
      return {
        status: 'ok',
        service: 'tomato-live-backend',
        uptime_seconds: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
        online_riders: locationStore.onlineCount(),
        queue_depth: dispatchQueue.size(),
        sse_subscribers: sseHub.subscriberCount(),
      };
    }
  );

  app.get(
    '/api/ops/metrics',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Real-time dispatch, order, and capacity invariant metrics',
      },
    },
    async () => {
      const orderCounts = db.raw
        .prepare(`SELECT status, COUNT(*) as count FROM orders GROUP BY status`)
        .all() as unknown as Array<{ status: string; count: number }>;

      const doubleAssigned = db.raw
        .prepare(
          `SELECT COUNT(*) as cnt FROM (
             SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
           )`
        )
        .get() as unknown as { cnt: number };

      const overCapacityRiders = db.raw
        .prepare(`SELECT COUNT(*) as cnt FROM riders WHERE active_order_count > capacity`)
        .get() as unknown as { cnt: number };

      return {
        orders_by_status: Object.fromEntries(orderCounts.map((r) => [r.status, r.count])),
        online_riders: locationStore.onlineCount(),
        dispatch_queue_depth: dispatchQueue.size(),
        sse_subscribers: sseHub.subscriberCount(),
        worker: dispatchWorker.metrics,
        invariants: {
          double_assigned_orders: doubleAssigned.cnt,
          over_capacity_riders: overCapacityRiders.cnt,
        },
      };
    }
  );

  app.get(
    '/api/ops/delays',
    {
      schema: {
        tags: ['Ops', 'AI Support'],
        summary: 'Aggregated delay reason classifications recorded by AI support',
      },
    },
    async () => {
      return { delays: supportService.getDelaySummary() };
    }
  );
}
