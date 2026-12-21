import { randomUUID } from 'node:crypto';
import type { Database } from '../infrastructure/db.js';
import { signJwt } from '../middleware/auth.js';

export interface EvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity?: number;
}

export interface EvalActorsOutput {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

/**
 * Exact automated evaluation hook required by Round 2 brief:
 * POST /api/eval/actors
 *   body: {"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}
 *   returns: {"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}
 */
export class EvalService {
  constructor(
    private readonly db: Database,
    private readonly jwtSecret: string,
    private readonly jwtExpiresInSeconds: number,
    private readonly defaultRiderCapacity: number
  ) {}

  public seedActors(input: EvalActorsInput): EvalActorsOutput {
    const now = Date.now();
    const capacity = input.rider_capacity ?? this.defaultRiderCapacity;
    const output: EvalActorsOutput = {
      riders: [],
      restaurants: [],
      customers: [],
    };

    const insertUser = this.db.raw.prepare(
      `INSERT INTO users (id, role, name, lat, lng, created_at) VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insertRider = this.db.raw.prepare(
      `INSERT INTO riders (id, name, capacity, active_order_count, is_online, lat, lng, last_ping_at, updated_at)
       VALUES (?, ?, ?, 0, 0, ?, ?, NULL, ?)`
    );

    this.db.withTransaction(() => {
      for (let i = 0; i < input.riders; i++) {
        const id = `rid_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
        const name = `Eval Rider ${i + 1}`;
        // Slight deterministic jitter around `near` so riders are spread nearby
        const lat = input.near.lat + ((i % 7) - 3) * 0.002;
        const lng = input.near.lng + ((Math.floor(i / 7) % 7) - 3) * 0.002;
        insertUser.run(id, 'rider', name, lat, lng, now);
        insertRider.run(id, name, capacity, lat, lng, now);
        const token = signJwt({ id, role: 'rider', name }, this.jwtSecret, this.jwtExpiresInSeconds);
        output.riders.push({ id, token, capacity });
      }

      for (let i = 0; i < input.restaurants; i++) {
        const id = `res_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
        const name = `Eval Restaurant ${i + 1}`;
        const lat = input.near.lat + ((i % 5) - 2) * 0.0015;
        const lng = input.near.lng + ((Math.floor(i / 5) % 5) - 2) * 0.0015;
        insertUser.run(id, 'restaurant', name, lat, lng, now);
        const token = signJwt({ id, role: 'restaurant', name }, this.jwtSecret, this.jwtExpiresInSeconds);
        output.restaurants.push({ id, token });
      }

      for (let i = 0; i < input.customers; i++) {
        const id = `cus_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
        const name = `Eval Customer ${i + 1}`;
        const lat = input.near.lat + ((i % 5) - 2) * 0.005;
        const lng = input.near.lng + ((Math.floor(i / 5) % 5) - 2) * 0.005;
        insertUser.run(id, 'customer', name, lat, lng, now);
        const token = signJwt({ id, role: 'customer', name }, this.jwtSecret, this.jwtExpiresInSeconds);
        output.customers.push({ id, token });
      }
    });

    return output;
  }
}
