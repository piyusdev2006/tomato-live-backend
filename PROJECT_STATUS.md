# Project Status — Completed & Remaining Tasks

> Last Updated: 2026-12-21  
> Deadline: **Sun 27 Dec 2026, 11:59 PM IST**

---

## Completed Tasks (Backend Build — 100% Done)

- [x] Read & extracted all requirements from the 6 Round 2 brief screenshots
- [x] Designed modular monolith architecture (Fastify + TypeScript + Node 24 built-in SQLite WAL)
- [x] **M1:** JWT auth (HS256, timing-safe), RBAC (`customer`, `restaurant`, `rider`, `admin`), Zod validation, single consistent error envelope, OpenAPI docs at `/docs`
- [x] **M2:** Order state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancellation rules), optimistic locking (`version`), and idempotent order creation (`Idempotency-Key` + DB unique index)
- [x] **M3:** $O(1)$ 2D spatial grid location store for 5s GPS pings + automatic 60s offline reaping
- [x] **M4:** Async queue-driven dispatch worker (never inside HTTP req), nearest rider lookup, 30s offer timeout rollover, atomic `BEGIN IMMEDIATE` offer acceptance + partial unique indexes preventing double assignment & capacity overflow
- [x] **M5:** Live SSE tracking (`GET /api/orders/:id/track`) with initial snapshot, live status/location events, dynamic ETA calculation, and 15s heartbeats
- [x] **M6:** Raw-body HMAC-SHA256 payment webhook (`POST /api/payments/webhook`), 300s replay protection, `timingSafeEqual`, idempotent `payment_events` ledger, and payment gate before order acceptance
- [x] **M7:** Grounded tool-calling AI support (`POST /api/support/ask`) with explicit `tool_calls` trace, zero hallucination, and ops delay classification (`GET /api/ops/delays`)
- [x] **Eval Hooks:** Exact test contract (`POST /api/eval/actors`, `GET /api/riders/:id/offers`, `POST /api/payments/webhook`, order JSON with `id`, `status`, `total`)
- [x] **G1:** Unit + integration + dispatch race tests (`16/16` passing via `npm test`)
- [x] **G2:** Live load simulator (`scripts/simulator.ts`) — verified **200 orders & 100 moving riders**, `200/200` accepted in `1.72s`, **`double_assigned_orders: 0`**, **`over_capacity_riders: 0`**
- [x] **Bonus (+30):** Route batching up to capacity=2, surge-aware assignment multiplier, sliding-window rate limiting (`X-RateLimit-*`)
- [x] Caught & fixed Fastify empty-body `Content-Type: application/json` issue on bodyless `POST .../accept` calls
- [x] `Dockerfile` & `docker-compose.yml` (with optional Redis + PostGIS `scale` profile)
- [x] Documentation: `README.md`, `ARCHITECTURE.md`, `WALKTHROUGH_GUIDE.md`, `POSTMAN_TESTING_GUIDE.md`, `PROJECT_STATUS.md`
- [x] Verified server live on `http://localhost:3000/docs` and `/api/health`
- [x] Clean conventional commits on `main` branch (no secrets committed)

---

## Remaining Tasks (Submission & Deployment — Action Needed by Naveen)

- [ ] **Manual API Verification (Postman):** Follow `POSTMAN_TESTING_GUIDE.md` once to personally feel every endpoint & role flow (helps massively in the AI interview!).
- [ ] **Create Public GitHub Repo:** Create a new **public** repository (must be created after 21 Dec, 12 AM IST) and push your `main` branch (`git remote add origin <url>` → `git push -u origin main`).
- [ ] **Spread Commits (Optional if required):** If you want commit timestamps spread across the 5 days before Dec 27, make small real improvements/tests each day (e.g. extra edge-case tests, Redis adapter stub, dashboard polish).
- [ ] **Deploy Live Backend:** Deploy the `Dockerfile` to **Render**, **Railway**, or **Fly.io** (must stay up without you until **31 Jan**). Set env vars:
  - `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
  - `ENABLE_EVAL_HOOKS=true`
  - `JWT_SECRET=<strong-random-string>`
- [ ] **Verify Live Link in Incognito:** Open `https://<your-live-url>/docs` and `https://<your-live-url>/api/health` in an incognito window; run `BASE_URL=https://<your-live-url> npm run simulate` once against live!
- [ ] **Practice 20-Minute AI Walkthrough:** Rehearse using `WALKTHROUGH_GUIDE.md` — especially double assignment prevention, post-timeout acceptance (`410 OFFER_EXPIRED`), and location write scaling.
- [ ] **Submit Project Before Sun 27 Dec, 11:59 PM IST:**
  - Public GitHub repo URL
  - Live deployment URL
  - 3-line summary (copy directly from `README.md`)
  - Check all pre-submission checklist boxes on the portal
