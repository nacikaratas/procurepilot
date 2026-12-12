import { DomainError } from './errors';

export type PoStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'issued'
  | 'partially_received'
  | 'received'
  | 'cancelled';

const TRANSITIONS: Record<PoStatus, readonly PoStatus[]> = {
  draft: ['pending_approval', 'cancelled'],
  pending_approval: ['approved', 'rejected', 'cancelled'],
  approved: ['issued', 'cancelled'],
  issued: ['partially_received', 'received'],
  partially_received: ['received'],
  rejected: [],
  received: [],
  cancelled: [],
};

export function canTransition(from: PoStatus, to: PoStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: PoStatus, to: PoStatus): void {
  if (!canTransition(from, to)) {
    throw new DomainError('RULE_VIOLATION', `a purchase order cannot go from ${from} to ${to}`, {
      from,
      to,
    });
  }
}

export interface LineProgress {
  orderedQty: number;
  receivedQty: number;
  requiresReceipt: boolean;
}

/** Status after a goods receipt: received when every goods line has arrived in full, else partially received. */
export function statusAfterReceipt(
  lines: readonly LineProgress[],
): 'partially_received' | 'received' {
  const goods = lines.filter((l) => l.requiresReceipt);
  return goods.length > 0 && goods.every((l) => l.receivedQty >= l.orderedQty)
    ? 'received'
    : 'partially_received';
}
