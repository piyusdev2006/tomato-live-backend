export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'DECLINED' | 'CANCELLED';

export type DelayReason =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDERS_AVAILABLE'
  | 'RIDER_OFFER_TIMEOUT'
  | 'RIDER_EN_ROUTE_DELAY'
  | 'HIGH_DEMAND_SURGE'
  | 'CANCELLED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface AuthUser {
  id: string;
  role: Role;
  name: string;
  email?: string;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  idempotency_key: string | null;
  surge_multiplier: number;
  batched_with_order_id: string | null;
  version: number;
  eta_seconds: number | null;
  cancel_reason: string | null;
  created_at: number;
  updated_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
}

export interface RiderRecord {
  id: string;
  name: string;
  capacity: number;
  active_order_count: number;
  is_online: boolean;
  lat: number | null;
  lng: number | null;
  last_ping_at: number | null;
  updated_at: number;
}

export interface OfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number;
  expires_at: number;
  created_at: number;
  responded_at: number | null;
}

export interface OrderEventRecord {
  id: number;
  order_id: string;
  event_type: string;
  actor_id: string | null;
  actor_role: string | null;
  payload: Record<string, unknown>;
  created_at: number;
}
