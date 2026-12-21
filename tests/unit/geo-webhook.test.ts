import { describe, expect, it } from 'vitest';
import { computeSurgeMultiplier, estimateEtaSeconds, haversineKm } from '../../src/domain/geo.js';
import { computeWebhookSignature, verifyWebhookSignature } from '../../src/services/payment.service.js';

describe('Geo, ETA, and Surge calculations', () => {
  it('computes accurate Haversine distances', () => {
    const d = haversineKm({ lat: 12.9716, lng: 77.5946 }, { lat: 12.9816, lng: 77.5946 });
    expect(d).toBeGreaterThan(1.0);
    expect(d).toBeLessThan(1.2);
  });

  it('estimates sensible decreasing ETAs across lifecycle stages', () => {
    const pickup = { lat: 12.9716, lng: 77.5946 };
    const dropoff = { lat: 12.9916, lng: 77.6146 };
    const etaPlaced = estimateEtaSeconds({ status: 'PLACED', pickup, dropoff, riderLocation: null });
    const etaAccepted = estimateEtaSeconds({ status: 'ACCEPTED', pickup, dropoff, riderLocation: null });
    const etaPickedUp = estimateEtaSeconds({ status: 'PICKED_UP', pickup, dropoff, riderLocation: pickup });
    const etaDelivered = estimateEtaSeconds({ status: 'DELIVERED', pickup, dropoff, riderLocation: dropoff });

    expect(etaPlaced).toBeGreaterThan(etaAccepted);
    expect(etaAccepted).toBeGreaterThan(etaPickedUp);
    expect(etaDelivered).toBe(0);
  });

  it('scales surge multiplier with demand/supply ratio', () => {
    expect(computeSurgeMultiplier(0, 10)).toBe(1.0);
    expect(computeSurgeMultiplier(5, 10)).toBe(1.0);
    expect(computeSurgeMultiplier(20, 10)).toBeGreaterThan(1.5);
  });
});

describe('Payment webhook HMAC verification (M6)', () => {
  const secret = 'whsec_aiopen_r2_test';
  const rawBody = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'ord_1', amount: 250 } });

  it('accepts a valid fresh signature', () => {
    const now = 1_700_000_000;
    const sig = computeWebhookSignature(secret, now, rawBody);
    expect(() =>
      verifyWebhookSignature({
        secret,
        rawBody,
        header: `t=${now},v1=${sig}`,
        toleranceSeconds: 300,
        nowUnixSeconds: now + 10,
      })
    ).not.toThrow();
  });

  it('rejects a forged signature', () => {
    const now = 1_700_000_000;
    const badSig = computeWebhookSignature('wrong_secret', now, rawBody);
    expect(() =>
      verifyWebhookSignature({
        secret,
        rawBody,
        header: `t=${now},v1=${badSig}`,
        toleranceSeconds: 300,
        nowUnixSeconds: now + 10,
      })
    ).toThrow(/signature/i);
  });

  it('rejects a stale replayed timestamp', () => {
    const now = 1_700_000_000;
    const sig = computeWebhookSignature(secret, now - 600, rawBody);
    expect(() =>
      verifyWebhookSignature({
        secret,
        rawBody,
        header: `t=${now - 600},v1=${sig}`,
        toleranceSeconds: 300,
        nowUnixSeconds: now,
      })
    ).toThrow(/expired/i);
  });
});
