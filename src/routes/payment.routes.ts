import type { FastifyInstance } from 'fastify';
import type { PaymentService } from '../services/payment.service.js';

export function registerPaymentRoutes(
  app: FastifyInstance,
  deps: { paymentService: PaymentService }
): void {
  const { paymentService } = deps;

  app.post(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Signed payment webhook (X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw>")>)',
        headers: {
          type: 'object',
          properties: {
            'x-signature': { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      // req.rawBody is preserved by the global JSON content-type parser in src/app.ts
      const rawBody =
        request.rawBody ?? (typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {}));
      const sigHeader =
        typeof request.headers['x-signature'] === 'string'
          ? request.headers['x-signature']
          : undefined;
      return paymentService.handleWebhook(rawBody, sigHeader);
    }
  );
}
