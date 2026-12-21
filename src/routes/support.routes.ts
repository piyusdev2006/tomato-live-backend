import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../domain/errors.js';
import type { SupportService } from '../services/support.service.js';

const supportAskSchema = z.object({
  order_id: z.string().min(1).optional(),
  question: z.string().min(1).max(1000).optional(),
  message: z.string().min(1).max(1000).optional(),
});

export function registerSupportRoutes(
  app: FastifyInstance,
  deps: { supportService: SupportService }
): void {
  const { supportService } = deps;

  app.post(
    '/api/support/ask',
    {
      schema: {
        tags: ['AI Support'],
        summary: 'Grounded AI support via tool calls ("where is my order?", "why is it late?") + delay classification',
        body: {
          type: 'object',
          properties: {
            order_id: { type: 'string' },
            question: { type: 'string' },
            message: { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      const parsed = supportAskSchema.safeParse(request.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid support request payload', parsed.error.flatten());
      }
      const question = parsed.data.question ?? parsed.data.message ?? 'Where is my order?';
      return supportService.ask({
        orderId: parsed.data.order_id,
        question,
      });
    }
  );
}
