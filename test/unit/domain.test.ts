import { DomainError } from '../../src/domain/errors';
import {
  PolicyTier,
  requiredLevels,
  StepState,
  whyCannotDecide,
} from '../../src/domain/approval-policy';
import { Actor, assertCan, can } from '../../src/domain/rbac';
import {
  assertTransition,
  canTransition,
  PoStatus,
  statusAfterReceipt,
} from '../../src/domain/po-state';
import { formatMinor } from '../../src/domain/money';

const POLICY: PolicyTier[] = [
  { upToMinor: 100_000, levels: 1 },
  { upToMinor: 1_000_000, levels: 2 },
  { upToMinor: 5_000_000, levels: 3 },
  { upToMinor: null, levels: 4 },
];

const actor = (role: Actor['role'], approvalLevel = 0, id: string = role): Actor => ({
  id,
  name: id,
  role,
  approvalLevel,
});

describe('approval policy', () => {
  it.each([
    [1, 1],
    [99_999, 1],
    [100_000, 2], // the boundary belongs to the next tier
    [999_999, 2],
    [1_000_000, 3],
    [4_999_999, 3],
    [5_000_000, 4],
    [900_000_000, 4],
  ])('a PO of %i minor units needs %i approval tier(s)', (total, levels) => {
    expect(requiredLevels(total, POLICY)).toBe(levels);
  });

  it('does not depend on the order the tiers are listed in', () => {
    expect(requiredLevels(200_000, [...POLICY].reverse())).toBe(2);
  });

  it('refuses a policy without an unbounded tier', () => {
    expect(() => requiredLevels(10, [{ upToMinor: 5, levels: 1 }])).toThrow(DomainError);
  });
});

describe('who may decide the next step', () => {
  const po = { requestedBy: 'req', createdBy: 'buyer', status: 'pending_approval' };
  const steps = (...s: [StepState['status'], string | null][]): StepState[] =>
    s.map(([status, approverId], i) => ({
      stepNo: i + 1,
      requiredLevel: i + 1,
      status,
      approverId,
    }));

  it('lets a tier-1 approver decide step 1', () => {
    expect(
      whyCannotDecide(actor('approver', 1, 'a1'), steps(['pending', null], ['pending', null]), po),
    ).toBeNull();
  });
  it('needs the tier of the next pending step, not just any approver', () => {
    const s = steps(['approved', 'a1'], ['pending', null]);
    expect(whyCannotDecide(actor('approver', 1, 'a2'), s, po)).toMatch(/tier 2/);
    expect(whyCannotDecide(actor('approver', 3, 'a3'), s, po)).toBeNull(); // a higher tier may cover a lower step
  });
  it('forbids the requester and the buyer (segregation of duties)', () => {
    const s = steps(['pending', null]);
    expect(whyCannotDecide(actor('approver', 4, 'req'), s, po)).toMatch(/segregation/);
    expect(whyCannotDecide(actor('approver', 4, 'buyer'), s, po)).toMatch(/segregation/);
  });
  it('forbids deciding two steps of the same order', () => {
    const s = steps(['approved', 'a2'], ['pending', null]);
    expect(whyCannotDecide(actor('approver', 4, 'a2'), s, po)).toMatch(/already decided/);
  });
  it('refuses when the PO is not awaiting approval or nothing is pending', () => {
    expect(
      whyCannotDecide(actor('approver', 4), steps(['pending', null]), { ...po, status: 'draft' }),
    ).toMatch(/not awaiting/);
    expect(whyCannotDecide(actor('approver', 4), steps(['approved', 'x']), po)).toMatch(
      /no pending/,
    );
  });
  it('refuses non-approvers whatever their level field says', () => {
    expect(whyCannotDecide(actor('buyer', 4), steps(['pending', null]), po)).toMatch(/tier 1/);
  });
});

describe('role based access', () => {
  it('maps every action to its roles', () => {
    expect(can(actor('buyer'), 'po.submit')).toBe(true);
    expect(can(actor('approver', 1), 'po.submit')).toBe(false);
    expect(can(actor('receiver'), 'receipt.create')).toBe(true);
    expect(can(actor('buyer'), 'receipt.create')).toBe(false);
    expect(can(actor('ap_clerk'), 'invoice.resolve')).toBe(true);
    expect(can(actor('requester'), 'po.approve')).toBe(false);
  });
  it('throws a FORBIDDEN domain error that names the allowed roles', () => {
    try {
      assertCan(actor('requester'), 'po.issue');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(DomainError);
      expect((e as DomainError).code).toBe('FORBIDDEN');
      expect((e as DomainError).details).toMatchObject({ allowedRoles: ['buyer'] });
    }
  });
});

describe('purchase order state machine', () => {
  const ALL: PoStatus[] = [
    'draft',
    'pending_approval',
    'approved',
    'rejected',
    'issued',
    'partially_received',
    'received',
    'cancelled',
  ];
  it('only allows the documented transitions', () => {
    const allowed = ALL.flatMap((a) =>
      ALL.filter((b) => canTransition(a, b)).map((b) => `${a}>${b}`),
    ).sort();
    expect(allowed).toEqual(
      [
        'draft>pending_approval',
        'draft>cancelled',
        'pending_approval>approved',
        'pending_approval>rejected',
        'pending_approval>cancelled',
        'approved>issued',
        'approved>cancelled',
        'issued>partially_received',
        'issued>received',
        'partially_received>received',
      ].sort(),
    );
  });
  it('cannot skip approval', () => {
    expect(canTransition('draft', 'issued')).toBe(false);
    expect(() => assertTransition('pending_approval', 'issued')).toThrow(/cannot go from/);
  });
  it('terminal states have no exits', () => {
    for (const s of ['rejected', 'received', 'cancelled'] as const) {
      expect(ALL.some((to) => canTransition(s, to))).toBe(false);
    }
  });
  it('is received only when every goods line arrived in full', () => {
    expect(statusAfterReceipt([{ orderedQty: 10, receivedQty: 10, requiresReceipt: true }])).toBe(
      'received',
    );
    expect(statusAfterReceipt([{ orderedQty: 10, receivedQty: 6, requiresReceipt: true }])).toBe(
      'partially_received',
    );
    expect(
      statusAfterReceipt([
        { orderedQty: 10, receivedQty: 10, requiresReceipt: true },
        { orderedQty: 1, receivedQty: 0, requiresReceipt: false }, // a service never blocks completion
      ]),
    ).toBe('received');
    expect(statusAfterReceipt([{ orderedQty: 1, receivedQty: 0, requiresReceipt: false }])).toBe(
      'partially_received',
    );
  });
});

describe('money formatting', () => {
  it('formats minor units without floating point', () => {
    expect(formatMinor(123_456_789, 'EUR')).toBe('1,234,567.89 EUR');
    expect(formatMinor(5)).toBe('0.05 EUR');
    expect(formatMinor(-250)).toBe('-2.50 EUR');
  });
});
