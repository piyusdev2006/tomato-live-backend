import { createHmac, timingSafeEqual } from 'node:crypto';
import { Errors } from '../domain/errors.js';
import type { Database } from '../infrastructure/db.js';
import type { SseHub } from '../infrastructure/sse-hub.js';
import type { OrderService } from './order.service.js';

export interface ParsedSignature {
  timestamp: number;
  signature: string;
}

export interface PaymentWebhookPayload {
  id: string;
  type: 'payment.succeeded' | 'payment.failed' | string;
  data: {
    order_id: string;
    amount: number;
  };
}

/**
 * M6: Parses header format:
 *   X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 */
export function parseSignatureHeader(header: string | undefined): ParsedSignature {
  if (!header) {
    throw Errors.unauthorized('Missing X-Signature header');
  }

  const parts = header.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let v1: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') tStr = val;
    if (key === 'v1') v1 = val;
  }

  if (!tStr || !v1 || !/^\d+$/.test(tStr) || !/^[a-fA-F0-9]{64}$/.test(v1)) {
    throw Errors.unauthorized('Malformed X-Signature header. Expected t=<unix>,v1=<hex-sha256>');
  }

  return {
    timestamp: Number(tStr),
    signature: v1.toLowerCase(),
  };
}

export function computeWebhookSignature(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

export function verifyWebhookSignature(params: {
  secret: string;
  rawBody: string;
  header: string | undefined;
  toleranceSeconds: number;
  nowUnixSeconds?: number;
}): ParsedSignature {
  const { secret, rawBody, header, toleranceSeconds, nowUnixSeconds = Math.floor(Date.now() / 1000) } = params;
  const parsed = parseSignatureHeader(header);

  // Replay protection: reject signatures older (or too far in future) than tolerance window
  const age = Math.abs(nowUnixSeconds - parsed.timestamp);
  if (age > toleranceSeconds) {
    throw Errors.unauthorized(
      `Webhook signature timestamp expired (skew: ${age}s, max: ${toleranceSeconds}s)`
    );
  }

  const expected = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const actualBuf = Buffer.from(parsed.signature, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');

  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw Errors.unauthorized('Invalid webhook HMAC-SHA256 signature');
  }

  return parsed;
}

export class PaymentService {
  constructor(
    private readonly db: Database,
    private readonly orderService: OrderService,
    private readonly sseHub: SseHub,
    private readonly webhookSecret: string,
    private readonly toleranceSeconds: number
  ) {}

  public handleWebhook(rawBody: string, signatureHeader: string | undefined): {
    received: boolean;
    idempotent_replay: boolean;
    event_id: string;
    order_id: string;
    payment_status: string;
  } {
    // 1. Verify HMAC-SHA256 signature and timestamp freshness
    verifyWebhookSignature({
      secret: this.webhookSecret,
      rawBody,
      header: signatureHeader,
      toleranceSeconds: this.toleranceSeconds,
    });

    // 2. Parse & validate payload
    let payload: PaymentWebhookPayload;
    try {
      payload = JSON.parse(rawBody) as PaymentWebhookPayload;
    } catch {
      throw Errors.badRequest('Invalid JSON body in payment webhook');
    }

    if (!payload.id || !payload.type || !payload.data?.order_id) {
      throw Errors.validation('Webhook payload requires id, type, and data.order_id');
    }

    const now = Date.now();
    const orderId = payload.data.order_id;
    const amount = Number(payload.data.amount ?? 0);

    // 3. Process idempotently inside a serialized transaction
    const result = this.db.withTransaction(() => {
      const existing = this.db.raw
        .prepare('SELECT event_id, event_type, order_id FROM payment_events WHERE event_id = ?')
        .get(payload.id) as unknown as { event_id: string; event_type: string; order_id: string } | undefined;

      if (existing) {
        const order = this.orderService.getOrderById(existing.order_id);
        return {
          received: true,
          idempotent_replay: true,
          event_id: payload.id,
          order_id: existing.order_id,
          payment_status: order?.payment_status ?? 'UNKNOWN',
        };
      }

      const order = this.orderService.getOrderById(orderId);
      if (!order) {
        throw Errors.notFound('Order', orderId);
      }

      this.db.raw
        .prepare(
          `INSERT INTO payment_events (event_id, event_type, order_id, amount, raw_payload, processed_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(payload.id, payload.type, orderId, amount, rawBody, now);

      let newPaymentStatus = order.payment_status;
      if (payload.type === 'payment.succeeded') {
        newPaymentStatus = 'SUCCEEDED';
      } else if (payload.type === 'payment.failed') {
        newPaymentStatus = 'FAILED';
      }

      if (newPaymentStatus !== order.payment_status) {
        this.db.raw
          .prepare(
            `UPDATE orders SET payment_status = ?, version = version + 1, updated_at = ? WHERE id = ?`
          )
          .run(newPaymentStatus, now, orderId);

        this.orderService.recordEvent(
          orderId,
          payload.type === 'payment.succeeded' ? 'PAYMENT_SUCCEEDED' : 'PAYMENT_FAILED',
          'payment-provider',
          'admin',
          { event_id: payload.id, amount, payment_status: newPaymentStatus },
          now
        );
      }

      return {
        received: true,
        idempotent_replay: false,
        event_id: payload.id,
        order_id: orderId,
        payment_status: newPaymentStatus,
      };
    });

    if (!result.idempotent_replay) {
      this.sseHub.publish({
        event: 'status',
        order_id: orderId,
        timestamp: new Date(now).toISOString(),
        data: {
          payment_status: result.payment_status,
          event_type: payload.type,
        },
      });
    }

    return result;
  }
}
