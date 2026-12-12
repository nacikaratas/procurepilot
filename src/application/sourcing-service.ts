import { DomainError } from '../domain/errors';
import { Minor } from '../domain/money';
import { Actor, assertCan } from '../domain/rbac';
import { quoteTotal, Scorecard, scoreQuotes } from '../domain/scoring';
import { Clock, Repo, RequisitionView, RfqDetail, UnitOfWork } from './ports';

export interface RequisitionInput {
  department: string;
  justification: string;
  lines: { description: string; quantity: number; estUnitPriceMinor: Minor }[];
}

export interface QuoteInput {
  supplierId: string;
  leadTimeDays: number;
  paymentTermsDays: number;
  validUntil: string;
  notes: string;
  prices: { requisitionLineId: string; unitPriceMinor: Minor }[];
}

/** Scores the quotes of an RFQ with the supplier history held in the database. Pure given the repo and the date. */
export async function computeScorecard(
  repo: Repo,
  rfq: RfqDetail,
  today: string,
): Promise<Scorecard> {
  const history = await repo.supplierHistory(rfq.quotes.map((q) => q.supplierId));
  return scoreQuotes(
    rfq.lines,
    rfq.quotes.map((q) => ({
      supplierId: q.supplierId,
      supplierName: q.supplierName,
      supplierActive: q.supplierActive,
      leadTimeDays: q.leadTimeDays,
      paymentTermsDays: q.paymentTermsDays,
      validUntil: q.validUntil,
      prices: q.prices,
    })),
    history,
    today,
  );
}

export class SourcingService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  async createRequisition(actor: Actor, input: RequisitionInput): Promise<RequisitionView> {
    assertCan(actor, 'requisition.create');
    return this.uow.run(async (repo) => {
      const id = await repo.createRequisition({ requestedBy: actor.id, ...input });
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'requisition.created',
        entity: 'requisition',
        entityId: id,
      });
      return (await repo.getRequisition(id))!;
    });
  }

  async createRfq(
    actor: Actor,
    requisitionId: string,
    input: { supplierIds: string[]; dueDate: string },
  ): Promise<RfqDetail> {
    assertCan(actor, 'rfq.create');
    return this.uow.run(async (repo) => {
      const requisition = await repo.getRequisition(requisitionId);
      if (!requisition) throw new DomainError('NOT_FOUND', 'requisition not found');
      if (requisition.status !== 'open') {
        throw new DomainError(
          'CONFLICT',
          `requisition is ${requisition.status}: it already has a sourcing event`,
        );
      }
      const unique = [...new Set(input.supplierIds)];
      for (const id of unique) {
        const supplier = await repo.getSupplier(id);
        if (!supplier) throw new DomainError('NOT_FOUND', `supplier ${id} not found`);
        if (!supplier.active)
          throw new DomainError(
            'RULE_VIOLATION',
            `${supplier.name} is inactive and cannot be invited`,
          );
      }
      const rfqId = await repo.createRfq({
        requisitionId,
        supplierIds: unique,
        dueDate: input.dueDate,
        currency: 'EUR',
        createdBy: actor.id,
      });
      await repo.setRequisitionStatus(requisitionId, 'sourcing');
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'rfq.created',
        entity: 'rfq',
        entityId: rfqId,
        data: { invited: unique.length },
      });
      return (await repo.getRfq(rfqId))!;
    });
  }

  async recordQuote(actor: Actor, rfqId: string, input: QuoteInput): Promise<RfqDetail> {
    assertCan(actor, 'quote.record');
    return this.uow.run(async (repo) => {
      const rfq = await repo.getRfq(rfqId);
      if (!rfq) throw new DomainError('NOT_FOUND', 'RFQ not found');
      if (rfq.status !== 'open')
        throw new DomainError('CONFLICT', `RFQ is ${rfq.status}: it no longer accepts quotes`);
      if (!rfq.invited.some((s) => s.id === input.supplierId)) {
        throw new DomainError('RULE_VIOLATION', 'only invited suppliers can quote');
      }
      const lineIds = new Set(rfq.lines.map((l) => l.id));
      for (const p of input.prices) {
        if (!lineIds.has(p.requisitionLineId))
          throw new DomainError('VALIDATION', 'a price refers to a line outside this RFQ');
      }
      await repo.insertQuote({ rfqId, ...input });
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'quote.recorded',
        entity: 'rfq',
        entityId: rfqId,
        data: { supplierId: input.supplierId },
      });
      return (await repo.getRfq(rfqId))!;
    });
  }

  async getRfq(
    rfqId: string,
  ): Promise<{ rfq: RfqDetail; scorecard: Scorecard; totals: Record<string, Minor | null> }> {
    const repo = this.uow.read;
    const rfq = await repo.getRfq(rfqId);
    if (!rfq) throw new DomainError('NOT_FOUND', 'RFQ not found');
    const scorecard = await computeScorecard(repo, rfq, this.clock.today());
    const totals = Object.fromEntries(
      rfq.quotes.map((q) => [q.supplierId, quoteTotal(rfq.lines, q.prices)]),
    );
    return { rfq, scorecard, totals };
  }
}
