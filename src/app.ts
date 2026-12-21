import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig, type AppConfig } from './config/env.js';
import { AppError, formatError } from './domain/errors.js';
import { Database } from './infrastructure/db.js';
import { SpatialGridLocationStore } from './infrastructure/location-store.js';
import { DispatchQueue } from './infrastructure/queue.js';
import { SseHub } from './infrastructure/sse-hub.js';
import { createAuthGuards } from './middleware/auth.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerEvalRoutes } from './routes/eval.routes.js';
import { registerOpsRoutes } from './routes/ops.routes.js';
import { registerOrderRoutes } from './routes/order.routes.js';
import { registerPaymentRoutes } from './routes/payment.routes.js';
import { registerRiderRoutes } from './routes/rider.routes.js';
import { registerSupportRoutes } from './routes/support.routes.js';
import { DispatchWorker } from './services/dispatch.worker.js';
import { EvalService } from './services/eval.service.js';
import { OrderService } from './services/order.service.js';
import { PaymentService } from './services/payment.service.js';
import { RiderService } from './services/rider.service.js';
import { SupportService } from './services/support.service.js';

export interface TomatoApp {
  app: FastifyInstance;
  config: AppConfig;
  db: Database;
  locationStore: SpatialGridLocationStore;
  dispatchQueue: DispatchQueue;
  dispatchWorker: DispatchWorker;
  sseHub: SseHub;
  orderService: OrderService;
  riderService: RiderService;
  paymentService: PaymentService;
  supportService: SupportService;
  evalService: EvalService;
  close: () => Promise<void>;
}

export async function buildApp(configOverrides?: Partial<Record<keyof AppConfig, string | number | boolean>>): Promise<TomatoApp> {
  const config = loadConfig(configOverrides);

  const app = Fastify({
    logger: config.NODE_ENV === 'test' ? false : { level: config.LOG_LEVEL },
    trustProxy: true,
  });

  // Core infrastructure
  const db = new Database(config.DB_PATH);
  const locationStore = new SpatialGridLocationStore(config.RIDER_OFFLINE_THRESHOLD_MS);
  const dispatchQueue = new DispatchQueue();
  const sseHub = new SseHub(15000);

  // Domain services
  const orderService = new OrderService(db, locationStore, dispatchQueue, sseHub);
  const riderService = new RiderService(db, locationStore, orderService, sseHub);
  const paymentService = new PaymentService(
    db,
    orderService,
    sseHub,
    config.PAYMENT_WEBHOOK_SECRET,
    config.WEBHOOK_TOLERANCE_SECONDS
  );
  const dispatchWorker = new DispatchWorker(
    db,
    locationStore,
    dispatchQueue,
    orderService,
    sseHub,
    config
  );
  const supportService = new SupportService(db, orderService, locationStore);
  const evalService = new EvalService(
    db,
    config.JWT_SECRET,
    config.JWT_EXPIRES_IN_SECONDS,
    config.RIDER_DEFAULT_CAPACITY
  );

  // Auth & Rate limiting
  const { authenticate, requireRole } = createAuthGuards(config.JWT_SECRET);
  const rateLimiter = createRateLimiter({
    maxRequests: config.RATE_LIMIT_MAX_REQUESTS,
    windowMs: config.RATE_LIMIT_WINDOW_MS,
  });

  // Plugins
  await app.register(cors, { origin: true, credentials: true });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live — Order Dispatch & Live Tracking API',
        description:
          'High-concurrency backend for order state machines, idempotent order creation, spatial rider tracking, async dispatch with atomic concurrency guards, HMAC-signed payment webhooks, SSE live tracking, and grounded tool-calling AI support.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      security: [{ bearerAuth: [] }],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  // Allow empty body with Content-Type: application/json (common in automated test clients on POST .../accept)
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    req.rawBody = raw;
    if (raw.trim() === '') {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // Global sliding-window rate limiter (Bonus)
  app.addHook('onRequest', rateLimiter);

  // M1: One consistent error envelope for all errors
  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof AppError) {
      return reply
        .status(error.statusCode)
        .send(formatError(error.code, error.message, request.id, error.details));
    }

    const fastifyErr = error as { statusCode?: number; validation?: unknown; message?: string; code?: string };
    if (fastifyErr?.validation) {
      return reply
        .status(400)
        .send(formatError('VALIDATION_ERROR', fastifyErr.message ?? 'Request validation failed', request.id, fastifyErr.validation));
    }

    const statusCode = fastifyErr?.statusCode && fastifyErr.statusCode >= 400 ? fastifyErr.statusCode : 500;
    const message = statusCode >= 500 ? 'Internal server error' : (fastifyErr?.message ?? 'Request failed');
    if (statusCode >= 500) {
      request.log.error(error);
    }
    return reply
      .status(statusCode)
      .send(formatError(fastifyErr?.code ?? 'INTERNAL_ERROR', message, request.id));
  });

  app.setNotFoundHandler((request, reply) => {
    return reply
      .status(404)
      .send(formatError('NOT_FOUND', `Route ${request.method} ${request.url} not found`, request.id));
  });

  // Friendly root landing page / API directory
  app.get('/', { schema: { hide: true } }, async () => ({
    name: 'Tomato Live Backend API',
    status: 'ok',
    docs: '/docs',
    health: '/api/health',
    metrics: '/api/ops/metrics',
    eval_hooks_enabled: config.ENABLE_EVAL_HOOKS,
  }));

  // Register route modules
  registerOpsRoutes(app, { db, locationStore, dispatchQueue, dispatchWorker, sseHub, supportService });
  registerAuthRoutes(app, {
    db,
    jwtSecret: config.JWT_SECRET,
    jwtExpiresInSeconds: config.JWT_EXPIRES_IN_SECONDS,
    defaultRiderCapacity: config.RIDER_DEFAULT_CAPACITY,
    authenticate,
  });
  registerOrderRoutes(app, { orderService, locationStore, sseHub, authenticate, requireRole });
  registerRiderRoutes(app, { riderService, requireRole });
  registerPaymentRoutes(app, { paymentService });
  registerSupportRoutes(app, { supportService });
  registerEvalRoutes(app, { evalService, enabled: config.ENABLE_EVAL_HOOKS });

  // Start background services
  sseHub.start();
  dispatchWorker.start();

  const close = async () => {
    dispatchWorker.stop();
    sseHub.stop();
    await app.close();
    db.close();
  };

  return {
    app,
    config,
    db,
    locationStore,
    dispatchQueue,
    dispatchWorker,
    sseHub,
    orderService,
    riderService,
    paymentService,
    supportService,
    evalService,
    close,
  };
}
