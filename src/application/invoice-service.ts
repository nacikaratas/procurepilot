import { DomainError } from '../domain/errors';
import { matchInvoice, MatchInputLine, ToleranceRule } from '../domain/matching';
import { Minor } from '../domain/money';
import { Actor, assertCan } from '../domain/rbac';
import { InvoiceView, UnitOfWork } from './ports';

export const RESOLUTION_REASON_MIN = 10;

export interface InvoiceInput {
  poId: string;
  invoiceNumber: string;
  invoiceDate: string;
  lines: { poLineId: string; quantity: number; unitPriceMinor: Minor }[];
}

export class InvoiceService {
  constructor(private readonly uow: UnitOfWork) {}

  /**
   * Registers a supplier invoice and runs the 3-way match inside one transaction. The PO's lines are locked first,
   * so two invoices racing for the same goods are matched one after the other: the second sees the first one's billing.
   */
  async register(actor: Actor, input: InvoiceInput): Promise<InvoiceView> {
    assertCan(actor, 'invoice.register');
    return this.uow.run(async (repo) => {
      const po = await repo.lockPo(input.poId);
      if (!po) throw new DomainError('NOT_FOUND', 'purchase order not found');
      if (!['issued', 'partially_received', 'received'].includes(po.status)) {
        throw new DomainError(
          'RULE_VIOLATION',
          `invoices are accepted only for issued orders (status: ${po.status})`,
        );
      }
      const progress = new Map(
        (await repo.poLineProgress(input.poId, true)).map((l) => [l.poLineId, l]),
      );
      const seen = new Set<string>();
      const matchLines: MatchInputLine[] = input.lines.map((l) => {
        const p = progress.get(l.poLineId);
        if (!p)
          throw new DomainError(
            'VALIDATION',
            'an invoice line refers to a line outside this purchase order',
          );
        if (seen.has(l.poLineId))
          throw new DomainError('VALIDATION', 'a PO line may appear only once per invoice');
        seen.add(l.poLineId);
        return {
          poLineId: l.poLineId,
          invoiceQty: l.quantity,
          invoiceUnitPriceMinor: l.unitPriceMinor,
          orderedQty: p.orderedQty,
          poUnitPriceMinor: p.unitPriceMinor,
          requiresReceipt: p.requiresReceipt,
          receivedQty: p.receivedQty,
          alreadyInvoicedQty: p.invoicedQty,
        };
      });
      const rule = await repo.toleranceFor(po.supplier.id);
      const outcome = matchInvoice(matchLines, rule);
      const total = input.lines.reduce((t, l) => t + l.quantity * l.unitPriceMinor, 0);
      const id = await repo.insertInvoice({
        supplierId: po.supplier.id,
        poId: po.id,
        invoiceNumber: input.invoiceNumber,
        invoiceDate: input.invoiceDate,
        currency: po.currency,
        totalMinor: total,
        status: outcome.decision === 'exception' ? 'exception' : 'approved',
        matchDecision: outcome.decision,
        registeredBy: actor.id,
        lines: outcome.lines.map((m) => {
          const src = matchLines.find((x) => x.poLineId === m.poLineId)!;
          return {
            poLineId: m.poLineId,
            quantity: src.invoiceQty,
            unitPriceMinor: src.invoiceUnitPriceMinor,
            result: m.result,
            priceVarianceMinor: m.priceVarianceMinor,
            detail: {
              reasons: m.reasons,
              quantityOver: m.quantityOver,
              priceVariancePct: Math.round(m.priceVariancePct * 100) / 100,
              orderedQty: src.orderedQty,
              receivedQty: src.receivedQty,
              alreadyInvoicedQty: src.alreadyInvoicedQty,
            },
          };
        }),
      });
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'invoice.registered',
        entity: 'invoice',
        entityId: id,
        data: { decision: outcome.decision, rule },
      });
      return (await repo.getInvoice(id))!;
    });
  }

  /** An AP clerk other than the registrar approves (with a written reason) or rejects an invoice in exception. */
  async resolve(
    actor: Actor,
    invoiceId: string,
    decision: 'approve' | 'reject',
    reason: string,
  ): Promise<InvoiceView> {
    assertCan(actor, 'invoice.resolve');
    const min = decision === 'approve' ? RESOLUTION_REASON_MIN : 5;
    if (reason.trim().length < min)
      throw new DomainError(
        'VALIDATION',
        `a ${decision} needs a reason of at least ${min} characters`,
      );
    return this.uow.run(async (repo) => {
      const invoice = await repo.getInvoice(invoiceId);
      if (!invoice) throw new DomainError('NOT_FOUND', 'invoice not found');
      if (invoice.status !== 'exception')
        throw new DomainError('CONFLICT', `invoice is already ${invoice.status}`);
      if (invoice.registeredById === actor.id) {
        throw new DomainError(
          'RULE_VIOLATION',
          'segregation of duties: the clerk who registered an invoice cannot resolve its exception',
        );
      }
      // PO lines are locked so an override cannot interleave with a concurrent registration for the same goods
      await repo.lockPo(invoice.poId);
      await repo.poLineProgress(invoice.poId, true);
      const ok = await repo.resolveInvoice(
        invoiceId,
        actor.id,
        decision === 'approve' ? 'approved' : 'rejected',
        reason.trim(),
      );
      if (!ok)
        throw new DomainError('CONFLICT', 'the invoice was resolved by someone else a moment ago');
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: `invoice.${decision}d_exception`,
        entity: 'invoice',
        entityId: invoiceId,
        data: { reason },
      });
      return (await repo.getInvoice(invoiceId))!;
    });
  }

  async get(id: string): Promise<InvoiceView> {
    const invoice = await this.uow.read.getInvoice(id);
    if (!invoice) throw new DomainError('NOT_FOUND', 'invoice not found');
    return invoice;
  }

  async updateTolerance(
    actor: Actor,
    supplierId: string | null,
    rule: ToleranceRule,
  ): Promise<void> {
    assertCan(actor, 'tolerance.update');
    await this.uow.run(async (repo) => {
      if (supplierId && !(await repo.getSupplier(supplierId)))
        throw new DomainError('NOT_FOUND', 'supplier not found');
      await repo.upsertTolerance(supplierId, rule);
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'tolerance.updated',
        entity: 'tolerance',
        entityId: supplierId ?? '00000000-0000-0000-0000-000000000000',
        data: { ...rule },
      });
    });
  }
}
