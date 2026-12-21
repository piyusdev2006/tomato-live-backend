import { estimateEtaSeconds } from '../domain/geo.js';
import { Errors } from '../domain/errors.js';
import type { AuthUser, OrderStatus } from '../domain/types.js';
import type { Database } from '../infrastructure/db.js';
import type { LocationStore } from '../infrastructure/location-store.js';
import type { SseHub } from '../infrastructure/sse-hub.js';
import type { OrderService } from './order.service.js';

export interface LocationPingInput {
  lat: number;
  lng: number;
  heading?: number;
  speed_kmh?: number;
}

export class RiderService {
  constructor(
    private readonly db: Database,
    private readonly locationStore: LocationStore,
    private readonly orderService: OrderService,
    private readonly sseHub: SseHub
  ) {}

  public recordLocationPing(
    riderId: string,
    input: LocationPingInput,
    actor: AuthUser
  ): { rider_id: string; lat: number; lng: number; is_online: boolean; recorded_at: string; updated_orders: number } {
    if (actor.role !== 'admin' && (actor.role !== 'rider' || actor.id !== riderId)) {
      throw Errors.forbidden('Riders may only report their own location');
    }

    const now = Date.now();

    // Ensure rider row exists (if created via auth/eval)
    const riderRow = this.db.raw
      .prepare('SELECT id FROM riders WHERE id = ?')
      .get(riderId) as unknown as { id: string } | undefined;
    if (!riderRow) {
      throw Errors.notFound('Rider', riderId);
    }

    // M3: O(1) write to spatial grid location store
    this.locationStore.upsert(riderId, input.lat, input.lng, now, {
      heading: input.heading,
      speedKmh: input.speed_kmh,
    });

    // Persist latest snapshot in DB for durability/ops queries
    this.db.raw
      .prepare(
        `UPDATE riders
         SET is_online = 1, lat = ?, lng = ?, last_ping_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(input.lat, input.lng, now, now, riderId);

    // M5: Update ETA & push live SSE location updates to all active orders assigned to this rider
    const activeOrders = this.db.raw
      .prepare(
        `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
         FROM orders
         WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`
      )
      .all(riderId) as unknown as Array<{
      id: string;
      status: OrderStatus;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
      surge_multiplier: number;
    }>;

    const updateEtaStmt = this.db.raw.prepare('UPDATE orders SET eta_seconds = ?, updated_at = ? WHERE id = ?');

    for (const order of activeOrders) {
      const etaSeconds = estimateEtaSeconds({
        status: order.status,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: { lat: input.lat, lng: input.lng },
        surgeMultiplier: order.surge_multiplier,
      });

      updateEtaStmt.run(etaSeconds, now, order.id);

      this.sseHub.publish({
        event: 'location',
        order_id: order.id,
        timestamp: new Date(now).toISOString(),
        data: {
          rider_id: riderId,
          lat: input.lat,
          lng: input.lng,
          heading: input.heading ?? null,
          speed_kmh: input.speed_kmh ?? null,
          status: order.status,
          eta_seconds: etaSeconds,
        },
      });
    }

    return {
      rider_id: riderId,
      lat: input.lat,
      lng: input.lng,
      is_online: true,
      recorded_at: new Date(now).toISOString(),
      updated_orders: activeOrders.length,
    };
  }

  /**
   * Required test hook contract:
   * GET /api/riders/:id/offers returns {"offers": [{"offer_id", "order_id"}]}
   */
  public getOffers(riderId: string, actor: AuthUser): Array<{
    offer_id: string;
    order_id: string;
    distance_km: number;
    expires_at: number;
  }> {
    if (actor.role !== 'admin' && (actor.role !== 'rider' || actor.id !== riderId)) {
      throw Errors.forbidden('Riders may only view their own offers');
    }

    const now = Date.now();
    // Lazily expire any stale pending offers for this rider
    this.db.raw
      .prepare(
        `UPDATE offers SET status = 'EXPIRED', responded_at = ?
         WHERE rider_id = ? AND status = 'PENDING' AND expires_at <= ?`
      )
      .run(now, riderId, now);

    const rows = this.db.raw
      .prepare(
        `SELECT id, order_id, distance_km, expires_at
         FROM offers
         WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?
         ORDER BY created_at ASC`
      )
      .all(riderId, now) as unknown as Array<{
      id: string;
      order_id: string;
      distance_km: number;
      expires_at: number;
    }>;

    return rows.map((r) => ({
      offer_id: r.id,
      order_id: r.order_id,
      distance_km: r.distance_km,
      expires_at: r.expires_at,
    }));
  }

  /**
   * M4: Atomic offer acceptance inside BEGIN IMMEDIATE transaction.
   * Prevents BOTH:
   *   - Double assignment (two riders accepting the same order)
   *   - Capacity overflow (rider exceeding max concurrent orders)
   *   - Late acceptance (accepting after the 30-second timeout window)
   */
  public acceptOffer(
    riderId: string,
    offerId: string,
    actor: AuthUser
  ): {
    accepted: boolean;
    offer_id: string;
    order_id: string;
    rider_id: string;
    eta_seconds: number;
  } {
    if (actor.role !== 'admin' && (actor.role !== 'rider' || actor.id !== riderId)) {
      throw Errors.forbidden('Riders may only accept offers assigned to them');
    }

    const now = Date.now();

    const result = this.db.withTransaction(() => {
      const offer = this.db.raw
        .prepare(
          `SELECT id, order_id, rider_id, status, expires_at
           FROM offers WHERE id = ?`
        )
        .get(offerId) as unknown as
        | { id: string; order_id: string; rider_id: string; status: string; expires_at: number }
        | undefined;

      if (!offer) {
        throw Errors.notFound('Offer', offerId);
      }

      if (offer.rider_id !== riderId) {
        throw Errors.forbidden('Offer does not belong to this rider');
      }

      if (offer.status === 'ACCEPTED') {
        throw Errors.conflict('OFFER_ALREADY_ACCEPTED', 'This offer has already been accepted');
      }

      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expires_at <= now)) {
        if (offer.status === 'PENDING') {
          this.db.raw
            .prepare(`UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?`)
            .run(now, offerId);
        }
        throw Errors.gone('OFFER_EXPIRED', 'Offer acceptance window has expired (30s timeout)');
      }

      if (offer.status !== 'PENDING') {
        throw Errors.conflict('OFFER_NOT_AVAILABLE', `Offer is no longer pending (status: ${offer.status})`);
      }

      const order = this.db.raw
        .prepare(
          `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
           FROM orders WHERE id = ?`
        )
        .get(offer.order_id) as unknown as
        | {
            id: string;
            status: OrderStatus;
            rider_id: string | null;
            pickup_lat: number;
            pickup_lng: number;
            dropoff_lat: number;
            dropoff_lng: number;
            surge_multiplier: number;
          }
        | undefined;

      if (!order) {
        throw Errors.notFound('Order', offer.order_id);
      }

      if (order.rider_id !== null) {
        throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
      }

      if (order.status !== 'READY') {
        throw Errors.conflict('ORDER_NOT_READY', `Order is not ready for dispatch (status: ${order.status})`);
      }

      const rider = this.db.raw
        .prepare(`SELECT id, capacity, active_order_count FROM riders WHERE id = ?`)
        .get(riderId) as unknown as { id: string; capacity: number; active_order_count: number } | undefined;

      if (!rider) {
        throw Errors.notFound('Rider', riderId);
      }

      if (rider.active_order_count >= rider.capacity) {
        throw Errors.conflict(
          'RIDER_AT_CAPACITY',
          `Rider is already at maximum capacity (${rider.active_order_count}/${rider.capacity})`
        );
      }

      const riderLoc = this.locationStore.get(riderId);
      const etaSeconds = estimateEtaSeconds({
        status: 'READY',
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        surgeMultiplier: order.surge_multiplier,
      });

      // 1. Transition offer PENDING -> ACCEPTED atomically
      const offerRes = this.db.raw
        .prepare(
          `UPDATE offers SET status = 'ACCEPTED', responded_at = ?
           WHERE id = ? AND status = 'PENDING' AND expires_at > ?`
        )
        .run(now, offerId, now);
      if (offerRes.changes !== 1) {
        throw Errors.conflict('OFFER_RACE_LOST', 'Offer could not be accepted due to concurrent update or timeout');
      }

      // 2. Claim order atomically (guarded by rider_id IS NULL + partial unique index on offers)
      const orderRes = this.db.raw
        .prepare(
          `UPDATE orders
           SET rider_id = ?, eta_seconds = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND rider_id IS NULL AND status = 'READY'`
        )
        .run(riderId, etaSeconds, now, order.id);
      if (orderRes.changes !== 1) {
        throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order was claimed by another rider');
      }

      // 3. Increment rider load atomically (guarded by active_order_count < capacity + CHECK constraint)
      const riderRes = this.db.raw
        .prepare(
          `UPDATE riders
           SET active_order_count = active_order_count + 1, updated_at = ?
           WHERE id = ? AND active_order_count < capacity`
        )
        .run(now, riderId);
      if (riderRes.changes !== 1) {
        throw Errors.conflict('RIDER_AT_CAPACITY', 'Rider reached maximum capacity');
      }

      // 4. Cancel any other pending offers for this order (defense in depth)
      this.db.raw
        .prepare(
          `UPDATE offers SET status = 'CANCELLED', responded_at = ?
           WHERE order_id = ? AND status = 'PENDING' AND id != ?`
        )
        .run(now, order.id, offerId);

      this.orderService.recordEvent(
        order.id,
        'OFFER_ACCEPTED',
        riderId,
        'rider',
        { offer_id: offerId, rider_id: riderId, eta_seconds: etaSeconds },
        now
      );

      return {
        accepted: true,
        offer_id: offerId,
        order_id: order.id,
        rider_id: riderId,
        eta_seconds: etaSeconds,
      };
    });

    this.sseHub.publish({
      event: 'status',
      order_id: result.order_id,
      timestamp: new Date(now).toISOString(),
      data: {
        status: 'READY',
        rider_id: riderId,
        offer_id: offerId,
        eta_seconds: result.eta_seconds,
      },
    });

    return result;
  }
}
