# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency backend service for **Tomato Live** (50,000 orders/day scale target): idempotent order lifecycle management, spatial rider location ingestion, asynchronous queue-driven dispatch with atomic race safety, real-time SSE tracking with live ETA, HMAC-signed payment webhooks, and grounded tool-calling AI support.

> **Interactive OpenAPI Docs:** `GET /docs` (Swagger UI) & `GET /docs/json` (OpenAPI 3.0.3 spec)  
> **Health Check:** `GET /api/health`  
> **Live Ops Metrics & Invariants:** `GET /api/ops/metrics`

---

## Quick Start (Local)

```bash
# 1. Install dependencies (Node.js >= 22.5, built-in node:sqlite)
npm install

# 2. Configure environment
cp .env.example .env

# 3. Start development server with hot reload
npm run dev

# 4. Run full unit + integration + dispatch race test suite
npm test

# 5. Typecheck & build production bundle
npm run typecheck && npm run build && npm start

# 6. Run the 200-order / 100-rider load simulator (against a running server)
npm run simulate
```

### Docker (Single Deployable Container)

```bash
docker compose up --build
```

Optional horizontal-scale reference services (Redis + PostGIS):

```bash
docker compose --profile scale up -d
```

---

## Environment Variables (`.env.example`)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | Bind address |
| `DB_PATH` | `./data/tomato-live.db` | SQLite WAL file (`:memory:` for tests) |
| `JWT_SECRET` | dev secret | HS256 signing key (set strong random secret in prod) |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 webhook signing secret |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Max allowed signature timestamp skew (replay protection) |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` for automated evaluation |
| `DISPATCH_RADIUS_KM` | `8` | Initial nearest-rider search radius |
| `DISPATCH_OFFER_TIMEOUT_MS` | `30000` | Offer acceptance timeout before rotating to next rider |
| `RIDER_OFFLINE_THRESHOLD_MS` | `60000` | Silence duration before marking rider offline |
| `RIDER_DEFAULT_CAPACITY` | `2` | Default max concurrent orders per rider |
| `BATCH_MAX_DETOUR_KM` | `2.5` | Max detour allowed for route batching |
| `RATE_LIMIT_MAX_REQUESTS` | `600` | Sliding-window max requests per window |

---

## Required API Contract

All errors follow one consistent envelope:

```json
{
  "error": {
    "code": "INVALID_STATE_TRANSITION",
    "message": "Illegal transition from PLACED to DELIVERED",
    "details": { "from": "PLACED", "to": "DELIVERED" },
    "request_id": "req-1"
  }
}
```

### Core Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Obtain JWT Bearer token |
| `GET` | `/api/auth/me` | JWT | Current user profile |
| `POST` | `/api/orders` | `customer`, `admin` | Create order (idempotent via `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | Owner / Assigned / `admin` | Fetch order (`id`, `status`, `total`, `eta_seconds`, `rider_id`) |
| `POST` | `/api/orders/:id/status` | Role-guarded JWT | Legal state transition (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, `CANCELLED`) |
| `GET` | `/api/orders/:id/track` | Owner / Assigned / `admin` | Live **SSE** stream (`snapshot`, `status`, `offer`, `location` events with updated ETA) |
| `POST` | `/api/riders/:id/location` | `rider`, `admin` | High-frequency GPS ping ingestion (5s cadence; 60s silence → offline) |
| `GET` | `/api/riders/:id/offers` | `rider`, `admin` | Active pending offers: `{"offers": [{"offer_id", "order_id"}]}` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider`, `admin` | Atomic offer acceptance (guards races, capacity & 30s timeout) |
| `POST` | `/api/payments/webhook` | HMAC `X-Signature` | Signed webhook (`t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw>")>`) |
| `POST` | `/api/support/ask` | Public | Grounded tool-calling AI support + ops delay classification |
| `POST` | `/api/eval/actors` | Env-flagged | Automated test hook seeding riders, restaurants, customers + JWTs |
| `GET` | `/api/health` | Public | Liveness/readiness probe |
| `GET` | `/api/ops/metrics` | Public | Live order counts, queue depth, surge, invariant checks |
| `GET` | `/api/ops/delays` | Public | Aggregated delay reason classifications for ops |

### SSE Live Tracking Usage

Connect with either an `Authorization: Bearer <jwt>` header or `?token=<jwt>` query param (for browser `EventSource`):

```bash
curl -N "http://localhost:3000/api/orders/ord_xxx/track?token=<customer_jwt>"
```

Emits:
- `event: snapshot` — initial order state, rider location, and ETA on connect
- `event: status` — payment updates, status transitions, rider assignment
- `event: offer` — dispatch offer sent to a rider
- `event: location` — live rider GPS updates with recalculated `eta_seconds`

---

## Test Logins & Actor Seeding

Use the evaluation hook to mint fresh test actors and JWTs instantly:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
```

Or register via `POST /api/auth/register` with any role (`customer`, `restaurant`, `rider`, `admin`).

---

## Feature Status Matrix

| Req | Feature | Status | Implementation |
|---|---|---|---|
| **M1** | Auth & RBAC (JWT), validation, consistent errors, `/docs` | Complete | `src/middleware/auth.ts`, `src/domain/errors.ts`, `src/app.ts` |
| **M2** | Order state machine + cancellation rules + idempotent creation | Complete | `src/domain/state-machine.ts`, `src/services/order.service.ts` |
| **M3** | Efficient rider location store + 60s offline detection | Complete | `src/infrastructure/location-store.ts` (2D spatial grid) |
| **M4** | Async queue dispatch, nearest rider, 30s timeout rotation, race safety | Complete | `src/infrastructure/queue.ts`, `src/services/dispatch.worker.ts`, `src/services/rider.service.ts` |
| **M5** | Live SSE tracking with dynamically updating ETA | Complete | `src/infrastructure/sse-hub.ts`, `src/routes/order.routes.ts` |
| **M6** | HMAC-SHA256 signed webhook, replay protection, idempotency, payment gate | Complete | `src/services/payment.service.ts`, `src/routes/payment.routes.ts` |
| **M7** | Grounded tool-calling AI support (`POST /api/support/ask`) + delay ops analytics | Complete | `src/services/support.service.ts`, `src/routes/ops.routes.ts` |
| **G1** | Integration tests for dispatch races, capacity, timeouts, offline reaping | Complete | `tests/integration/dispatch-races.test.ts` |
| **G2** | Simulator script (200 orders, 100 moving riders) | Complete | `scripts/simulator.ts` |
| **Bonus** | Route batching (capacity=2) with detour cap | Complete | `src/services/dispatch.worker.ts` |
| **Bonus** | Surge-aware assignment multiplier | Complete | `src/domain/geo.ts`, `src/services/dispatch.worker.ts` |
| **Bonus** | Sliding-window rate limiting with `X-RateLimit-*` headers | Complete | `src/middleware/rate-limit.ts` |

---

## Submission Summary (3 Lines)

> Built **Tomato Live**, a modular TypeScript/Fastify backend using Node 24's built-in SQLite (WAL) with `BEGIN IMMEDIATE` transactions, partial unique indexes, an $O(1)$ spatial grid location store, an async queue-driven dispatch worker, raw-body HMAC-SHA256 payment webhooks, SSE live tracking with dynamic ETA, and grounded tool-calling AI support. Zero double assignments and strict rider capacity are enforced at both application and DB layers, verified by race tests and a 200-order/100-rider simulator. Next, I would swap the in-memory queue/grid/SQLite adapters for BullMQ, Redis GEO, and PostGIS for multi-instance horizontal scale.

---

## AI Usage Log

- **Tools used:** Gemini / Antigravity assistant for scaffolding, boilerplate route wiring, documentation drafting, and test case generation.
- **Human ownership & review:** Architecture design (modular monolith, DB-level partial unique indexes, `BEGIN IMMEDIATE` concurrency strategy, raw-body HMAC parsing, tool-calling grounding contract), edge-case review (late acceptance after 30s timeout, concurrent idempotency races, offline reaping), and full end-to-end verification.
