import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../domain/errors.js';
import type { Database } from '../infrastructure/db.js';
import { hashPassword, signJwt, verifyPassword } from '../middleware/auth.js';

const registerSchema = z.object({
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(6).max(128),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  capacity: z.number().int().positive().max(10).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: {
    db: Database;
    jwtSecret: string;
    jwtExpiresInSeconds: number;
    defaultRiderCapacity: number;
    authenticate: (req: any, reply: any) => Promise<void>;
  }
): void {
  const { db, jwtSecret, jwtExpiresInSeconds, defaultRiderCapacity, authenticate } = deps;

  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a new user (customer, restaurant, rider, or admin)',
        body: {
          type: 'object',
          required: ['name', 'email', 'password', 'role'],
          properties: {
            name: { type: 'string' },
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 6 },
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
            capacity: { type: 'integer', minimum: 1, maximum: 10 },
            lat: { type: 'number' },
            lng: { type: 'number' },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = registerSchema.safeParse(request.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid registration payload', parsed.error.flatten());
      }
      const { name, email, password, role, capacity, lat, lng } = parsed.data;
      const prefix = role === 'customer' ? 'cus' : role === 'restaurant' ? 'res' : role === 'rider' ? 'rid' : 'adm';
      const id = `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const now = Date.now();
      const passwordHash = hashPassword(password);

      try {
        db.withTransaction(() => {
          db.raw
            .prepare(
              `INSERT INTO users (id, role, name, email, password_hash, lat, lng, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(id, role, name, email.toLowerCase(), passwordHash, lat ?? null, lng ?? null, now);

          if (role === 'rider') {
            db.raw
              .prepare(
                `INSERT INTO riders (id, name, capacity, active_order_count, is_online, lat, lng, last_ping_at, updated_at)
                 VALUES (?, ?, ?, 0, 0, ?, ?, NULL, ?)`
              )
              .run(id, name, capacity ?? defaultRiderCapacity, lat ?? null, lng ?? null, now);
          }
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('UNIQUE constraint failed')) {
          throw Errors.conflict('EMAIL_EXISTS', `An account with email '${email}' already exists`);
        }
        throw err;
      }

      const token = signJwt({ id, role, name }, jwtSecret, jwtExpiresInSeconds);
      return reply.status(201).send({
        user: { id, role, name, email: email.toLowerCase() },
        token,
      });
    }
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT access token',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      const parsed = loginSchema.safeParse(request.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid login payload', parsed.error.flatten());
      }

      const row = db.raw
        .prepare('SELECT id, role, name, email, password_hash FROM users WHERE email = ?')
        .get(parsed.data.email.toLowerCase()) as unknown as
        | { id: string; role: 'customer' | 'restaurant' | 'rider' | 'admin'; name: string; email: string; password_hash: string | null }
        | undefined;

      if (!row || !row.password_hash || !verifyPassword(parsed.data.password, row.password_hash)) {
        throw Errors.unauthorized('Invalid email or password');
      }

      const token = signJwt({ id: row.id, role: row.role, name: row.name }, jwtSecret, jwtExpiresInSeconds);
      return {
        user: { id: row.id, role: row.role, name: row.name, email: row.email },
        token,
      };
    }
  );

  app.get(
    '/api/auth/me',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Auth'],
        summary: 'Return the authenticated user profile',
      },
    },
    async (request) => {
      return { user: request.user };
    }
  );
}
