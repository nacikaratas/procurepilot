import { DomainError } from '../domain/errors';
import { formatMinor } from '../domain/money';
import { requiredLevels, whyCannotDecide } from '../domain/approval-policy';
import { assertTransition, PoStatus, statusAfterReceipt } from '../domain/po-state';
import { Actor, assertCan } from '../domain/rbac';
import { quoteTotal } from '../domain/scoring';
import { Clock, PoDetail, PoHeader, Repo, UnitOfWork } from './ports';
import { computeScorecard } from './sourcing-service';

export const OVERRIDE_REASON_MIN = 10;
export const REJECTION_COMMENT_MIN = 5;

export type DraftAuthor =
  { kind: 'user'; actor: Actor } | { kind: 'agent'; launchedBy: Actor; runId: string };

export class OrderService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  /**
   * Draft a PO from one supplier's quote. Prices and quantities always come from the quote and the requisition,
   * never from the caller. A human who picks a supplier other than the top-ranked one must say why.
   */
  async createDraft(
    author: DraftAuthor,
    rfqId: string,
    supplierId: string,
    rationale: string,
  ): Promise<{ poId: string; number: number; totalMinor: number }> {
    if (author.kind === 'user') assertCan(author.actor, 'po.create');
    return this.uow.run(async (repo) => {
      const rfq = await repo.getRfq(rfqId);
      if (!rfq) throw new DomainError('NOT_FOUND', 'RFQ not found');
      if (rfq.status !== 'open') throw new DomainError('CONFLICT', `RFQ is ${rfq.status}`);
      const quote = rfq.quotes.find((q) => q.supplierId === supplierId);
      if (!quote)
        throw new DomainError('RULE_VIOLATION', 'that supplier has not quoted on this RFQ');

      const card = await computeScorecard(repo, rfq, this.clock.today());
      const rank = card.ranked.find((r) => r.supplierId === supplierId);
      if (!rank) {
        const why =
          card.disqualified.find((d) => d.supplierId === supplierId)?.reasons.join('; ') ??
          'not eligible';
        throw new DomainError('RULE_VIOLATION', `that quote is not eligible: ${why}`);
      }
      if (
        author.kind === 'user' &&
        rank.rank > 1 &&
        rationale.trim().length < OVERRIDE_REASON_MIN
      ) {
        throw new DomainError(
          'RULE_VIOLATION',
          `this supplier is ranked #${rank.rank}: explain in at least ${OVERRIDE_REASON_MIN} characters why you are not choosing #1`,
        );
      }
      const requisition = (await repo.getRequisition(rfq.requisitionId))!;
      const lines = requisition.lines.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        unitPriceMinor: quote.prices[l.id]!,
      }));
      const poId = await repo.createPo({
        rfqId,
        supplierId,
        requestedBy: rfq.requestedBy.id,
        createdBy: author.kind === 'user' ? author.actor.id : null,
        agentRunId: author.kind === 'agent' ? author.runId : null,
        currency: rfq.currency,
        leadTimeDays: quote.leadTimeDays,
        paymentTermsDays: quote.paymentTermsDays,
        rationale: rationale.trim(),
        scorecardRank: rank.rank,
        lines,
      });
      await repo.audit({
        actorKind: author.kind === 'agent' ? 'agent' : 'user',
        actorId: author.kind === 'agent' ? author.launchedBy.id : author.actor.id,
        action: author.kind === 'agent' ? 'po.draft_proposed' : 'po.draft_created',
        entity: 'purchase_order',
        entityId: poId,
        data: { rfqId, supplierId, rank: rank.rank, total: quoteTotal(rfq.lines, quote.prices) },
      });
      const po = (await repo.getPo(poId))!;
      return { poId, number: po.number, totalMinor: po.totalMinor };
    });
  }

  /** Buyer submits a draft: the approval chain required for its total is created, then the PO awaits approvals. */
  async submit(actor: Actor, poId: string): Promise<PoDetail> {
    assertCan(actor, 'po.submit');
    return this.uow.run(async (repo) => {
      const po = await this.mustLock(repo, poId);
      assertTransition(po.status, 'pending_approval');
      const levels = requiredLevels(po.totalMinor, await repo.policy());
      await repo.insertSteps(poId, levels);
      await repo.setPoStatus(poId, 'pending_approval');
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'po.submitted',
        entity: 'purchase_order',
        entityId: poId,
        data: { levels, byAgentDraft: po.createdByAgent },
      });
      return (await repo.getPo(poId))!;
    });
  }

  async decide(
    actor: Actor,
    poId: string,
    decision: 'approve' | 'reject',
    comment: string,
  ): Promise<PoDetail> {
    assertCan(actor, 'po.approve');
    if (decision === 'reject' && comment.trim().length < REJECTION_COMMENT_MIN) {
      throw new DomainError(
        'VALIDATION',
        `a rejection needs a comment of at least ${REJECTION_COMMENT_MIN} characters`,
      );
    }
    return this.uow.run(async (repo) => {
      const po = await this.mustLock(repo, poId);
      const detail = (await repo.getPo(poId))!;
      const blocked = whyCannotDecide(
        actor,
        detail.steps.map((s) => ({
          stepNo: s.stepNo,
          requiredLevel: s.requiredLevel,
          status: s.status,
          approverId: s.approver?.id ?? null,
        })),
        { requestedBy: po.requestedBy.id, createdBy: po.createdBy?.id ?? null, status: po.status },
      );
      if (blocked) throw new DomainError('RULE_VIOLATION', blocked);
      const step = detail.steps.find((s) => s.status === 'pending')!;
      const decided = await repo.decideStep(
        poId,
        step.stepNo,
        actor.id,
        decision === 'approve' ? 'approved' : 'rejected',
        comment.trim(),
      );
      if (!decided)
        throw new DomainError('CONFLICT', 'this step was decided by someone else a moment ago');
      const remaining = detail.steps.filter((s) => s.status === 'pending').length - 1;
      if (decision === 'reject') await repo.setPoStatus(poId, 'rejected');
      else if (remaining === 0) await repo.setPoStatus(poId, 'approved');
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: `po.${decision}`,
        entity: 'purchase_order',
        entityId: poId,
        data: { step: step.stepNo, comment },
      });
      return (await repo.getPo(poId))!;
    });
  }

  /** Only an approved PO can be issued; issuing queues the message to the supplier and awards the RFQ. */
  async issue(actor: Actor, poId: string): Promise<PoDetail> {
    assertCan(actor, 'po.issue');
    return this.uow.run(async (repo) => {
      const po = await this.mustLock(repo, poId);
      assertTransition(po.status, 'issued');
      const now = this.clock.now();
      const promised = new Date(now.getTime() + po.leadTimeDays * 86_400_000)
        .toISOString()
        .slice(0, 10);
      await repo.setPoStatus(poId, 'issued', { issuedAt: now, promisedDate: promised });
      const detail = (await repo.getPo(poId))!;
      const lines = detail.lines
        .map(
          (l) =>
            `  ${l.lineNo}. ${l.description} x ${l.quantity} @ ${formatMinor(l.unitPriceMinor, po.currency)}`,
        )
        .join('\n');
      await repo.insertDispatch(
        poId,
        po.supplier.email,
        `Purchase order PO-${po.number}`,
        `Dear ${po.supplier.name},\n\nPlease find our purchase order PO-${po.number}:\n${lines}\nTotal: ${formatMinor(po.totalMinor, po.currency)}\nRequested delivery by ${promised}. Payment terms: ${po.paymentTermsDays} days.\n`,
      );
      if (po.rfqId) {
        await repo.setRfqStatus(po.rfqId, 'awarded');
        const rfq = await repo.getRfq(po.rfqId);
        if (rfq) await repo.setRequisitionStatus(rfq.requisitionId, 'ordered');
      }
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'po.issued',
        entity: 'purchase_order',
        entityId: poId,
        data: { promised },
      });
      return (await repo.getPo(poId))!;
    });
  }

  async cancel(actor: Actor, poId: string): Promise<PoDetail> {
    assertCan(actor, 'po.cancel');
    return this.uow.run(async (repo) => {
      const po = await this.mustLock(repo, poId);
      assertTransition(po.status, 'cancelled');
      await repo.setPoStatus(poId, 'cancelled');
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'po.cancelled',
        entity: 'purchase_order',
        entityId: poId,
      });
      return (await repo.getPo(poId))!;
    });
  }

  async receive(
    actor: Actor,
    poId: string,
    input: { lines: { poLineId: string; quantity: number }[]; receivedAt?: Date; note?: string },
  ): Promise<PoDetail> {
    assertCan(actor, 'receipt.create');
    return this.uow.run(async (repo) => {
      const po = await this.mustLock(repo, poId);
      if (po.status !== 'issued' && po.status !== 'partially_received') {
        throw new DomainError(
          'RULE_VIOLATION',
          `goods can only be received against an issued order (status: ${po.status})`,
        );
      }
      const known = new Set((await repo.poLineProgress(poId)).map((l) => l.poLineId));
      for (const l of input.lines) {
        if (!known.has(l.poLineId))
          throw new DomainError('VALIDATION', 'a receipt line refers to a line outside this PO');
      }
      await repo.insertReceipt({
        poId,
        receivedBy: actor.id,
        receivedAt: input.receivedAt ?? this.clock.now(),
        note: input.note ?? '',
        lines: input.lines,
      });
      const next: PoStatus = statusAfterReceipt(await repo.poLineProgress(poId));
      if (next !== po.status) await repo.setPoStatus(poId, next);
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'po.received',
        entity: 'purchase_order',
        entityId: poId,
        data: { lines: input.lines.length },
      });
      return (await repo.getPo(poId))!;
    });
  }

  async get(poId: string): Promise<PoDetail & { audit: Awaited<ReturnType<Repo['auditTrail']>> }> {
    const po = await this.uow.read.getPo(poId);
    if (!po) throw new DomainError('NOT_FOUND', 'purchase order not found');
    return { ...po, audit: await this.uow.read.auditTrail('purchase_order', poId) };
  }

  private async mustLock(repo: Repo, poId: string): Promise<PoHeader> {
    const po = await repo.lockPo(poId);
    if (!po) throw new DomainError('NOT_FOUND', 'purchase order not found');
    return po;
  }
}
