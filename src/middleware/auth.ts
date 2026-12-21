import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Errors } from '../domain/errors.js';
import type { AuthUser, Role } from '../domain/types.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
    rawBody?: string;
  }
}

interface JwtPayload {
  sub: string;
  role: Role;
  name: string;
  iat: number;
  exp: number;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

/**
 * Zero-dependency HS256 JWT signing using Node's native crypto module
 * with timing-safe signature verification.
 */
export function signJwt(
  user: Pick<AuthUser, 'id' | 'role' | 'name'>,
  secret: string,
  expiresInSeconds = 86400
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: user.id,
      role: user.role,
      name: user.name,
      iat: now,
      exp: now + expiresInSeconds,
    } satisfies JwtPayload)
  );

  const signingInput = `${header}.${payload}`;
  const sig = base64UrlEncode(createHmac('sha256', secret).update(signingInput).digest());
  return `${signingInput}.${sig}`;
}

export function verifyJwt(token: string, secret: string): AuthUser {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw Errors.unauthorized('Malformed JWT token');
  }
  const [header, payload, signature] = parts;
  const signingInput = `${header}.${payload}`;
  const expectedSig = base64UrlEncode(createHmac('sha256', secret).update(signingInput).digest());

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    throw Errors.unauthorized('Invalid JWT signature');
  }

  let parsed: JwtPayload;
  try {
    parsed = JSON.parse(base64UrlDecode(payload)) as JwtPayload;
  } catch {
    throw Errors.unauthorized('Invalid JWT payload');
  }

  const now = Math.floor(Date.now() / 1000);
  if (!parsed.exp || parsed.exp < now) {
    throw Errors.unauthorized('JWT token has expired');
  }
  if (!parsed.sub || !parsed.role) {
    throw Errors.unauthorized('JWT missing required claims');
  }

  return {
    id: parsed.sub,
    role: parsed.role,
    name: parsed.name ?? parsed.sub,
  };
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, hash] = storedHash.split(':');
  if (!salt || !hash) return false;
  const derived = scryptSync(password, salt, 32);
  const stored = Buffer.from(hash, 'hex');
  if (derived.length !== stored.length) return false;
  return timingSafeEqual(derived, stored);
}

export function extractBearerToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  // Allow token query param for browser EventSource (SSE cannot set custom headers)
  const query = request.query as Record<string, unknown> | undefined;
  if (query && typeof query.token === 'string' && query.token.length > 0) {
    return query.token;
  }
  return null;
}

export function createAuthGuards(jwtSecret: string) {
  const authenticate = async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const token = extractBearerToken(request);
    if (!token) {
      throw Errors.unauthorized('Missing Bearer token in Authorization header');
    }
    request.user = verifyJwt(token, jwtSecret);
  };

  const requireRole =
    (...allowedRoles: Role[]) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      if (!request.user) {
        await authenticate(request, reply);
      }
      if (!request.user || !allowedRoles.includes(request.user.role)) {
        throw Errors.forbidden(
          `Role '${request.user?.role ?? 'unknown'}' is not authorized for this resource`
        );
      }
    };

  return { authenticate, requireRole };
}
