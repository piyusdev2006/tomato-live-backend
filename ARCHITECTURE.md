# Architecture — Tomato Live Backend

This document explains the system topology, concurrency guarantees, data model, and engineering trade-offs behind **Tomato Live**.

---

## 1. High-Level Architecture

Tomato Live is structured as a **clean modular monolith** — one deployable container with strict module boundaries designed so each infrastructure adapter (`LocationStore`, `DispatchQueue`, `Database`) can be swapped for Redis GEO, BullMQ, and PostGIS without touching domain logic.

```mermaid
flowchart LR
    C["Customer / App"] -->|REST + JWT| API["Fastify Order API"]
    R["Restaurant"] -->|REST + JWT| API
    D["Rider (5s GPS ping)"] -->|POST /location| API
    P["Payment Provider"] -->|HMAC Webhook| API
    C -->|SSE /orders/:id/track| SSE["SSE Hub (Pub/Sub)"]

    API -->|Idempotent Writes / Tx| DB[("SQLite WAL\n(BEGIN IMMEDIATE)")]
    API -->|O(1) Grid Upsert| GEO["Spatial Grid\nLocationStore"]
    API -->|Enqueue Job| Q["Async Dispatch Queue"]

    Q -->|Dequeue Async| W["Dispatch Worker"]
    GEO -->|Nearest Riders| W
    W -->|Atomic Offer Create| DB
    W -->|Publish Events| SSE
    SSE -->|Live Location + ETA| C

    API -->|Tool Calls| AI["Grounded AI Support\n(No Hallucination)"]
    AI -->|Read Order / Events| DB
    AI -->|Read Live GPS| GEO
```

---

## 2. Order State Machine (M2 + M6)

```mermaid
stateDiagram-v2
    [*] --> PLACED: POST /api/orders (Idempotency-Key)
    PLACED --> ACCEPTED: payment_status == SUCCEEDED (restaurant/admin)
    PLACED --> CANCELLED: customer / restaurant / admin
    ACCEPTED --> READY: restaurant / admin (enqueues dispatch)
    ACCEPTED --> CANCELLED: customer / restaurant / admin
    READY --> PICKED_UP: assigned rider / admin
    READY --> CANCELLED: admin
    PICKED_UP --> DELIVERED: assigned rider / admin
    PICKED_UP --> CANCELLED: admin
    DELIVERED --> [*]
    CANCELLED --> [*]
```

Every transition validates:
1. Legal graph edge (`isLegalTransition`).
2. Actor role (`customer`, `restaurant`, `rider`, `admin`).
3. Resource ownership (restaurant owns order, customer owns order, rider is assigned rider).
4. Payment gate (`PLACED → ACCEPTED` strictly requires `payment_status === 'SUCCEEDED'`).
5. Optimistic concurrency (`WHERE id = ? AND version = ?`).

---

## 3. Dispatch & Offer Acceptance Sequence (M4)

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Order API
    participant Q as DispatchQueue
    participant W as DispatchWorker
    participant GEO as SpatialGrid
    participant DB as SQLite (WAL)
    participant D as Rider
    participant SSE as SSE Hub

    R->>API: POST /api/orders/:id/status {status: READY}
    API->>DB: UPDATE status=READY (Tx)
    API->>Q: enqueue({orderId, reason: ORDER_READY})
    API-->>R: 200 OK (returns immediately!)

    Q->>W: async job notification
    W->>GEO: findNearby(pickup, radiusKm)
    GEO-->>W: sorted online riders
    W->>DB: INSERT offers (PENDING, expires_at = +30s)
    W->>SSE: publish(event: offer)

    alt Accepted within 30s
        D->>API: POST /riders/:id/offers/:offerId/accept
        API->>DB: BEGIN IMMEDIATE
        API->>DB: UPDATE offers SET status=ACCEPTED WHERE status=PENDING AND expires_at > now
        API->>DB: UPDATE orders SET rider_id=? WHERE rider_id IS NULL
        API->>DB: UPDATE riders SET active_order_count+=1 WHERE active_order_count < capacity
        API->>DB: COMMIT
        API->>SSE: publish(event: status)
        API-->>D: 200 OK
    else Timeout (> 30s)
        W->>DB: UPDATE offers SET status=EXPIRED WHERE expires_at <= now
        W->>Q: re-enqueue({orderId, attempt: 2, reason: OFFER_EXPIRED})
        Note over D,API: Late accept returns 410 OFFER_EXPIRED
    end
```

---

## 4. Defense-in-Depth Concurrency Guarantees

How we make **double assignment** and **capacity overflow** mathematically impossible:

1. **Application check:** `acceptOffer` verifies `offer.status === 'PENDING'`, `offer.expires_at > now`, `order.rider_id === null`, and `rider.active_order_count < rider.capacity`.
2. **Serialized atomic transaction:** Wrapped in `BEGIN IMMEDIATE` so concurrent writers execute strictly one at a time.
3. **Conditional SQL updates:** Every `UPDATE` repeats the precondition in its `WHERE` clause and asserts `res.changes === 1` — if any fails, the entire transaction rolls back.
4. **Hard database constraints:**
   - `UNIQUE INDEX idx_offers_one_accepted_per_order ON offers(order_id) WHERE status = 'ACCEPTED'`
   - `UNIQUE INDEX idx_offers_one_pending_per_order ON offers(order_id) WHERE status = 'PENDING'`
   - `CHECK(active_order_count <= capacity)` on `riders`
   - `UNIQUE INDEX idx_orders_idempotency_key ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL`
   - `PRIMARY KEY (event_id)` on `payment_events`

---

## 5. Data Model

| Table | Purpose | Key Constraints / Indexes |
|---|---|---|
| `users` | Auth identities across 4 roles | `PRIMARY KEY (id)`, `UNIQUE (email)` |
| `riders` | Dispatchable fleet state & capacity | `CHECK (active_order_count <= capacity)` |
| `orders` | Order aggregate, coords, ETA, surge | Partial `UNIQUE (idempotency_key)`, indexes on `status`, `rider_id`, `customer_id`, `restaurant_id` |
| `offers` | 30-second dispatch offers | Partial `UNIQUE (order_id) WHERE status='ACCEPTED'`, partial `UNIQUE (order_id) WHERE status='PENDING'` |
| `payment_events` | Webhook replay & idempotency ledger | `PRIMARY KEY (event_id)` |
| `order_events` | Append-only audit log for AI & ops | `INDEX (order_id, id)` |
| `delay_classifications` | Ops delay reason analytics (M7) | `INDEX (order_id)`, `INDEX (reason)` |

---

## 6. Key Engineering Trade-Offs

| Decision | Choice Made | Why (vs Alternative) | Horizontal Scale Path |
|---|---|---|---|
| **Database** | Built-in `node:sqlite` (WAL) | Zero external dependency, zero network latency, single-deployable stability for evaluation until Jan 31, rock-solid ACID `BEGIN IMMEDIATE` transactions. | Swap to **PostgreSQL 16 + PostGIS** with `SELECT ... FOR UPDATE SKIP LOCKED` and the exact same partial unique indexes. |
| **Location Store** | In-memory 2D Spatial Grid (`0.02°` cells) | $O(1)$ writes for high-frequency 5s rider pings without DB write amplification; bounded neighborhood search. | Swap `LocationStore` interface to **Redis GEO** (`GEOADD`, `GEOSEARCH`, 60s TTL keys for automatic offline expiry). |
| **Dispatch Queue** | In-process `DispatchQueue` + async worker | Decouples dispatch from HTTP request path immediately with zero broker setup. | Swap to **BullMQ (Redis Streams)** or **SQS** with visibility timeout matching the 30s offer window. |
| **Live Tracking** | **Server-Sent Events (SSE)** | Unidirectional server→client updates fit order tracking perfectly; works over standard HTTP/2, native browser reconnect, proxy-friendly with heartbeats. | Add **Redis Pub/Sub** fan-out across stateless API replicas. |
| **Payment Security** | Encapsulated raw-body JSON parser | Fastify's default JSON parser discards raw whitespace; preserving raw bytes ensures HMAC-SHA256 matches the exact signed payload. | Same exact logic + secret rotation (`v1` key list). |
| **AI Support** | Deterministic tool-calling engine | Zero hallucination guarantee — answers always reflect real `get_order`, `get_rider_location`, and `get_order_events` outputs, fast and deterministic under automated tests. | Layer an LLM summarizer (Gemini) strictly constrained to tool JSON outputs with citation checks. |

---

## 7. Scaling Math: 50,000 Orders/Day in One City

- **Orders:** `50,000 / 86,400 ≈ 0.58 req/s` average, ~`5–8 orders/s` peak dinner rush.
- **Rider Location Pings:** Assume 2,000 active riders pinging every 5s → **`400 pings/sec`**.
  - On Redis GEO / Spatial Grid in memory, 400 writes/sec uses <1% CPU and <1 MB RAM.
  - DB persistence can be batched/debounced (e.g., write snapshot every 30s or on significant displacement >50m).
- **SSE Connections:** Assume 5,000 concurrent tracking customers → ~10–20 MB RAM on Node.js event loop, horizontally scaled behind Redis Pub/Sub.
