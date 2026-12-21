# 20-Minute AI Video Walkthrough & Q&A Guide

> Prepared for **Naveen** — Tomato Live Round 2 Backend Interview (50% of total score).  
> Rule from brief: *"You must understand every line you ship."*

---

## Part 1: Opening Pitch (0:00 – 1:30)

Keep it crisp, senior, and structured:

> "I built **Tomato Live**, an order dispatch and live tracking backend designed for 50,000 orders/day in a single city. It is structured as a modular TypeScript monolith using Node.js 24 and Fastify, with clear boundaries separating the Order API, an async queue-driven Dispatch Worker, an $O(1)$ spatial grid location store, an SSE realtime gateway, HMAC-verified payment webhooks, and a grounded tool-calling AI support service. My core engineering focus was correctness under concurrency: zero double assignments, strict rider capacity limits, idempotent order and payment handling, and zero hallucinated AI responses — all enforced at both the application and database layers."

---

## Part 2: Minute-by-Minute Code Tour (1:30 – 14:00)

| Time | Section | File to Open | Key Points to Show & Say |
|---|---|---|---|
| **1:30 – 3:30** | Architecture & Entrypoint | `ARCHITECTURE.md`, `src/app.ts` | Walk through Mermaid diagram. Show modular monolith wiring, Swagger/OpenAPI at `/docs`, single consistent error envelope (`formatError`), and sliding-window rate limiter. |
| **3:30 – 5:30** | M2 State Machine & Idempotency | `src/domain/state-machine.ts`, `src/services/order.service.ts` | Point to `ALLOWED_TRANSITIONS`, `ALLOWED_ROLES_FOR_TRANSITION`, payment gate (`PLACED → ACCEPTED` requires `SUCCEEDED`), optimistic lock (`WHERE version = ?`), and `Idempotency-Key` unique partial index + 409 race fallback. |
| **5:30 – 7:30** | M3 Spatial Location Store | `src/infrastructure/location-store.ts`, `src/domain/geo.ts` | Explain 2D spatial grid (`0.02°` ≈ 2.2 km cells) for $O(1)$ writes on 5s GPS pings, `getNeighborGridKeys` bounded search, 60s offline reaping (`reapOffline`), and Haversine + road tortuosity ETA formula. |
| **7:30 – 10:30** | **M4 Dispatch Concurrency (STAR SECTION)** | `src/infrastructure/db.ts`, `src/services/dispatch.worker.ts`, `src/services/rider.service.ts` | Show: (1) HTTP `READY` transition **only enqueues** — never dispatches inline. (2) Worker picks nearest online rider with bonus surge & batching detour check. (3) `acceptOffer()` uses `BEGIN IMMEDIATE` + conditional `UPDATE ... WHERE` + `changes === 1`. (4) **Partial unique indexes** `idx_offers_one_accepted_per_order` and `idx_offers_one_pending_per_order`. (5) 30s timeout expiration rotates to next rider; late accept gets `410 OFFER_EXPIRED`. |
| **10:30 – 11:45** | M5 Live SSE Tracking | `src/infrastructure/sse-hub.ts`, `src/routes/order.routes.ts` | Show `GET /api/orders/:id/track` sending initial `snapshot`, live `status` / `location` / `offer` frames, dynamic ETA updates on every rider ping, and 15s heartbeats. |
| **11:45 – 12:45** | M6 Payment Webhook Security | `src/routes/payment.routes.ts`, `src/services/payment.service.ts` | Show encapsulated raw-body parser (preserving exact wire bytes!), `t=<unix>,v1=<hex>` parsing, timestamp skew replay protection (300s), `crypto.timingSafeEqual`, and `payment_events` PK idempotency. |
| **12:45 – 14:00** | M7 Grounded AI Support & Tests | `src/services/support.service.ts`, `tests/integration/dispatch-races.test.ts` | Show explicit tool calls (`get_order`, `get_rider_location`, `get_order_events`, `classify_delay`), persisted ops delay taxonomy, and zero hallucination on missing order IDs. |

---

## Part 3: Live Demo Commands (14:00 – 16:30)

```bash
# 1. Run test suite (shows unit + contract + race tests passing)
npm test

# 2. Show OpenAPI docs in browser
# http://localhost:3000/docs

# 3. Run the 200-order / 100-rider concurrency simulator
npm run simulate
# Highlight output: double_assigned_orders: 0, over_capacity_riders: 0!
```

---

## Part 4: High-Probability Walkthrough Q&A Bank (16:30 – 20:00)

### Q1 (Guaranteed): *How do you prevent double assignment under parallel dispatch?*
> "I use four layers of defense in depth:
> 1. **Async single-queue dispatch:** When an order turns `READY`, the HTTP handler only enqueues a job; the `DispatchWorker` creates at most one `PENDING` offer per order.
> 2. **Serialized transactions:** `acceptOffer()` runs inside SQLite `BEGIN IMMEDIATE`, serializing writers atomically.
> 3. **Conditional SQL updates:** Each `UPDATE` re-checks its invariant in the `WHERE` clause (`status = 'PENDING' AND expires_at > ?`, `rider_id IS NULL`, `active_order_count < capacity`) and asserts `changes === 1`; otherwise it rolls back.
> 4. **Database partial unique indexes:** `UNIQUE INDEX idx_offers_one_accepted_per_order ON offers(order_id) WHERE status = 'ACCEPTED'` and `CHECK(active_order_count <= capacity)` make it physically impossible for even a buggy future change to double-assign an order or overload a rider.
>
> In PostgreSQL, I would preserve the exact same partial unique indexes and use `SELECT ... FOR UPDATE SKIP LOCKED`."

### Q2 (Guaranteed): *What happens when a rider accepts an offer after the 30-second timeout?*
> "Two things happen cleanly and atomically:
> - Every tick, `DispatchWorker.expireStaleOffers()` marks any `PENDING` offer with `expires_at <= now` as `EXPIRED`, logs `OFFER_EXPIRED` in `order_events`, and immediately re-enqueues the order (excluding previously tried riders) so the **next nearest rider** receives a fresh offer.
> - Even if the worker tick hasn't run yet when the late rider clicks accept at second 30.1, `acceptOffer()` checks `offer.expires_at <= now` inside the transaction AND includes `AND expires_at > ?` in the `UPDATE`. It lazily marks the offer `EXPIRED` and returns **`410 GONE` (`OFFER_EXPIRED`)** — the late rider can never steal an order back from the next rider."

### Q3 (Guaranteed): *How do location writes scale?*
> "At 50,000 orders/day, order API traffic is only ~0.6 req/s average (~8 req/s peak). The real write load is **rider GPS pings**: 2,000 active riders pinging every 5 seconds = **400 writes/sec** (or 10,000 riders = 2,000 writes/sec).
> - Today, my `SpatialGridLocationStore` updates an in-memory map + `0.02°` grid bucket in $O(1)$ time, and `findNearby` scans only the neighboring grid cells instead of full-table scanning all riders.
> - In multi-instance production, I swap the `LocationStore` interface for **Redis GEO** (`GEOADD riders <lng> <lat> <id>` + `GEOSEARCH` + per-rider `SETEX rider:alive:<id> 60 1` TTL keys for automatic offline expiry).
> - We also decouple durability from hot-path ingestion by only persisting DB location snapshots periodically or when a rider moves >50m, keeping PostgreSQL completely insulated from ping storms."

### Q4: *Why did you preserve the raw body for payment webhooks?*
> "HMAC-SHA256 is computed over the exact wire string `<t>.<raw_body>`. If Fastify parses JSON first and we call `JSON.stringify()` later, key order or whitespace differences can break valid signatures. Registering an encapsulated content-type parser on `/api/payments/webhook` preserves the exact bytes. I also enforce a 300-second timestamp tolerance against replay attacks, use `crypto.timingSafeEqual` to avoid timing side-channels, and store `event_id` as the primary key in `payment_events` inside the same transaction that updates `orders.payment_status`."

### Q5: *How does your AI support avoid hallucinating order status?*
> "`POST /api/support/ask` never guesses from prose. It executes explicit, auditable tools (`get_order`, `get_rider_location`, `get_order_events`, `classify_delay`) against live database and spatial store state, returns the complete `tool_calls` trace, and composes the answer strictly from those tool outputs. If an order doesn't exist, it explicitly says it could not be found (`status: null`). Delay reasons are also persisted into `delay_classifications` and aggregated at `GET /api/ops/delays` for operations teams."

### Q6: *Why SSE instead of WebSockets for live tracking?*
> "Customer order tracking is strictly **unidirectional** (server pushing status, GPS coordinates, and ETA to the client). SSE runs over plain HTTP/1.1 or HTTP/2, works seamlessly through CDNs and corporate proxies, has built-in browser reconnection via `EventSource`, and keeps heartbeats trivial (`: heartbeat`). We support both `Authorization: Bearer` headers and `?token=` query params for browser compatibility. If we later added two-way rider-customer chat, I would add a WebSocket gateway alongside SSE."

### Q7: *Why SQLite WAL instead of PostgreSQL/Redis for the live deployment?*
> "For a single-deployable backend evaluated unattended over several weeks, SQLite in WAL mode via Node 24's built-in `node:sqlite` eliminates network hops, avoids free-tier DB cold-starts or expiry before Jan 31, and still gives us full ACID `BEGIN IMMEDIATE` serialization plus partial unique indexes. Every infrastructure boundary (`LocationStore`, `DispatchQueue`, `Database`) is abstracted so upgrading to Redis GEO + BullMQ + PostGIS in a multi-node cluster is a clean adapter swap."
