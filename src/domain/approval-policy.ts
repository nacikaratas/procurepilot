import { DomainError } from './errors';
import { Actor } from './rbac';
import { Minor } from './money';

/** One row of the `approval_policy` table: totals below `upToMinor` need `levels` sequential approvals. */
export interface PolicyTier {
  upToMinor: Minor | null;
  levels: number;
}

/** Number of approval tiers (1..n) a PO of this total needs. Mirrors the SQL function required_levels(). */
export function requiredLevels(totalMinor: Minor, policy: readonly PolicyTier[]): number {
  const ordered = [...policy].sort(
    (a, b) => (a.upToMinor ?? Number.POSITIVE_INFINITY) - (b.upToMinor ?? Number.POSITIVE_INFINITY),
  );
  const tier = ordered.find((t) => t.upToMinor === null || totalMinor < t.upToMinor);
  if (!tier) throw new DomainError('RULE_VIOLATION', 'approval policy has no unbounded tier');
  return tier.levels;
}

export interface StepState {
  stepNo: number;
  requiredLevel: number;
  status: 'pending' | 'approved' | 'rejected';
  approverId: string | null;
}

/** Why `actor` may not decide the next step of this PO, or null if they may. Mirrors the SQL trigger. */
export function whyCannotDecide(
  actor: Actor,
  steps: readonly StepState[],
  po: { requestedBy: string; createdBy: string | null; status: string },
): string | null {
  if (po.status !== 'pending_approval') return 'the purchase order is not awaiting approval';
  const next = [...steps].sort((a, b) => a.stepNo - b.stepNo).find((s) => s.status === 'pending');
  if (!next) return 'there is no pending approval step';
  if (actor.role !== 'approver' || actor.approvalLevel < next.requiredLevel) {
    return `step ${next.stepNo} needs an approver of tier ${next.requiredLevel} or higher`;
  }
  if (actor.id === po.requestedBy || actor.id === po.createdBy) {
    return 'segregation of duties: the requester or buyer cannot approve their own order';
  }
  if (steps.some((s) => s.approverId === actor.id)) {
    return 'segregation of duties: you already decided another step of this order';
  }
  return null;
}
