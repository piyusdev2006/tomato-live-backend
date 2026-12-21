# Postman Testing Guide — Tomato Live Backend

> **Base URL (Local):** `http://localhost:3000`  
> **Base URL (Live):** `https://<your-deployed-url>`  
> **OpenAPI Spec (Import directly into Postman):** `http://localhost:3000/docs/json`

---

## Step 0: Seed Test Actors (Sabse Pehle Ye Run Karein)

Ye ek request aapko `riders`, `restaurants`, aur `customers` ke **real IDs aur JWT tokens** de degi.

### `POST /api/eval/actors`
- **Role:** Public (env-flagged via `ENABLE_EVAL_HOOKS=true`)
- **Headers:** `Content-Type: application/json`
- **Body:**
```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 12.9716, "lng": 77.5946 },
  "rider_capacity": 2
}
```
- **Expected Output (`201 Created`):**
```json
{
  "riders": [
    { "id": "rid_xxxxxxxxxx", "token": "<RIDER_1_TOKEN>", "capacity": 2 },
    { "id": "rid_yyyyyyyyyy", "token": "<RIDER_2_TOKEN>", "capacity": 2 }
  ],
  "restaurants": [
    { "id": "res_xxxxxxxxxx", "token": "<RESTAURANT_TOKEN>" }
  ],
  "customers": [
    { "id": "cus_xxxxxxxxxx", "token": "<CUSTOMER_TOKEN>" }
  ]
}
```

> Postman Variables me save kar lein: `base_url`, `customer_token`, `restaurant_token`, `restaurant_id`, `rider_token`, `rider_id`, `order_id`, `offer_id`, `admin_token`.

---

## 1. Public Endpoints (Bina Token Ke)

### 1.1 Health Check — `GET /api/health`
- **Headers:** None
- **Expected Output (`200 OK`):**
```json
{
  "status": "ok",
  "service": "tomato-live-backend",
  "uptime_seconds": 42,
  "timestamp": "2026-12-21T13:00:00.000Z",
  "online_riders": 0,
  "queue_depth": 0,
  "sse_subscribers": 0
}
```

### 1.2 Root Info — `GET /`
- **Expected Output (`200 OK`):**
```json
{
  "name": "Tomato Live Backend API",
  "status": "ok",
  "docs": "/docs",
  "health": "/api/health",
  "metrics": "/api/ops/metrics",
  "eval_hooks_enabled": true
}
```

### 1.3 OpenAPI JSON — `GET /docs/json`
- **Expected Output (`200 OK`):** Complete OpenAPI 3.0.3 spec (Postman → Import → Link me paste kar sakte hain).

### 1.4 Ops Metrics & Invariants — `GET /api/ops/metrics`
- **Expected Output (`200 OK`):**
```json
{
  "orders_by_status": { "READY": 1 },
  "online_riders": 1,
  "dispatch_queue_depth": 0,
  "sse_subscribers": 0,
  "worker": {
    "jobs_processed": 1,
    "offers_created": 1,
    "offers_expired": 0,
    "riders_reaped_offline": 0,
    "current_surge_multiplier": 1,
    "last_tick_at": 1797858000000
  },
  "invariants": {
    "double_assigned_orders": 0,
    "over_capacity_riders": 0
  }
}
```

### 1.5 Delay Classifications Summary — `GET /api/ops/delays`
- **Expected Output (`200 OK`):**
```json
{
  "delays": [
    { "reason": "NO_RIDERS_AVAILABLE", "count": 1, "high_severity": 1 }
  ]
}
```

---

## 2. Auth Endpoints (All Roles)

### 2.1 Register — `POST /api/auth/register`
- **Role:** Public (`role`: `customer` | `restaurant` | `rider` | `admin`)
- **Headers:** `Content-Type: application/json`
- **Body (Admin Example):**
```json
{
  "name": "Ops Admin",
  "email": "admin@tomato.dev",
  "password": "password123",
  "role": "admin"
}
```
- **Expected Output (`201 Created`):**
```json
{
  "user": {
    "id": "adm_xxxxxxxxxx",
    "role": "admin",
    "name": "Ops Admin",
    "email": "admin@tomato.dev"
  },
  "token": "<ADMIN_TOKEN>"
}
```
- **Duplicate Email Error (`409 Conflict`):**
```json
{
  "error": {
    "code": "EMAIL_EXISTS",
    "message": "An account with email 'admin@tomato.dev' already exists",
    "request_id": "req-1"
  }
}
```

### 2.2 Login — `POST /api/auth/login`
- **Headers:** `Content-Type: application/json`
- **Body:**
```json
{
  "email": "admin@tomato.dev",
  "password": "password123"
}
```
- **Expected Output (`200 OK`):** Same `{ "user": {...}, "token": "..." }` structure.
- **Wrong Password (`401 Unauthorized`):** `error.code = "UNAUTHORIZED"`.

### 2.3 Current User Profile — `GET /api/auth/me`
- **Headers:** `Authorization: Bearer <ANY_ROLE_TOKEN>`
- **Expected Output (`200 OK`):**
```json
{
  "user": { "id": "adm_xxxxxxxxxx", "role": "admin", "name": "Ops Admin" }
}
```

---

## 3. Customer Role Endpoints (`Authorization: Bearer <CUSTOMER_TOKEN>`)

### 3.1 Create Order (Idempotent) — `POST /api/orders`
- **Headers:**
  - `Authorization: Bearer <CUSTOMER_TOKEN>`
  - `Content-Type: application/json`
  - `Idempotency-Key: postman-order-001`
- **Body:**
```json
{
  "restaurant_id": "<RESTAURANT_ID>",
  "items": [
    { "name": "Masala Dosa", "quantity": 2, "price": 120 },
    { "name": "Filter Coffee", "quantity": 1, "price": 60 }
  ],
  "pickup": { "lat": 12.9716, "lng": 77.5946 },
  "dropoff": { "lat": 12.9850, "lng": 77.6100 }
}
```
- **Expected Output (1st call — `201 Created`):**
```json
{
  "id": "ord_xxxxxxxxxxxx",
  "customer_id": "cus_xxxxxxxxxx",
  "restaurant_id": "res_xxxxxxxxxx",
  "rider_id": null,
  "status": "PLACED",
  "payment_status": "PENDING",
  "items": [
    { "name": "Masala Dosa", "quantity": 2, "price": 120 },
    { "name": "Filter Coffee", "quantity": 1, "price": 60 }
  ],
  "total": 300,
  "surge_multiplier": 1,
  "version": 1,
  "eta_seconds": 1468
}
```
- **Expected Output (2nd call with SAME `Idempotency-Key` — `200 OK`):**
  - Header: `X-Idempotent-Replay: true`
  - Same `id` returned — **NO duplicate order created!**

### 3.2 Get Order — `GET /api/orders/:id`
- **Headers:** `Authorization: Bearer <CUSTOMER_TOKEN>`
- **Expected Output (`200 OK`):** Full Order JSON including `id`, `status`, `total`, `payment_status`, `rider_id`, `eta_seconds`.

### 3.3 Live Tracking SSE Stream — `GET /api/orders/:id/track`
- **Headers:** `Authorization: Bearer <CUSTOMER_TOKEN>` (ya query param `?token=<CUSTOMER_TOKEN>`)
- **Expected Output (`200 OK`, `Content-Type: text/event-stream`):**
```text
event: snapshot
data: {"order_id":"ord_xxx","event":"snapshot","timestamp":"...","status":"READY","payment_status":"SUCCEEDED","rider_id":"rid_xxx","eta_seconds":620,"surge_multiplier":1,"rider_location":{"lat":12.972,"lng":77.595}}

event: location
data: {"order_id":"ord_xxx","event":"location","rider_id":"rid_xxx","lat":12.975,"lng":77.598,"eta_seconds":540}
```

### 3.4 Cancel Order (Before READY) — `POST /api/orders/:id/status`
- **Headers:** `Authorization: Bearer <CUSTOMER_TOKEN>`, `Content-Type: application/json`
- **Body:** `{ "status": "CANCELLED", "reason": "Changed my mind" }`
- **Expected Output (`200 OK`):** Order JSON with `"status": "CANCELLED"`.
- **If Customer tries `ACCEPTED` / `READY` / `DELIVERED` (`403 Forbidden`):** `error.code = "FORBIDDEN"`.

---

## 4. Payment Webhook (Mock Provider — HMAC-SHA256)

> **Secret on deployment & local default:** `whsec_aiopen_r2_test`  
> **Header format:** `X-Signature: t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw_body>")>`

### 4.1 Generate Signature in Postman (Pre-request Script tab)
Paste this in Postman's **Pre-request Script** tab for `POST /api/payments/webhook`:
```javascript
const secret = "whsec_aiopen_r2_test";
const t = Math.floor(Date.now() / 1000);
const rawBody = pm.request.body.raw;
const sig = CryptoJS.HmacSHA256(`${t}.${rawBody}`, secret).toString(CryptoJS.enc.Hex);
pm.request.headers.upsert({ key: "X-Signature", value: `t=${t},v1=${sig}` });
```

### 4.2 Send Signed Payment Webhook — `POST /api/payments/webhook`
- **Headers:** `Content-Type: application/json`, `X-Signature: t=...,v1=...`
- **Body:**
```json
{
  "id": "evt_pay_001",
  "type": "payment.succeeded",
  "data": {
    "order_id": "<ORDER_ID>",
    "amount": 300
  }
}
```
- **Expected Output (1st call — `200 OK`):**
```json
{
  "received": true,
  "idempotent_replay": false,
  "event_id": "evt_pay_001",
  "order_id": "ord_xxxxxxxxxxxx",
  "payment_status": "SUCCEEDED"
}
```
- **Expected Output (Replay same `id` — `200 OK`):** `"idempotent_replay": true` (no double charge/transition).
- **Expected Output (Forged or Expired >300s signature — `401 Unauthorized`):** `error.code = "UNAUTHORIZED"`.

---

## 5. Restaurant Role Endpoints (`Authorization: Bearer <RESTAURANT_TOKEN>`)

### 5.1 Accept Order (Payment Gate!) — `POST /api/orders/:id/status`
- **Body:** `{ "status": "ACCEPTED" }`
- **Expected Output BEFORE payment (`409 Conflict`):**
```json
{
  "error": {
    "code": "PAYMENT_REQUIRED",
    "message": "Cannot accept order before payment succeeds (current payment_status: PENDING)",
    "request_id": "req-2"
  }
}
```
- **Expected Output AFTER payment (`200 OK`):** Order JSON with `"status": "ACCEPTED"`.

### 5.2 Mark Order READY (Triggers Async Dispatch!) — `POST /api/orders/:id/status`
- **Body:** `{ "status": "READY" }`
- **Expected Output (`200 OK`):** Order JSON with `"status": "READY"`. Background `DispatchWorker` immediately picks the nearest online rider and creates a 30s offer.

### 5.3 Illegal Jump Test — `POST /api/orders/:id/status`
- **Body:** `{ "status": "DELIVERED" }` (while `PLACED`)
- **Expected Output (`409 Conflict`):** `error.code = "INVALID_STATE_TRANSITION"`.

---

## 6. Rider Role Endpoints (`Authorization: Bearer <RIDER_TOKEN>`)

### 6.1 Send GPS Location Ping (Every ~5s) — `POST /api/riders/:id/location`
- **Headers:** `Authorization: Bearer <RIDER_TOKEN>`, `Content-Type: application/json`
- **Body:**
```json
{
  "lat": 12.9720,
  "lng": 77.5950,
  "heading": 90,
  "speed_kmh": 24
}
```
- **Expected Output (`200 OK`):**
```json
{
  "rider_id": "rid_xxxxxxxxxx",
  "lat": 12.972,
  "lng": 77.595,
  "is_online": true,
  "recorded_at": "2026-12-21T13:05:00.000Z",
  "updated_orders": 0
}
```
> 60 seconds tak koi ping na aaye to rider automatically **offline** ho jata hai.

### 6.2 Check Pending Offers — `GET /api/riders/:id/offers`
- **Headers:** `Authorization: Bearer <RIDER_TOKEN>`
- **Expected Output (`200 OK`):**
```json
{
  "offers": [
    {
      "offer_id": "off_xxxxxxxxxxxx",
      "order_id": "ord_xxxxxxxxxxxx",
      "distance_km": 0.062,
      "expires_at": 1797858330000
    }
  ]
}
```

### 6.3 Accept Offer (Atomic) — `POST /api/riders/:id/offers/:offerId/accept`
- **Headers:** `Authorization: Bearer <RIDER_TOKEN>` (body ki zaroorat nahi!)
- **Expected Output (`200 OK`):**
```json
{
  "accepted": true,
  "offer_id": "off_xxxxxxxxxxxx",
  "order_id": "ord_xxxxxxxxxxxx",
  "rider_id": "rid_xxxxxxxxxx",
  "eta_seconds": 598
}
```
- **After 30s timeout (`410 Gone`):** `error.code = "OFFER_EXPIRED"`.
- **If another rider already accepted / wrong rider (`403 Forbidden` or `409 Conflict`).**

### 6.4 Mark Order PICKED_UP — `POST /api/orders/:id/status`
- **Body:** `{ "status": "PICKED_UP" }`
- **Expected Output (`200 OK`):** Order JSON with `"status": "PICKED_UP"` and updated `eta_seconds`.

### 6.5 Mark Order DELIVERED — `POST /api/orders/:id/status`
- **Body:** `{ "status": "DELIVERED" }`
- **Expected Output (`200 OK`):** Order JSON with `"status": "DELIVERED"`, `"eta_seconds": 0`. Rider capacity automatically frees up!

---

## 7. Admin Role Endpoints (`Authorization: Bearer <ADMIN_TOKEN>`)

Admin kisi bhi order ko read (`GET /api/orders/:id`), kisi bhi valid next status par transition (`POST /api/orders/:id/status`), **even `READY` ya `PICKED_UP` stage par cancel**, aur kisi bhi rider ke offers/locations access kar sakta hai.

- Example: `POST /api/orders/:id/status` with `{ "status": "CANCELLED", "reason": "Ops intervention" }` → **`200 OK`**.

---

## 8. AI Support Endpoint (Public — Grounded Tool Calling)

### 8.1 Ask "Where is my order?" / "Why is it late?" — `POST /api/support/ask`
- **Headers:** `Content-Type: application/json`
- **Body:**
```json
{
  "order_id": "<ORDER_ID>",
  "question": "Where is my order and why is it late?"
}
```
- **Expected Output (`200 OK`):**
```json
{
  "order_id": "ord_xxxxxxxxxxxx",
  "answer": "Order ord_xxxxxxxxxxxx is currently READY (payment: SUCCEEDED). Assigned rider rid_xxxxxxxxxx is online at (12.9720, 77.5950), approximately 2.18 km from your drop-off. Estimated time remaining: ~10 min (598s). Order is progressing normally in status READY.",
  "grounded": true,
  "status": "READY",
  "eta_seconds": 598,
  "delay_classification": {
    "reason": "ON_TIME",
    "severity": "LOW",
    "summary": "Order is progressing normally in status READY."
  },
  "tool_calls": [
    { "tool": "get_order", "args": { "order_id": "ord_..." }, "result": { "found": true, "..." : "..." } },
    { "tool": "get_rider_location", "args": { "rider_id": "rid_..." }, "result": { "online": true, "..." : "..." } },
    { "tool": "get_order_events", "args": { "order_id": "ord_..." }, "result": { "count": 5, "recent_events": [] } },
    { "tool": "classify_delay", "args": { "order_id": "ord_..." }, "result": { "reason": "ON_TIME", "severity": "LOW" } }
  ]
}
```

### 8.2 Non-Existent Order (No Hallucination Test)
- **Body:** `{ "order_id": "ord_fake_999", "question": "Where is my order?" }`
- **Expected Output (`200 OK`):** `"status": null`, `"grounded": true`, `"answer": "I checked our order database and could not find order 'ord_fake_999'. Please verify your order ID."`.

---

## Quick End-to-End Postman Test Order

1. `POST /api/eval/actors` → save IDs & tokens
2. `POST /api/riders/:id/location` (Rider 1) → rider online
3. `POST /api/orders` (Customer + `Idempotency-Key`) → save `order_id`
4. `POST /api/orders` (repeat same key) → verify `200` + `X-Idempotent-Replay: true`
5. `POST /api/orders/:id/status` `ACCEPTED` (Restaurant) → verify `409 PAYMENT_REQUIRED`
6. `POST /api/payments/webhook` (with HMAC Pre-request script) → `SUCCEEDED`
7. `POST /api/payments/webhook` (repeat same `id`) → verify `idempotent_replay: true`
8. `POST /api/orders/:id/status` `ACCEPTED` → `READY` (Restaurant)
9. `GET /api/riders/:id/offers` (Rider 1) → save `offer_id`
10. `POST /api/riders/:id/offers/:offerId/accept` (Rider 1) → `200 accepted: true`
11. `POST /api/support/ask` → grounded answer + `tool_calls`
12. `POST /api/orders/:id/status` `PICKED_UP` → `DELIVERED` (Rider 1)
13. `GET /api/ops/metrics` → verify `double_assigned_orders: 0` & `over_capacity_riders: 0`
