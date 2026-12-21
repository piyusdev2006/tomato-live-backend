import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../domain/errors.js';
import type { RiderService } from '../services/rider.service.js';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_kmh: z.number().min(0).max(200).optional(),
});

export function registerRiderRoutes(
  app: FastifyInstance,
  deps: {
    riderService: RiderService;
    requireRole: (...roles: any[]) => (req: any, reply: any) => Promise<void>;
  }
): void {
  const { riderService, requireRole } = deps;

  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS location ping (expected every ~5s; 60s silence = offline)',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
            heading: { type: 'number' },
            speed_kmh: { type: 'number' },
          },
        },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const parsed = locationSchema.safeParse(request.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid location payload', parsed.error.flatten());
      }
      return riderService.recordLocationPing(id, parsed.data, request.user!);
    }
  );

  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: {
        tags: ['Riders', 'Dispatch'],
        summary: 'List active pending dispatch offers for a rider',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const offers = riderService.getOffers(id, request.user!);
      return { offers };
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [requireRole('rider', 'admin')],
      schema: {
        tags: ['Riders', 'Dispatch'],
        summary: 'Atomically accept a dispatch offer (guards against races, capacity overflow, and timeout)',
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: {
            id: { type: 'string' },
            offerId: { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      const { id, offerId } = request.params as { id: string; offerId: string };
      return riderService.acceptOffer(id, offerId, request.user!);
    }
  );
}
