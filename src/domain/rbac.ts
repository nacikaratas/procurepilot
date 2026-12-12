import { DomainError } from './errors';

export type Role = 'requester' | 'buyer' | 'approver' | 'receiver' | 'ap_clerk';

export interface Actor {
  id: string;
  name: string;
  role: Role;
  approvalLevel: number;
}

export type Action =
  | 'requisition.create'
  | 'rfq.create'
  | 'quote.record'
  | 'agent.run'
  | 'po.create'
  | 'po.submit'
  | 'po.approve'
  | 'po.issue'
  | 'po.cancel'
  | 'receipt.create'
  | 'invoice.register'
  | 'invoice.resolve'
  | 'tolerance.update';

const ALLOWED: Record<Action, readonly Role[]> = {
  'requisition.create': ['requester', 'buyer'],
  'rfq.create': ['buyer'],
  'quote.record': ['buyer'],
  'agent.run': ['buyer'],
  'po.create': ['buyer'],
  'po.submit': ['buyer'],
  'po.approve': ['approver'],
  'po.issue': ['buyer'],
  'po.cancel': ['buyer'],
  'receipt.create': ['receiver'],
  'invoice.register': ['ap_clerk'],
  'invoice.resolve': ['ap_clerk'],
  'tolerance.update': ['ap_clerk'],
};

export function can(actor: Actor, action: Action): boolean {
  return ALLOWED[action].includes(actor.role);
}

export function assertCan(actor: Actor, action: Action): void {
  if (!can(actor, action)) {
    throw new DomainError('FORBIDDEN', `${actor.name} (${actor.role}) may not perform ${action}`, {
      action,
      allowedRoles: ALLOWED[action],
    });
  }
}
