import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config/env.js';
import { computeSurgeMultiplier, estimateEtaSeconds, haversineKm } from '../domain/geo.js';
import type { Database } from '../infrastructure/db.js';
import type { LocationStore } from '../infrastructure/location-store.js';
import type { DispatchJob, DispatchQueue } from '../infrastructure/queue.js';
import type { SseHub } from '../infrastructure/sse-hub.js';
import type { OrderService } from './order.service.js';

interface CandidateRiderRow {
  id: string;
  capacity: number;
  active_order_count: number;
  is_online: number;
}

interface UnassignedReadyOrderRow {
  id: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
}

/**
 * M4 + Bonus: Async Dispatch Worker
 *
 * Driven purely by DispatchQueue + background reconciliation timer.
 * Guarantees:
 *   1. Never runs inside the HTTP request lifecycle.
 *   2. Nearest available online rider within expanding search radius.
 *   3. Offer timeout (default 30s): expired offers automatically roll over to the next rider.
 *   4. Parallel-safety: atomic BEGIN IMMEDIATE + DB partial unique indexes prevent
 *      double assignment and enforce rider capacity.
 *   5. Bonus: Surge-aware assignment multiplier + route-friendly batching up to capacity=2.
 */
export class DispatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private unsubscribeQueue: (() => void) | null = null;
  private running = false;
  private draining = false;

  public metrics = {
    jobs_processed: 0,
    offers_created: 0,
    offers_expired: 0,
    riders_reaped_offline: 0,
    current_surge_multiplier: 1.0,
    last_tick_at: 0,
  };

  constructor(
    private readonly db: Database,
    private readonly locationStore: LocationStore,
    private readonly queue: DispatchQueue,
    private readonly orderService: OrderService,
    private readonly sseHub: SseHub,
    private readonly config: AppConfig
  ) {}

  public start(): void {
    if (this.running) return;
    this.running = true;

    this.unsubscribeQueue = this.queue.onJob(() => {
      setImmediate(() => this.drainQueue());
    });

    this.timer = setInterval(() => {
      this.tick();
    }, this.config.DISPATCH_POLL_INTERVAL_MS);
    this.timer.unref();
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.unsubscribeQueue) {
      this.unsubscribeQueue();
      this.unsubscribeQueue = null;
    }
  }

  /**
   * One reconciliation tick (also directly callable in deterministic tests).
   */
  public tick(now = Date.now()): void {
    this.metrics.last_tick_at = now;
    this.reapOfflineRiders(now);
    this.expireStaleOffers(now);
    this.requeueStuckReadyOrders(now);
    this.drainQueue(now);
  }

  public reapOfflineRiders(now = Date.now()): string[] {
    const evicted = this.locationStore.reapOffline(now);
    if (evicted.length > 0) {
      const stmt = this.db.raw.prepare('UPDATE riders SET is_online = 0, updated_at = ? WHERE id = ?');
      this.db.withTransaction(() => {
        for (const riderId of evicted) {
          stmt.run(now, riderId);
        }
      });
      this.metrics.riders_reaped_offline += evicted.length;
    }
    return evicted;
  }

  public expireStaleOffers(now = Date.now()): number {
    const expiredOffers = this.db.withTransaction(() => {
      const rows = this.db.raw
        .prepare(
          `SELECT id, order_id, rider_id FROM offers
           WHERE status = 'PENDING' AND expires_at <= ?`
        )
        .all(now) as unknown as Array<{ id: string; order_id: string; rider_id: string }>;

      if (rows.length === 0) return [];

      const updateOffer = this.db.raw.prepare(
        `UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`
      );

      const actuallyExpired: Array<{ id: string; order_id: string; rider_id: string }> = [];
      for (const offer of rows) {
        const res = updateOffer.run(now, offer.id);
        if (res.changes === 1) {
          actuallyExpired.push(offer);
          this.orderService.recordEvent(
            offer.order_id,
            'OFFER_EXPIRED',
            offer.rider_id,
            'rider',
            { offer_id: offer.id, rider_id: offer.rider_id },
            now
          );
        }
      }
      return actuallyExpired;
    });

    for (const offer of expiredOffers) {
      this.metrics.offers_expired++;
      this.queue.enqueue({
        orderId: offer.order_id,
        attempt: 2,
        enqueuedAt: now,
        reason: 'OFFER_EXPIRED',
      });
    }
    return expiredOffers.length;
  }

  private requeueStuckReadyOrders(now = Date.now()): void {
    const stuckOrders = this.db.raw
      .prepare(
        `SELECT o.id FROM orders o
         WHERE o.status = 'READY'
           AND o.rider_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM offers f
             WHERE f.order_id = o.id AND f.status = 'PENDING'
           )
         LIMIT 50`
      )
      .all() as unknown as Array<{ id: string }>;

    for (const row of stuckOrders) {
      this.queue.enqueue({
        orderId: row.id,
        attempt: 1,
        enqueuedAt: now,
        reason: 'RETRY_NO_RIDERS',
      });
    }
  }

  public drainQueue(now = Date.now()): void {
    if (this.draining) return;
    this.draining = true;
    try {
      let job: DispatchJob | undefined;
      while ((job = this.queue.dequeue()) !== undefined) {
        this.processJob(job, now);
      }
    } finally {
      this.draining = false;
    }
  }

  private processJob(job: DispatchJob, now: number): void {
    this.metrics.jobs_processed++;

    const order = this.db.raw
      .prepare(
        `SELECT id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
         FROM orders
         WHERE id = ? AND status = 'READY' AND rider_id IS NULL`
      )
      .get(job.orderId) as unknown as UnassignedReadyOrderRow | undefined;

    if (!order) return;

    // Skip if order already has an active pending offer
    const pendingOffer = this.db.raw
      .prepare(`SELECT id FROM offers WHERE order_id = ? AND status = 'PENDING'`)
      .get(order.id) as unknown as { id: string } | undefined;
    if (pendingOffer) return;

    // Compute live surge multiplier from demand/supply ratio
    const demandRow = this.db.raw
      .prepare(`SELECT COUNT(*) as cnt FROM orders WHERE status = 'READY' AND rider_id IS NULL`)
      .get() as unknown as { cnt: number };
    const supplyCount = this.locationStore.onlineCount(now);
    const surge = computeSurgeMultiplier(demandRow.cnt, supplyCount);
    this.metrics.current_surge_multiplier = surge;

    const searchRadius =
      job.attempt > 1
        ? Math.min(this.config.DISPATCH_MAX_RADIUS_EXPAND_KM, this.config.DISPATCH_RADIUS_KM * 1.5)
        : this.config.DISPATCH_RADIUS_KM;

    const nearby = this.locationStore.findNearby(
      { lat: order.pickup_lat, lng: order.pickup_lng },
      searchRadius,
      now
    );

    if (nearby.length === 0) return;

    // Gather riders who already had an offer for this order so timeout rotates to next rider
    const previousRows = this.db.raw
      .prepare(`SELECT rider_id FROM offers WHERE order_id = ? AND status IN ('EXPIRED', 'DECLINED')`)
      .all(order.id) as unknown as Array<{ rider_id: string }>;
    const previouslyTried = new Set(previousRows.map((r) => r.rider_id));

    const getRiderStmt = this.db.raw.prepare(
      `SELECT id, capacity, active_order_count, is_online FROM riders WHERE id = ?`
    );

    interface ScoredCandidate {
      riderId: string;
      distanceKm: number;
      score: number;
      activeCount: number;
      batchedWithOrderId: string | null;
    }

    const candidates: ScoredCandidate[] = [];
    for (const candidate of nearby) {
      if (previouslyTried.has(candidate.riderId)) continue;

      const rider = getRiderStmt.get(candidate.riderId) as unknown as CandidateRiderRow | undefined;
      if (!rider || rider.is_online !== 1) continue;
      if (rider.active_order_count >= rider.capacity) continue;

      // Also ensure rider doesn't already have more pending offers than remaining capacity
      const pendingCountRow = this.db.raw
        .prepare(`SELECT COUNT(*) as cnt FROM offers WHERE rider_id = ? AND status = 'PENDING'`)
        .get(rider.id) as unknown as { cnt: number };
      const availableSlots = rider.capacity - rider.active_order_count - pendingCountRow.cnt;
      if (availableSlots <= 0) continue;

      // Bonus: batching score when rider already carries 1 active order
      let score = candidate.distanceKm;
      let batchedWithOrderId: string | null = null;
      if (rider.active_order_count > 0) {
        const activeOrder = this.db.raw
          .prepare(
            `SELECT id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
             FROM orders
             WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')
             LIMIT 1`
          )
          .get(rider.id) as unknown as UnassignedReadyOrderRow | undefined;

        if (activeOrder) {
          const dropoffDetour = haversineKm(
            { lat: activeOrder.dropoff_lat, lng: activeOrder.dropoff_lng },
            { lat: order.dropoff_lat, lng: order.dropoff_lng }
          );
          const pickupProximity = haversineKm(
            { lat: activeOrder.pickup_lat, lng: activeOrder.pickup_lng },
            { lat: order.pickup_lat, lng: order.pickup_lng }
          );
          if (dropoffDetour > this.config.BATCH_MAX_DETOUR_KM && pickupProximity > this.config.BATCH_MAX_DETOUR_KM) {
            continue; // Detour too large for sensible batching
          }
          // Slightly prefer idle riders over already-loaded riders unless very close
          score += 0.75 + dropoffDetour * 0.5;
          batchedWithOrderId = activeOrder.id;
        }
      }

      candidates.push({
        riderId: rider.id,
        distanceKm: Number(candidate.distanceKm.toFixed(3)),
        score,
        activeCount: rider.active_order_count,
        batchedWithOrderId,
      });
    }

    if (candidates.length === 0) return;

    candidates.sort((a, b) => a.score - b.score);
    const chosen = candidates[0];

    const offerId = `off_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const expiresAt = now + this.config.DISPATCH_OFFER_TIMEOUT_MS;

    const created = this.db.withTransaction(() => {
      // Double-check order is still READY and unassigned inside transaction
      const currentOrder = this.db.raw
        .prepare(`SELECT status, rider_id FROM orders WHERE id = ?`)
        .get(order.id) as unknown as { status: string; rider_id: string | null } | undefined;
      if (!currentOrder || currentOrder.status !== 'READY' || currentOrder.rider_id !== null) {
        return false;
      }

      try {
        this.db.raw
          .prepare(
            `INSERT INTO offers (id, order_id, rider_id, status, distance_km, expires_at, created_at)
             VALUES (?, ?, ?, 'PENDING', ?, ?, ?)`
          )
          .run(offerId, order.id, chosen.riderId, chosen.distanceKm, expiresAt, now);
      } catch {
        // Unique partial index idx_offers_one_pending_per_order prevented a duplicate pending offer
        return false;
      }

      const riderLoc = this.locationStore.get(chosen.riderId);
      const updatedEta = estimateEtaSeconds({
        status: 'READY',
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        surgeMultiplier: surge,
      });

      this.db.raw
        .prepare(
          `UPDATE orders
           SET surge_multiplier = ?, batched_with_order_id = ?, eta_seconds = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(surge, chosen.batchedWithOrderId, updatedEta, now, order.id);

      this.orderService.recordEvent(
        order.id,
        'OFFER_CREATED',
        'dispatch-worker',
        'admin',
        {
          offer_id: offerId,
          rider_id: chosen.riderId,
          distance_km: chosen.distanceKm,
          surge_multiplier: surge,
          batched_with_order_id: chosen.batchedWithOrderId,
          expires_at: expiresAt,
        },
        now
      );

      return true;
    });

    if (created) {
      this.metrics.offers_created++;
      this.sseHub.publish({
        event: 'offer',
        order_id: order.id,
        timestamp: new Date(now).toISOString(),
        data: {
          offer_id: offerId,
          rider_id: chosen.riderId,
          distance_km: chosen.distanceKm,
          expires_at: expiresAt,
          surge_multiplier: surge,
        },
      });
    }
  }
}
