import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type TomatoApp } from '../../src/app.js';
import { computeWebhookSignature } from '../../src/services/payment.service.js';

describe('API Contract, Idempotency, Payments, and AI Support', () => {
  let tomato: TomatoApp;

  beforeEach(async () => {
    tomato = await buildApp({
      DB_PATH: ':memory:',
      NODE_ENV: 'test',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      ENABLE_EVAL_HOOKS: true,
      DISPATCH_OFFER_TIMEOUT_MS: 30000,
      DISPATCH_POLL_INTERVAL_MS: 60000, // manual tick for deterministic tests
      RIDER_OFFLINE_THRESHOLD_MS: 60000,
    });
  });

  afterEach(async () => {
    await tomato.close();
  });

  it('serves OpenAPI docs at /docs and health at /api/health', async () => {
    const health = await tomato.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().status).toBe('ok');

    const docs = await tomato.app.inject({ method: 'GET', url: '/docs/json' });
    expect(docs.statusCode).toBe(200);
    expect(docs.json().openapi).toBe('3.0.3');
  });

  it('runs the full order lifecycle with idempotency, signed webhook, dispatch, and grounded AI support', async () => {
    // 1. Seed actors via exact eval hook contract
    const seedRes = await tomato.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    expect(seedRes.statusCode).toBe(201);
    const { riders, restaurants, customers } = seedRes.json();
    expect(riders).toHaveLength(2);
    expect(riders[0]).toHaveProperty('capacity', 2);

    // 2. Rider sends location ping
    const pingRes = await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${riders[0].id}/location`,
      headers: { authorization: `Bearer ${riders[0].token}` },
      payload: { lat: 12.972, lng: 77.595, speed_kmh: 22 },
    });
    expect(pingRes.statusCode).toBe(200);

    // 3. Idempotent order creation
    const create1 = await tomato.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customers[0].token}`, 'idempotency-key': 'idem-key-123' },
      payload: {
        restaurant_id: restaurants[0].id,
        items: [{ name: 'Masala Dosa', quantity: 2, price: 120 }],
      },
    });
    expect(create1.statusCode).toBe(201);
    const order = create1.json();
    expect(order).toHaveProperty('id');
    expect(order).toHaveProperty('status', 'PLACED');
    expect(order).toHaveProperty('total', 240);

    const create2 = await tomato.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customers[0].token}`, 'idempotency-key': 'idem-key-123' },
      payload: {
        restaurant_id: restaurants[0].id,
        items: [{ name: 'Masala Dosa', quantity: 2, price: 120 }],
      },
    });
    expect(create2.statusCode).toBe(200);
    expect(create2.json().id).toBe(order.id);
    expect(create2.headers['x-idempotent-replay']).toBe('true');

    // 4. Cannot accept before payment succeeds
    const prematureAccept = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(prematureAccept.statusCode).toBe(409);
    expect(prematureAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // 5. Reject forged payment webhook
    const webhookBody = JSON.stringify({
      id: 'evt_pay_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const forged = await tomato.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` },
      payload: webhookBody,
    });
    expect(forged.statusCode).toBe(401);

    // 6. Valid payment webhook succeeds & replay is idempotent
    const ts = Math.floor(Date.now() / 1000);
    const sig = computeWebhookSignature('whsec_aiopen_r2_test', ts, webhookBody);
    const paid = await tomato.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${ts},v1=${sig}` },
      payload: webhookBody,
    });
    expect(paid.statusCode).toBe(200);
    expect(paid.json().payment_status).toBe('SUCCEEDED');

    const replay = await tomato.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': `t=${ts},v1=${sig}` },
      payload: webhookBody,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().idempotent_replay).toBe(true);

    // 7. Restaurant moves PLACED -> ACCEPTED -> READY
    const accepted = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(accepted.statusCode).toBe(200);

    const ready = await tomato.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurants[0].token}` },
      payload: { status: 'READY' },
    });
    expect(ready.statusCode).toBe(200);

    // 8. Dispatch worker creates offer for nearest rider
    tomato.dispatchWorker.tick();
    const offersRes = await tomato.app.inject({
      method: 'GET',
      url: `/api/riders/${riders[0].id}/offers`,
      headers: { authorization: `Bearer ${riders[0].token}` },
    });
    expect(offersRes.statusCode).toBe(200);
    expect(offersRes.json().offers).toHaveLength(1);
    const offerId = offersRes.json().offers[0].offer_id;

    // 9. Rider accepts offer
    const acceptOfferRes = await tomato.app.inject({
      method: 'POST',
      url: `/api/riders/${riders[0].id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${riders[0].token}` },
    });
    expect(acceptOfferRes.statusCode).toBe(200);
    expect(acceptOfferRes.json().accepted).toBe(true);

    // 10. Grounded AI support uses real tool calls and never invents status
    const support = await tomato.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      payload: { order_id: order.id, question: 'Where is my order?' },
    });
    expect(support.statusCode).toBe(200);
    const sBody = support.json();
    expect(sBody.grounded).toBe(true);
    expect(sBody.status).toBe('READY');
    expect(sBody.tool_calls.map((t: any) => t.tool)).toContain('get_order');
    expect(sBody.tool_calls.map((t: any) => t.tool)).toContain('get_rider_location');

    // Non-existent order is never hallucinated
    const missing = await tomato.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      payload: { order_id: 'ord_does_not_exist', question: 'Where is my order?' },
    });
    expect(missing.statusCode).toBe(200);
    expect(missing.json().status).toBeNull();
    expect(missing.json().answer).toMatch(/could not find/i);
  });
});
