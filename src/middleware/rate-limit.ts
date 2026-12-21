import type { FastifyReply, FastifyRequest } from 'fastify';
import { Errors } from '../domain/errors.js';

/**
 * Bonus: Sliding-window in-memory rate limiter.
 * Applies per-user (if authenticated) or per-IP limits with standard X-RateLimit-* headers.
 * Exempts /api/health, /docs, and /api/payments/webhook so health checks and payment
 * retries are never blocked.
 */
export function createRateLimiter(options: { maxRequests: number; windowMs: number }) {
  const hits = new Map<string, number[]>();
  const { maxRequests, windowMs } = options;

  // Periodically prune expired windows to prevent unbounded memory growth
  const cleanup = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, fresh);
      }
    }
  }, Math.max(30000, windowMs));
  cleanup.unref();

  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const urlPath = request.url.split('?')[0];
    if (
      urlPath === '/api/health' ||
      urlPath === '/api/payments/webhook' ||
      urlPath.startsWith('/docs')
    ) {
      return;
    }

    const now = Date.now();
    const cutoff = now - windowMs;
    const key = request.user?.id ? `u:${request.user.id}` : `ip:${request.ip}`;

    const existing = hits.get(key) ?? [];
    const recent = existing.filter((t) => t > cutoff);

    if (recent.length >= maxRequests) {
      const oldest = recent[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      reply.header('X-RateLimit-Limit', String(maxRequests));
      reply.header('X-RateLimit-Remaining', '0');
      reply.header('Retry-After', String(retryAfterSec));
      throw Errors.tooManyRequests(retryAfterSec);
    }

    recent.push(now);
    hits.set(key, recent);

    reply.header('X-RateLimit-Limit', String(maxRequests));
    reply.header('X-RateLimit-Remaining', String(Math.max(0, maxRequests - recent.length)));
  };
}
