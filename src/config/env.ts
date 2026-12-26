import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DB_PATH: z.string().default('./data/tomato-live.db'),

  JWT_SECRET: z.string().min(8).default('dev-insecure-jwt-secret-change-in-production'),
  JWT_EXPIRES_IN_SECONDS: z.coerce.number().int().positive().default(86400),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_HOOKS: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => v === undefined || v === true || v === 'true' || v === '1'),

  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(8),
  DISPATCH_OFFER_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  DISPATCH_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(250),
  DISPATCH_MAX_RADIUS_EXPAND_KM: z.coerce.number().positive().default(15),
  RIDER_OFFLINE_THRESHOLD_MS: z.coerce.number().int().positive().default(60000),
  RIDER_DEFAULT_CAPACITY: z.coerce.number().int().positive().default(2),
  BATCH_MAX_DETOUR_KM: z.coerce.number().positive().default(2.5),

  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),

  KEEP_ALIVE_URL: z.string().url().optional(),
  KEEP_ALIVE_INTERVAL_MS: z.coerce.number().int().positive().default(600000),

  GEMINI_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(overrides?: Partial<Record<keyof AppConfig, string | number | boolean>>): AppConfig {
  const raw = { ...process.env, ...overrides };
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}
