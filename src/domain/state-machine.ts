import { Errors } from './errors.js';
import type { OrderStatus, PaymentStatus, Role } from './types.js';

/**
 * M2: Explicit Order State Machine
 *
 * Happy path:
 *   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 *
 * Cancellation rules:
 *   - Customer can cancel while PLACED or ACCEPTED (before food is READY).
 *   - Restaurant can cancel while PLACED or ACCEPTED.
 *   - Admin can cancel at any non-terminal state (PLACED, ACCEPTED, READY, PICKED_UP).
 *   - DELIVERED and CANCELLED are terminal states — no outgoing transitions.
 *
 * Payment gate:
 *   - PLACED -> ACCEPTED is ONLY allowed when payment_status === 'SUCCEEDED'.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

const ALLOWED_ROLES_FOR_TRANSITION: Readonly<Record<string, readonly Role[]>> = {
  'PLACED->ACCEPTED': ['restaurant', 'admin'],
  'ACCEPTED->READY': ['restaurant', 'admin'],
  'READY->PICKED_UP': ['rider', 'admin'],
  'PICKED_UP->DELIVERED': ['rider', 'admin'],
  'PLACED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'READY->CANCELLED': ['admin'],
  'PICKED_UP->CANCELLED': ['admin'],
};

export function isLegalTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

export function assertValidTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  actorRole: Role;
  paymentStatus: PaymentStatus;
  assignedRiderId: string | null;
  actorId: string;
}): void {
  const { from, to, actorRole, paymentStatus, assignedRiderId, actorId } = params;

  if (from === to) {
    throw Errors.invalidTransition(from, to, `Order is already in status ${from}`);
  }

  if (!isLegalTransition(from, to)) {
    throw Errors.invalidTransition(
      from,
      to,
      `Illegal transition from ${from} to ${to}. Allowed: [${ALLOWED_TRANSITIONS[from].join(', ') || 'none'}]`
    );
  }

  const key = `${from}->${to}`;
  const allowedRoles = ALLOWED_ROLES_FOR_TRANSITION[key] ?? [];
  if (!allowedRoles.includes(actorRole)) {
    throw Errors.forbidden(
      `Role '${actorRole}' cannot transition order from ${from} to ${to}. Allowed roles: [${allowedRoles.join(', ')}]`
    );
  }

  // M6: Payment gate — never accept an order before payment succeeds
  if (from === 'PLACED' && to === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
    throw Errors.conflict(
      'PAYMENT_REQUIRED',
      `Cannot accept order before payment succeeds (current payment_status: ${paymentStatus})`
    );
  }

  // Only the assigned rider (or admin) can mark PICKED_UP / DELIVERED
  if ((to === 'PICKED_UP' || to === 'DELIVERED') && actorRole === 'rider') {
    if (!assignedRiderId || assignedRiderId !== actorId) {
      throw Errors.forbidden('Only the assigned rider can mark this order as ' + to);
    }
  }
}

export function getAllowedNextStatuses(from: OrderStatus): readonly OrderStatus[] {
  return ALLOWED_TRANSITIONS[from];
}
