import { getNeighborGridKeys, haversineKm, toGridKey } from '../domain/geo.js';
import type { LatLng } from '../domain/types.js';

export interface RiderLocationEntry {
  riderId: string;
  lat: number;
  lng: number;
  gridKey: string;
  lastPingAt: number;
  heading?: number;
  speedKmh?: number;
}

export interface NearbyRider {
  riderId: string;
  lat: number;
  lng: number;
  distanceKm: number;
  lastPingAt: number;
}

/**
 * M3: Abstraction matching Redis GEO (GEOADD / GEOSEARCH / ZREM).
 *
 * Default implementation uses an in-memory 2D spatial grid index (~2.2 km cells)
 * giving O(1) location writes and bounded neighborhood reads for high-frequency
 * 5-second rider pings without hammering the primary relational database on every ping.
 *
 * In multi-instance production behind a load balancer, swap this for a
 * RedisLocationStore using GEOADD + GEOSEARCH + per-rider TTL keys (60s EX).
 */
export interface LocationStore {
  upsert(riderId: string, lat: number, lng: number, now?: number, meta?: { heading?: number; speedKmh?: number }): RiderLocationEntry;
  get(riderId: string): RiderLocationEntry | null;
  findNearby(origin: LatLng, radiusKm: number, now?: number): NearbyRider[];
  remove(riderId: string): boolean;
  reapOffline(now?: number): string[];
  onlineCount(now?: number): number;
  getAllOnline(now?: number): RiderLocationEntry[];
}

export class SpatialGridLocationStore implements LocationStore {
  private readonly riders = new Map<string, RiderLocationEntry>();
  private readonly grid = new Map<string, Set<string>>();
  private readonly offlineThresholdMs: number;

  constructor(offlineThresholdMs: number) {
    this.offlineThresholdMs = offlineThresholdMs;
  }

  public upsert(
    riderId: string,
    lat: number,
    lng: number,
    now = Date.now(),
    meta?: { heading?: number; speedKmh?: number }
  ): RiderLocationEntry {
    const gridKey = toGridKey(lat, lng);
    const existing = this.riders.get(riderId);

    if (existing && existing.gridKey !== gridKey) {
      const oldBucket = this.grid.get(existing.gridKey);
      if (oldBucket) {
        oldBucket.delete(riderId);
        if (oldBucket.size === 0) {
          this.grid.delete(existing.gridKey);
        }
      }
    }

    let bucket = this.grid.get(gridKey);
    if (!bucket) {
      bucket = new Set<string>();
      this.grid.set(gridKey, bucket);
    }
    bucket.add(riderId);

    const entry: RiderLocationEntry = {
      riderId,
      lat,
      lng,
      gridKey,
      lastPingAt: now,
      heading: meta?.heading,
      speedKmh: meta?.speedKmh,
    };
    this.riders.set(riderId, entry);
    return entry;
  }

  public get(riderId: string, now = Date.now()): RiderLocationEntry | null {
    const entry = this.riders.get(riderId);
    if (!entry) return null;
    if (now - entry.lastPingAt > this.offlineThresholdMs) {
      return null;
    }
    return entry;
  }

  public findNearby(origin: LatLng, radiusKm: number, now = Date.now()): NearbyRider[] {
    const neighborKeys = getNeighborGridKeys(origin.lat, origin.lng, radiusKm);
    const results: NearbyRider[] = [];

    for (const key of neighborKeys) {
      const bucket = this.grid.get(key);
      if (!bucket) continue;

      for (const riderId of bucket) {
        const entry = this.riders.get(riderId);
        if (!entry) continue;
        if (now - entry.lastPingAt > this.offlineThresholdMs) continue;

        const distanceKm = haversineKm(origin, { lat: entry.lat, lng: entry.lng });
        if (distanceKm <= radiusKm) {
          results.push({
            riderId: entry.riderId,
            lat: entry.lat,
            lng: entry.lng,
            distanceKm,
            lastPingAt: entry.lastPingAt,
          });
        }
      }
    }

    results.sort((a, b) => a.distanceKm - b.distanceKm);
    return results;
  }

  public remove(riderId: string): boolean {
    const existing = this.riders.get(riderId);
    if (!existing) return false;
    this.riders.delete(riderId);
    const bucket = this.grid.get(existing.gridKey);
    if (bucket) {
      bucket.delete(riderId);
      if (bucket.size === 0) {
        this.grid.delete(existing.gridKey);
      }
    }
    return true;
  }

  public reapOffline(now = Date.now()): string[] {
    const evicted: string[] = [];
    for (const [riderId, entry] of this.riders) {
      if (now - entry.lastPingAt > this.offlineThresholdMs) {
        this.remove(riderId);
        evicted.push(riderId);
      }
    }
    return evicted;
  }

  public onlineCount(now = Date.now()): number {
    let count = 0;
    for (const entry of this.riders.values()) {
      if (now - entry.lastPingAt <= this.offlineThresholdMs) {
        count++;
      }
    }
    return count;
  }

  public getAllOnline(now = Date.now()): RiderLocationEntry[] {
    const list: RiderLocationEntry[] = [];
    for (const entry of this.riders.values()) {
      if (now - entry.lastPingAt <= this.offlineThresholdMs) {
        list.push(entry);
      }
    }
    return list;
  }
}
