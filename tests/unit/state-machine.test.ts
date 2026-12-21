import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { assertValidTransition, isLegalTransition } from '../../src/domain/state-machine.js';

describe('Order state machine (M2)', () => {
  it('allows the legal happy path PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED', () => {
    expect(isLegalTransition('PLACED', 'ACCEPTED')).toBe(true);
    expect(isLegalTransition('ACCEPTED', 'READY')).toBe(true);
    expect(isLegalTransition('READY', 'PICKED_UP')).toBe(true);
    expect(isLegalTransition('PICKED_UP', 'DELIVERED')).toBe(true);
  });

  it('rejects skipping states and exiting terminal states', () => {
    expect(isLegalTransition('PLACED', 'DELIVERED')).toBe(false);
    expect(isLegalTransition('PLACED', 'READY')).toBe(false);
    expect(isLegalTransition('DELIVERED', 'CANCELLED')).toBe(false);
    expect(isLegalTransition('CANCELLED', 'ACCEPTED')).toBe(false);
  });

  it('blocks PLACED -> ACCEPTED before payment succeeds (M6 payment gate)', () => {
    expect(() =>
      assertValidTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        actorRole: 'restaurant',
        paymentStatus: 'PENDING',
        assignedRiderId: null,
        actorId: 'res_1',
      })
    ).toThrow(AppError);

    expect(() =>
      assertValidTransition({
        from: 'PLACED',
        to: 'ACCEPTED',
        actorRole: 'restaurant',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: null,
        actorId: 'res_1',
      })
    ).not.toThrow();
  });

  it('enforces role permissions and assigned rider ownership', () => {
    expect(() =>
      assertValidTransition({
        from: 'READY',
        to: 'PICKED_UP',
        actorRole: 'customer',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: 'rid_1',
        actorId: 'cus_1',
      })
    ).toThrow(AppError);

    expect(() =>
      assertValidTransition({
        from: 'READY',
        to: 'PICKED_UP',
        actorRole: 'rider',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: 'rid_1',
        actorId: 'rid_2',
      })
    ).toThrow(AppError);

    expect(() =>
      assertValidTransition({
        from: 'READY',
        to: 'PICKED_UP',
        actorRole: 'rider',
        paymentStatus: 'SUCCEEDED',
        assignedRiderId: 'rid_1',
        actorId: 'rid_1',
      })
    ).not.toThrow();
  });
});
