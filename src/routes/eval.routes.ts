import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../domain/errors.js';
import type { EvalService } from '../services/eval.service.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(1),
  restaurants: z.number().int().min(0).max(200).default(1),
  customers: z.number().int().min(0).max(500).default(1),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).optional(),
});

export function registerEvalRoutes(
  app: FastifyInstance,
  deps: { evalService: EvalService; enabled: boolean }
): void {
  const { evalService, enabled } = deps;

  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval Hook'],
        summary: 'Automated evaluation hook to seed riders, restaurants, and customers (env-flagged)',
        body: {
          type: 'object',
          required: ['near'],
          properties: {
            riders: { type: 'integer', minimum: 0 },
            restaurants: { type: 'integer', minimum: 0 },
            customers: { type: 'integer', minimum: 0 },
            near: {
              type: 'object',
              required: ['lat', 'lng'],
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
            rider_capacity: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!enabled) {
        throw Errors.forbidden('Eval hooks are disabled (set ENABLE_EVAL_HOOKS=true to enable)');
      }

      const parsed = evalActorsSchema.safeParse(request.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid eval actors payload', parsed.error.flatten());
      }

      const seeded = evalService.seedActors(parsed.data);
      return reply.status(201).send(seeded);
    }
  );
}
