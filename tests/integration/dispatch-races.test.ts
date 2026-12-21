import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type TomatoApp } from '../../src/app.js';
import { AppError } from '../../src/domain/errors.js';

describe('G1: Dispatch Concurrency, Races, Capacity, Timeout & Offline Detection', () => {
  let tomato: TomatoApp;

  beforeEach(async () => {
    tomato = await buildApp({
      DB_PATH: ':memory:',
      NODE_ENV: 'test',
      DISPATCH_OFFER_TIMEOUT_MS: 30000,
      DISPATCH_POLL_INTERVAL_MS: 60000, // deterministic manual ticks
      RIDER_OFFLINE_THRESHOLD_MS: 60000,
      RIDER_DEFAULT_CAPACITY: 2,
    });
  });

  afterEach(async () => {
    await tomato.close();
  });

  function setupReadyOrder(customer: any, restaurant: any, idx: number) {
    const { order } = tomato.orderService.createOrder(
      {
        restaurant_id: restaurant.id,
        total: 300,
        pickup: { lat: 12.9716, lng: 77.5946 },
        dropoff: { lat: 12.9816 + idx * 0.001, lng: 77.6046 },
      },
      { id: customer.id, role: 'customer', name: 'C' },
      `race-order-${idx}`
    );

    // Mark payment succeeded directly for dispatch race setup
    tomato.db.raw.prepare(`UPDATE orders SET payment_status = 'SUCCEEDED' WHERE id = ?`).run(order.id);
    tomato.orderService.transitionStatus(order.id, 'ACCEPTED', { id: restaurant.id, role: 'restaurant', name: 'R' });
    tomato.orderService.transitionStatus(order.id, 'READY', { id: restaurant.id, role: 'restaurant', name: 'R' });
    return order;
  }

  it('prevents double assignment when multiple riders race to accept the same offer/order', async () => {
    const seeded = tomato.evalService.seedActors({
      riders: 5,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    for (const r of seeded.riders) {
      tomato.riderService.recordLocationPing(r.id, { lat: 12.972, lng: 77.595 }, { id: r.id, role: 'rider', name: 'R' });
    }

    const order = setupReadyOrder(seeded.customers[0], seeded.restaurants[0], 1);
    tomato.dispatchWorker.tick();

    // Find the single winning pending offer
    const offerRow = tomato.db.raw
      .prepare(`SELECT id, rider_id FROM offers WHERE order_id = ? AND status = 'PENDING'`)
      .get(order.id) as unknown as { id: string; rider_id: string };
    expect(offerRow).toBeDefined();

    // Simulate 5 simultaneous accept attempts against the same offer
    const results = await Promise.allSettled(
      seeded.riders.map(async (r) =>
        tomato.riderService.acceptOffer(r.id, offerRow.id, { id: r.id, role: 'rider', name: 'R' })
      )
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);

    const acceptedCount = tomato.db.raw
      .prepare(`SELECT COUNT(*) as cnt FROM offers WHERE order_id = ? AND status = 'ACCEPTED'`)
      .get(order.id) as unknown as { cnt: number };
    expect(acceptedCount.cnt).toBe(1);
  });

  it('rejects acceptance after 30s timeout and rolls offer to the next nearest rider', () => {
    const seeded = tomato.evalService.seedActors({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    const [riderNear, riderFar] = seeded.riders;
    const baseTime = Date.now();
    tomato.locationStore.upsert(riderNear.id, 12.9717, 77.5947, baseTime);
    tomato.locationStore.upsert(riderFar.id, 12.975, 77.598, baseTime);
    tomato.db.raw.prepare(`UPDATE riders SET is_online = 1, last_ping_at = ? WHERE id IN (?, ?)`).run(baseTime, riderNear.id, riderFar.id);

    const order = setupReadyOrder(seeded.customers[0], seeded.restaurants[0], 2);
    tomato.dispatchWorker.tick(baseTime);

    const firstOffer = tomato.db.raw
      .prepare(`SELECT id, rider_id FROM offers WHERE order_id = ? AND status = 'PENDING'`)
      .get(order.id) as unknown as { id: string; rider_id: string };
    expect(firstOffer.rider_id).toBe(riderNear.id);

    // Advance clock past 30s timeout
    const afterTimeout = baseTime + 31_000;
    tomato.locationStore.upsert(riderNear.id, 12.9717, 77.5947, afterTimeout);
    tomato.locationStore.upsert(riderFar.id, 12.975, 77.598, afterTimeout);
    tomato.dispatchWorker.tick(afterTimeout);

    // Late accept from first rider MUST fail with 410 OFFER_EXPIRED
    expect(() =>
      tomato.riderService.acceptOffer(riderNear.id, firstOffer.id, { id: riderNear.id, role: 'rider', name: 'R' })
    ).toThrow(AppError);

    // Second rider automatically received the rolled-over offer
    const secondOffer = tomato.db.raw
      .prepare(`SELECT id, rider_id, status FROM offers WHERE order_id = ? AND status = 'PENDING'`)
      .get(order.id) as unknown as { id: string; rider_id: string; status: string };
    expect(secondOffer).toBeDefined();
    expect(secondOffer.rider_id).toBe(riderFar.id);
  });

  it('never exceeds rider capacity even when batching multiple orders', () => {
    const seeded = tomato.evalService.seedActors({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const rider = seeded.riders[0];
    tomato.riderService.recordLocationPing(rider.id, { lat: 12.9718, lng: 77.5948 }, { id: rider.id, role: 'rider', name: 'R' });

    const o1 = setupReadyOrder(seeded.customers[0], seeded.restaurants[0], 10);
    tomato.dispatchWorker.tick();
    const off1 = tomato.riderService.getOffers(rider.id, { id: rider.id, role: 'rider', name: 'R' })[0];
    tomato.riderService.acceptOffer(rider.id, off1.offer_id, { id: rider.id, role: 'rider', name: 'R' });

    const o2 = setupReadyOrder(seeded.customers[0], seeded.restaurants[0], 11);
    tomato.dispatchWorker.tick();
    const off2 = tomato.riderService.getOffers(rider.id, { id: rider.id, role: 'rider', name: 'R' })[0];
    tomato.riderService.acceptOffer(rider.id, off2.offer_id, { id: rider.id, role: 'rider', name: 'R' });

    // Third order MUST NOT be offered to this full rider (capacity=2)
    const o3 = setupReadyOrder(seeded.customers[0], seeded.restaurants[0], 12);
    tomato.dispatchWorker.tick();
    const off3List = tomato.riderService.getOffers(rider.id, { id: rider.id, role: 'rider', name: 'R' });
    expect(off3List).toHaveLength(0);

    const riderRow = tomato.db.raw
      .prepare(`SELECT active_order_count, capacity FROM riders WHERE id = ?`)
      .get(rider.id) as unknown as { active_order_count: number; capacity: number };
    expect(riderRow.active_order_count).toBe(2);
    expect(o1.id).not.toBe(o2.id);
    expect(o3.id).not.toBe(o2.id);
  });

  it('marks riders offline after 60 seconds of silence (M3)', () => {
    const seeded = tomato.evalService.seedActors({
      riders: 1,
      restaurants: 0,
      customers: 0,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    const rider = seeded.riders[0];
    const t0 = Date.now();
    tomato.locationStore.upsert(rider.id, 12.9716, 77.5946, t0);
    tomato.db.raw.prepare(`UPDATE riders SET is_online = 1, last_ping_at = ? WHERE id = ?`).run(t0, rider.id);

    expect(tomato.locationStore.onlineCount(t0 + 59_000)).toBe(1);
    const evicted = tomato.dispatchWorker.reapOfflineRiders(t0 + 61_000);
    expect(evicted).toContain(rider.id);
    expect(tomato.locationStore.onlineCount(t0 + 61_000)).toBe(0);

    const riderDb = tomato.db.raw
      .prepare(`SELECT is_online FROM riders WHERE id = ?`)
      .get(rider.id) as unknown as { is_online: number };
    expect(riderDb.is_online).toBe(0);
  });
});
