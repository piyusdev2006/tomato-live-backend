/**
 * G2: Load & Concurrency Simulator
 *
 * Spawns:
 *   - 100 moving riders (capacity=2)
 *   - 10 restaurants
 *   - 20 customers
 *   - 200 orders (idempotent creation -> signed payment webhook -> ACCEPTED -> READY -> dispatch -> accept)
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 npm run simulate
 *   (or with custom counts: NUM_ORDERS=300 NUM_RIDERS=100 npm run simulate)
 */
import { createHmac } from 'node:crypto';

const BASE_URL = (process.env.BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NUM_RIDERS = Number(process.env.NUM_RIDERS ?? 100);
const NUM_ORDERS = Number(process.env.NUM_ORDERS ?? 200);
const NUM_RESTAURANTS = Number(process.env.NUM_RESTAURANTS ?? 10);
const NUM_CUSTOMERS = Number(process.env.NUM_CUSTOMERS ?? 20);
const CENTER = { lat: 12.9716, lng: 77.5946 };

async function api<T>(path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function signWebhook(body: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  console.log(`Tomato Live Simulator -> ${BASE_URL}`);
  console.log(`Config: ${NUM_RIDERS} riders, ${NUM_RESTAURANTS} restaurants, ${NUM_CUSTOMERS} customers, ${NUM_ORDERS} orders\n`);

  // 1. Seed actors via official eval hook
  const seeded = await api<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: CENTER,
      rider_capacity: 2,
    }),
  });

  if (seeded.status !== 201) {
    throw new Error(`Failed to seed actors: HTTP ${seeded.status} ${JSON.stringify(seeded.data)}`);
  }

  const { riders, restaurants, customers } = seeded.data;

  // 2. Send initial GPS pings for all 100 riders (bringing them online in SpatialGrid)
  const riderPositions = riders.map((r, i) => ({
    ...r,
    lat: CENTER.lat + ((i % 10) - 5) * 0.004,
    lng: CENTER.lng + ((Math.floor(i / 10) % 10) - 5) * 0.004,
  }));

  await Promise.all(
    riderPositions.map((r) =>
      api(`/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${r.token}` },
        body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_kmh: 22 }),
      })
    )
  );
  console.log(`[1/5] ${NUM_RIDERS} riders online and pinging GPS.`);

  // 3. Create 200 orders in batches, pay via signed webhook, ACCEPT, and mark READY
  const orderIds: string[] = [];
  const batchSize = 25;

  for (let start = 0; start < NUM_ORDERS; start += batchSize) {
    const end = Math.min(start + batchSize, NUM_ORDERS);
    const batch = [];

    for (let i = start; i < end; i++) {
      const customer = customers[i % customers.length];
      const restaurant = restaurants[i % restaurants.length];
      const idemKey = `sim-${startedAt}-${i}`;

      batch.push(
        (async () => {
          const created = await api<{ id: string; total: number }>('/api/orders', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${customer.token}`,
              'Idempotency-Key': idemKey,
            },
            body: JSON.stringify({
              restaurant_id: restaurant.id,
              items: [{ name: 'Biryani Bowl', quantity: 1, price: 299 }],
              pickup: {
                lat: CENTER.lat + ((i % 5) - 2) * 0.002,
                lng: CENTER.lng + ((Math.floor(i / 5) % 5) - 2) * 0.002,
              },
              dropoff: {
                lat: CENTER.lat + ((i % 7) - 3) * 0.004,
                lng: CENTER.lng + ((Math.floor(i / 7) % 7) - 3) * 0.004,
              },
            }),
          });
          if (created.status !== 201 && created.status !== 200) {
            throw new Error(`Order create failed: ${created.status}`);
          }
          const orderId = created.data.id;

          // Signed payment webhook
          const webhookBody = JSON.stringify({
            id: `evt_sim_${startedAt}_${i}`,
            type: 'payment.succeeded',
            data: { order_id: orderId, amount: created.data.total },
          });
          const pay = await api('/api/payments/webhook', {
            method: 'POST',
            headers: { 'X-Signature': signWebhook(webhookBody) },
            body: webhookBody,
          });
          if (pay.status !== 200) {
            throw new Error(`Payment webhook failed: ${pay.status}`);
          }

          // Restaurant: ACCEPTED -> READY (enqueues async dispatch!)
          await api(`/api/orders/${orderId}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${restaurant.token}` },
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          await api(`/api/orders/${orderId}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${restaurant.token}` },
            body: JSON.stringify({ status: 'READY' }),
          });

          orderIds.push(orderId);
        })()
      );
    }

    await Promise.all(batch);
  }
  console.log(`[2/5] Created, paid, accepted & queued ${orderIds.length} READY orders.`);

  // 4. Simulate rider movement & concurrent offer acceptance rounds
  let totalAccepted = 0;
  for (let round = 0; round < 6; round++) {
    await sleep(350);

    // Move riders slightly and send GPS pings
    await Promise.all(
      riderPositions.map((r) => {
        r.lat += (Math.random() - 0.5) * 0.001;
        r.lng += (Math.random() - 0.5) * 0.001;
        return api(`/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_kmh: 24 }),
        });
      })
    );

    // Check offers and accept in parallel
    let roundAccepted = 0;
    await Promise.all(
      riderPositions.map(async (r) => {
        const res = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${r.id}/offers`,
          { headers: { Authorization: `Bearer ${r.token}` } }
        );
        for (const offer of res.data.offers ?? []) {
          const acc = await api(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
          });
          if (acc.status === 200) {
            roundAccepted++;
          }
        }
      })
    );

    totalAccepted += roundAccepted;
    console.log(`[3/5] Round ${round + 1}: accepted ${roundAccepted} offers (cumulative: ${totalAccepted})`);
    if (roundAccepted === 0 && totalAccepted >= Math.min(NUM_ORDERS, NUM_RIDERS * 2)) {
      break;
    }
  }

  // 5. Verify invariants via /api/ops/metrics
  const metrics = await api<{
    orders_by_status: Record<string, number>;
    invariants: { double_assigned_orders: number; over_capacity_riders: number };
    worker: { offers_created: number; offers_expired: number; current_surge_multiplier: number };
  }>('/api/ops/metrics');

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(`\n[4/5] Completed in ${elapsedSec}s`);
  console.log(`[5/5] Ops Metrics & Invariants:`, JSON.stringify(metrics.data, null, 2));

  if (metrics.data.invariants.double_assigned_orders !== 0) {
    throw new Error('INVARIANT VIOLATION: double_assigned_orders > 0');
  }
  if (metrics.data.invariants.over_capacity_riders !== 0) {
    throw new Error('INVARIANT VIOLATION: over_capacity_riders > 0');
  }

  console.log('\nPASS: Zero double assignments, zero capacity violations!');
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
