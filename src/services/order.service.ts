import { randomUUID } from 'node:crypto';
import { estimateEtaSeconds } from '../domain/geo.js';
import { Errors } from '../domain/errors.js';
import { assertValidTransition } from '../domain/state-machine.js';
import type {
  AuthUser,
  OrderEventRecord,
  OrderItem,
  OrderRecord,
  OrderStatus,
} from '../domain/types.js';
import type { Database } from '../infrastructure/db.js';
import type { LocationStore } from '../infrastructure/location-store.js';
import type { DispatchQueue } from '../infrastructure/queue.js';
import type { SseHub } from '../infrastructure/sse-hub.js';

export interface CreateOrderInput {
  restaurant_id: string;
  items?: OrderItem[];
  total?: number;
  pickup?: { lat: number; lng: number };
  dropoff?: { lat: number; lng: number };
  pickup_lat?: number;
  pickup_lng?: number;
  dropoff_lat?: number;
  dropoff_lng?: number;
}

interface RawOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: OrderRecord['payment_status'];
  items_json: string;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  idempotency_key: string | null;
  surge_multiplier: number;
  batched_with_order_id: string | null;
  version: number;
  eta_seconds: number | null;
  cancel_reason: string | null;
  created_at: number;
  updated_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
}

export function mapOrderRow(row: RawOrderRow): OrderRecord {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    items: JSON.parse(row.items_json) as OrderItem[],
    total: row.total,
    pickup_lat: row.pickup_lat,
    pickup_lng: row.pickup_lng,
    dropoff_lat: row.dropoff_lat,
    dropoff_lng: row.dropoff_lng,
    idempotency_key: row.idempotency_key,
    surge_multiplier: row.surge_multiplier,
    batched_with_order_id: row.batched_with_order_id,
    version: row.version,
    eta_seconds: row.eta_seconds,
    cancel_reason: row.cancel_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
  };
}

export class OrderService {
  constructor(
    private readonly db: Database,
    private readonly locationStore: LocationStore,
    private readonly dispatchQueue: DispatchQueue,
    private readonly sseHub: SseHub
  ) {}

  public createOrder(
    input: CreateOrderInput,
    actor: AuthUser,
    idempotencyKey?: string
  ): { order: OrderRecord; idempotentReplay: boolean } {
    const normalizedKey = idempotencyKey?.trim() || null;

    if (normalizedKey) {
      const existing = this.db.raw
        .prepare('SELECT * FROM orders WHERE idempotency_key = ?')
        .get(normalizedKey) as unknown as RawOrderRow | undefined;
      if (existing) {
        return { order: mapOrderRow(existing), idempotentReplay: true };
      }
    }

    const items: OrderItem[] =
      input.items && input.items.length > 0
        ? input.items
        : [{ name: 'Combo Meal', quantity: 1, price: input.total ?? 250 }];

    const computedTotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const total = Number((input.total !== undefined ? input.total : computedTotal).toFixed(2));
    if (total < 0) {
      throw Errors.validation('Order total must be non-negative');
    }

    // Look up restaurant default coordinates if caller omitted explicit pickup coordinates
    const restRow = this.db.raw
      .prepare('SELECT lat, lng FROM users WHERE id = ?')
      .get(input.restaurant_id) as unknown as { lat: number | null; lng: number | null } | undefined;

    const pickupLat = input.pickup?.lat ?? input.pickup_lat ?? restRow?.lat ?? 12.9716;
    const pickupLng = input.pickup?.lng ?? input.pickup_lng ?? restRow?.lng ?? 77.5946;
    const dropoffLat = input.dropoff?.lat ?? input.dropoff_lat ?? pickupLat + 0.015;
    const dropoffLng = input.dropoff?.lng ?? input.dropoff_lng ?? pickupLng + 0.015;

    const now = Date.now();
    const orderId = `ord_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const etaSeconds = estimateEtaSeconds({
      status: 'PLACED',
      pickup: { lat: pickupLat, lng: pickupLng },
      dropoff: { lat: dropoffLat, lng: dropoffLng },
      riderLocation: null,
    });

    try {
      const created = this.db.withTransaction(() => {
        if (normalizedKey) {
          const existing = this.db.raw
            .prepare('SELECT * FROM orders WHERE idempotency_key = ?')
            .get(normalizedKey) as unknown as RawOrderRow | undefined;
          if (existing) {
            return { order: mapOrderRow(existing), idempotentReplay: true };
          }
        }

        this.db.raw
          .prepare(
            `INSERT INTO orders (
              id, customer_id, restaurant_id, rider_id, status, payment_status,
              items_json, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
              idempotency_key, surge_multiplier, version, eta_seconds,
              created_at, updated_at
            ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, 1.0, 1, ?, ?, ?)`
          )
          .run(
            orderId,
            actor.id,
            input.restaurant_id,
            JSON.stringify(items),
            total,
            pickupLat,
            pickupLng,
            dropoffLat,
            dropoffLng,
            normalizedKey,
            etaSeconds,
            now,
            now
          );

        this.recordEvent(orderId, 'ORDER_CREATED', actor.id, actor.role, {
          total,
          restaurant_id: input.restaurant_id,
          idempotency_key: normalizedKey,
          eta_seconds: etaSeconds,
        }, now);

        const row = this.db.raw
          .prepare('SELECT * FROM orders WHERE id = ?')
          .get(orderId) as unknown as RawOrderRow;
        return { order: mapOrderRow(row), idempotentReplay: false };
      });

      return created;
    } catch (err) {
      // Handle rare concurrent race on identical idempotency_key hitting UNIQUE index
      const msg = err instanceof Error ? err.message : '';
      if (normalizedKey && msg.includes('UNIQUE constraint failed')) {
        const existing = this.db.raw
          .prepare('SELECT * FROM orders WHERE idempotency_key = ?')
          .get(normalizedKey) as unknown as RawOrderRow | undefined;
        if (existing) {
          return { order: mapOrderRow(existing), idempotentReplay: true };
        }
      }
      throw err;
    }
  }

  public getOrderById(orderId: string): OrderRecord | null {
    const row = this.db.raw
      .prepare('SELECT * FROM orders WHERE id = ?')
      .get(orderId) as unknown as RawOrderRow | undefined;
    return row ? mapOrderRow(row) : null;
  }

  public getOrderForActor(orderId: string, actor: AuthUser): OrderRecord {
    const order = this.getOrderById(orderId);
    if (!order) {
      throw Errors.notFound('Order', orderId);
    }

    const canAccess =
      actor.role === 'admin' ||
      (actor.role === 'customer' && order.customer_id === actor.id) ||
      (actor.role === 'restaurant' && order.restaurant_id === actor.id) ||
      (actor.role === 'rider' && order.rider_id === actor.id);

    if (!canAccess) {
      throw Errors.forbidden('You do not have access to this order');
    }
    return order;
  }

  public transitionStatus(
    orderId: string,
    targetStatus: OrderStatus,
    actor: AuthUser,
    reason?: string
  ): OrderRecord {
    const now = Date.now();

    const updated = this.db.withTransaction(() => {
      const row = this.db.raw
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as unknown as RawOrderRow | undefined;
      if (!row) {
        throw Errors.notFound('Order', orderId);
      }

      const order = mapOrderRow(row);

      // Resource ownership check for restaurant & customer
      if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) {
        throw Errors.forbidden('Restaurant does not own this order');
      }
      if (actor.role === 'customer' && order.customer_id !== actor.id) {
        throw Errors.forbidden('Customer does not own this order');
      }

      assertValidTransition({
        from: order.status,
        to: targetStatus,
        actorRole: actor.role,
        paymentStatus: order.payment_status,
        assignedRiderId: order.rider_id,
        actorId: actor.id,
      });

      const riderLoc = order.rider_id ? this.locationStore.get(order.rider_id) : null;
      const etaSeconds = estimateEtaSeconds({
        status: targetStatus,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        surgeMultiplier: order.surge_multiplier,
      });

      const acceptedAt = targetStatus === 'ACCEPTED' ? now : order.accepted_at;
      const readyAt = targetStatus === 'READY' ? now : order.ready_at;
      const pickedUpAt = targetStatus === 'PICKED_UP' ? now : order.picked_up_at;
      const deliveredAt = targetStatus === 'DELIVERED' ? now : order.delivered_at;
      const cancelledAt = targetStatus === 'CANCELLED' ? now : order.cancelled_at;
      const cancelReason = targetStatus === 'CANCELLED' ? (reason ?? 'Cancelled by ' + actor.role) : order.cancel_reason;

      const res = this.db.raw
        .prepare(
          `UPDATE orders
           SET status = ?,
               eta_seconds = ?,
               version = version + 1,
               updated_at = ?,
               accepted_at = ?,
               ready_at = ?,
               picked_up_at = ?,
               delivered_at = ?,
               cancelled_at = ?,
               cancel_reason = ?
           WHERE id = ? AND version = ?`
        )
        .run(
          targetStatus,
          etaSeconds,
          now,
          acceptedAt,
          readyAt,
          pickedUpAt,
          deliveredAt,
          cancelledAt,
          cancelReason,
          orderId,
          order.version
        );

      if (res.changes !== 1) {
        throw Errors.conflict('CONCURRENT_MODIFICATION', 'Order was modified concurrently. Please retry.');
      }

      // Free rider capacity atomically when order reaches terminal state
      if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.rider_id) {
        this.db.raw
          .prepare(
            `UPDATE riders
             SET active_order_count = MAX(0, active_order_count - 1),
                 updated_at = ?
             WHERE id = ?`
          )
          .run(now, order.rider_id);
      }

      // Cancel any pending offers if order is cancelled
      if (targetStatus === 'CANCELLED') {
        this.db.raw
          .prepare(
            `UPDATE offers
             SET status = 'CANCELLED', responded_at = ?
             WHERE order_id = ? AND status = 'PENDING'`
          )
          .run(now, orderId);
      }

      this.recordEvent(orderId, `STATUS_${targetStatus}`, actor.id, actor.role, {
        from: order.status,
        to: targetStatus,
        eta_seconds: etaSeconds,
        ...(reason ? { reason } : {}),
      }, now);

      const refreshed = this.db.raw
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as unknown as RawOrderRow;
      return mapOrderRow(refreshed);
    });

    // Notify live SSE subscribers
    this.sseHub.publish({
      event: 'status',
      order_id: updated.id,
      timestamp: new Date(now).toISOString(),
      data: {
        status: updated.status,
        rider_id: updated.rider_id,
        eta_seconds: updated.eta_seconds,
        surge_multiplier: updated.surge_multiplier,
      },
    });

    // M4: Never dispatch inside the HTTP request! Enqueue async job for the DispatchWorker.
    if (updated.status === 'READY' && !updated.rider_id) {
      this.dispatchQueue.enqueue({
        orderId: updated.id,
        attempt: 1,
        enqueuedAt: now,
        reason: 'ORDER_READY',
      });
    }

    return updated;
  }

  public getOrderEvents(orderId: string): OrderEventRecord[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM order_events WHERE order_id = ? ORDER BY id ASC')
      .all(orderId) as unknown as Array<{
      id: number;
      order_id: string;
      event_type: string;
      actor_id: string | null;
      actor_role: string | null;
      payload_json: string;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      order_id: r.order_id,
      event_type: r.event_type,
      actor_id: r.actor_id,
      actor_role: r.actor_role,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
      created_at: r.created_at,
    }));
  }

  public recordEvent(
    orderId: string,
    eventType: string,
    actorId: string | null,
    actorRole: string | null,
    payload: Record<string, unknown>,
    createdAt = Date.now()
  ): void {
    this.db.raw
      .prepare(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(orderId, eventType, actorId, actorRole, JSON.stringify(payload), createdAt);
  }
}
