import type { LatLng, OrderStatus } from './types.js';

const EARTH_RADIUS_KM = 6371.0088;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in kilometers.
 */
export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);

  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Spatial grid cell key (~1.1 km resolution at equator per 0.01 deg cell).
 * Used for O(1) location updates and bounded neighborhood lookups in memory.
 */
export const GRID_CELL_DEG = 0.02; // ~2.2 km cells

export function toGridKey(lat: number, lng: number): string {
  const latBucket = Math.floor(lat / GRID_CELL_DEG);
  const lngBucket = Math.floor(lng / GRID_CELL_DEG);
  return `${latBucket}:${lngBucket}`;
}

export function getNeighborGridKeys(lat: number, lng: number, radiusKm: number): string[] {
  // 1 deg latitude ~ 111 km; adjust longitude degrees for latitude cos factor
  const latDelta = Math.ceil(radiusKm / (GRID_CELL_DEG * 111)) + 1;
  const kmPerDegLng = Math.max(111 * Math.cos(toRad(lat)), 10);
  const lngDelta = Math.ceil(radiusKm / (GRID_CELL_DEG * kmPerDegLng)) + 1;

  const centerLat = Math.floor(lat / GRID_CELL_DEG);
  const centerLng = Math.floor(lng / GRID_CELL_DEG);

  const keys: string[] = [];
  for (let dLat = -latDelta; dLat <= latDelta; dLat++) {
    for (let dLng = -lngDelta; dLng <= lngDelta; dLng++) {
      keys.push(`${centerLat + dLat}:${centerLng + dLng}`);
    }
  }
  return keys;
}

/**
 * M5: Realistic ETA calculation in seconds.
 * Models urban scooter speed (avg 22 km/h, ~6.1 m/s), pickup handover buffer,
 * and remaining kitchen prep time when order is not yet picked up.
 */
const AVG_CITY_SPEED_KMH = 22;
const ROAD_TORTUOSITY_FACTOR = 1.28; // real streets vs straight line
const PICKUP_BUFFER_SECONDS = 90;
const PREP_TIME_PLACED_SECONDS = 900; // 15 min avg
const PREP_TIME_ACCEPTED_SECONDS = 600; // 10 min avg

export function estimateEtaSeconds(params: {
  status: OrderStatus;
  pickup: LatLng;
  dropoff: LatLng;
  riderLocation: LatLng | null;
  surgeMultiplier?: number;
}): number {
  const { status, pickup, dropoff, riderLocation, surgeMultiplier = 1.0 } = params;

  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return 0;
  }

  const speedKmh = Math.max(12, AVG_CITY_SPEED_KMH / Math.sqrt(Math.max(1, surgeMultiplier)));
  const kmToSec = (km: number) => Math.round(((km * ROAD_TORTUOSITY_FACTOR) / speedKmh) * 3600);

  const pickupToDropoffSec = kmToSec(haversineKm(pickup, dropoff));

  if (status === 'PICKED_UP') {
    const origin = riderLocation ?? pickup;
    return Math.max(60, kmToSec(haversineKm(origin, dropoff)));
  }

  if (status === 'READY') {
    if (riderLocation) {
      const riderToPickupSec = kmToSec(haversineKm(riderLocation, pickup));
      return Math.max(120, riderToPickupSec + PICKUP_BUFFER_SECONDS + pickupToDropoffSec);
    }
    return Math.max(300, 180 + PICKUP_BUFFER_SECONDS + pickupToDropoffSec);
  }

  if (status === 'ACCEPTED') {
    return PREP_TIME_ACCEPTED_SECONDS + PICKUP_BUFFER_SECONDS + pickupToDropoffSec;
  }

  // PLACED
  return PREP_TIME_PLACED_SECONDS + PICKUP_BUFFER_SECONDS + pickupToDropoffSec;
}

/**
 * Bonus: Compute dynamic surge multiplier based on demand/supply ratio.
 * Returns a multiplier clamped to [1.0, 2.5].
 */
export function computeSurgeMultiplier(readyUnassignedOrders: number, availableOnlineRiders: number): number {
  if (readyUnassignedOrders <= 0) return 1.0;
  const supply = Math.max(1, availableOnlineRiders);
  const ratio = readyUnassignedOrders / supply;

  if (ratio <= 0.8) return 1.0;
  if (ratio <= 1.2) return 1.2;
  if (ratio <= 1.8) return 1.4;
  if (ratio <= 2.5) return 1.75;
  return 2.2;
}
