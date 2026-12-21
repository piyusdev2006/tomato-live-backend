import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../domain/errors.js';
import type { LocationStore } from '../infrastructure/location-store.js';
import type { SseHub } from '../infrastructure/sse-hub.js';
import type { OrderService } from '../services/order.service.js';

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        quantity: z.number().int().positive(),
        price: z.number().nonnegative(),
      })
    )
    .optional(),
  total: z.number().nonnegative().optional(),
  pickup: latLngSchema.optional(),
  dropoff: latLngSchema.optional(),
  pickup_lat: z.number().min(-90).max(90).optional(),
  pickup_lng: z.number().min(-180).max(180).optional(),
  dropoff_lat: z.number().min(-90).max(90).optional(),
  dropoff_lng: z.number().min(-180).max(180).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export function registerOrderRoutes(
  app: FastifyInstance,
  deps: {
    orderService: OrderService;
    locationStore: LocationStore;
    sseHub: SseHub;
    authenticate: (req: any, reply: any) => Promise<void>;
    requireRole: (...roles: any[]) => (req: any, reply: any) => Promise<void>;
  }
): void {
  const { orderService, locationStore, sseHub, authenticate, requireRole } = deps;

  app.post(
    '/api/orders',
    {
      preHandler: [requireRole('customer', 'admin')],
      schema: {
        tags: ['Orders'],
        summary: 'Create an order (idempotent via Idempotency-Key header)',
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', description: 'Unique key for idempotent order creation' },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name', 'quantity', 'price'],
                properties: {
                  name: { type: 'string' },
                  quantity: { type: 'integer', minimum: 1 },
                  price: { type: 'number', minimum: 0 },
                },
              },
            },
            total: { type: 'number', minimum: 0 },
            pickup: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
            dropoff: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = createOrderSchema.safeParse(request.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid order payload', parsed.error.flatten());
      }

      const rawKey = request.headers['idempotency-key'];
      const idempotencyKey = typeof rawKey === 'string' ? rawKey : undefined;

      const { order, idempotentReplay } = orderService.createOrder(
        parsed.data,
        request.user!,
        idempotencyKey
      );

      if (idempotentReplay) {
        reply.header('X-Idempotent-Replay', 'true');
        return reply.status(200).send(order);
      }
      return reply.status(201).send(order);
    }
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get order details (includes id, status, total, ETA, assigned rider)',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      return orderService.getOrderForActor(id, request.user!);
    }
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition order status through the legal state machine',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            reason: { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const parsed = updateStatusSchema.safeParse(request.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid status payload', parsed.error.flatten());
      }
      return orderService.transitionStatus(id, parsed.data.status, request.user!, parsed.data.reason);
    }
  );

  /**
   * M5: Live order tracking via Server-Sent Events (SSE).
   * Supports both `Authorization: Bearer <jwt>` and `?token=<jwt>` (for browser EventSource).
   */
  app.get(
    '/api/orders/:id/track',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders', 'Tracking'],
        summary: 'Real-time SSE stream for order status, rider GPS location, and live ETA',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const order = orderService.getOrderForActor(id, request.user!);

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      raw.flushHeaders?.();

      const riderLoc = order.rider_id ? locationStore.get(order.rider_id) : null;
      const snapshot = {
        order_id: order.id,
        event: 'snapshot',
        timestamp: new Date().toISOString(),
        status: order.status,
        payment_status: order.payment_status,
        rider_id: order.rider_id,
        eta_seconds: order.eta_seconds,
        surge_multiplier: order.surge_multiplier,
        rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
      };
      raw.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

      const unsubscribe = sseHub.subscribe(order.id, raw);
      request.raw.on('close', () => {
        unsubscribe();
      });
    }
  );
}
