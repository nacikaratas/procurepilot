import { AgentDataPort, LlmProvider, QuoteView, RfqView } from '../domain/agent';
import { DomainError } from '../domain/errors';
import { Actor, assertCan } from '../domain/rbac';
import { AgentRunner } from './agent/agent-runner';
import { Clock, UnitOfWork, AgentRunRow } from './ports';
import { OrderService } from './order-service';
import { computeScorecard } from './sourcing-service';

/**
 * Runs the sourcing agent for one RFQ. The agent works through a data port that is bound to this RFQ and this run:
 * it reads, it can create ONE draft purchase order, and everything it does is recorded in the run's trace.
 */
export class AgentService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly orders: OrderService,
    private readonly provider: LlmProvider,
  ) {}

  async run(actor: Actor, rfqId: string): Promise<AgentRunRow> {
    assertCan(actor, 'agent.run');
    const rfq = await this.uow.read.getRfq(rfqId);
    if (!rfq) throw new DomainError('NOT_FOUND', 'RFQ not found');
    if (rfq.status !== 'open') throw new DomainError('CONFLICT', `RFQ is ${rfq.status}`);

    // committed first so the draft PO can reference the run; the model call itself holds no database transaction
    const runId = await this.uow.run(async (repo) => {
      const id = await repo.startAgentRun({
        rfqId,
        requestedBy: actor.id,
        provider: this.provider.name,
      });
      await repo.audit({
        actorKind: 'user',
        actorId: actor.id,
        action: 'agent.run_started',
        entity: 'agent_run',
        entityId: id,
        data: { rfqId },
      });
      return id;
    });

    const outcome = await new AgentRunner(this.provider).run(
      this.dataPort(actor, rfqId, runId),
      rfq.number,
    );

    const rec = outcome.recommendation;
    if (rec?.supplierId && !rec.supplierName) {
      rec.supplierName = (await this.uow.read.getSupplier(rec.supplierId))?.name ?? null;
    }
    await this.uow.run(async (repo) => {
      await repo.finishAgentRun(runId, {
        status: outcome.status,
        steps: outcome.steps,
        recommendation: outcome.recommendation,
        error: outcome.error,
      });
      await repo.audit({
        actorKind: 'agent',
        actorId: null,
        action: `agent.run_${outcome.status}`,
        entity: 'agent_run',
        entityId: runId,
        data: {
          draftPoId: outcome.recommendation?.draftPoId ?? null,
          toolCalls: outcome.steps.filter((s) => s.kind === 'tool').length,
        },
      });
    });
    return (await this.uow.read.listAgentRuns(rfqId)).find((r) => r.id === runId)!;
  }

  runs(rfqId: string): Promise<AgentRunRow[]> {
    return this.uow.read.listAgentRuns(rfqId);
  }

  private dataPort(actor: Actor, rfqId: string, runId: string): AgentDataPort {
    const repo = this.uow.read;
    const load = async () => {
      const rfq = await repo.getRfq(rfqId);
      if (!rfq) throw new DomainError('NOT_FOUND', 'RFQ not found');
      return rfq;
    };
    return {
      getRfq: async (): Promise<RfqView> => {
        const rfq = await load();
        return {
          id: rfq.id,
          number: rfq.number,
          status: rfq.status,
          currency: rfq.currency,
          dueDate: rfq.dueDate,
          department: rfq.department,
          justification: rfq.justification,
          lines: rfq.lines,
        };
      },
      listQuotes: async (): Promise<QuoteView[]> =>
        (await load()).quotes.map((q) => ({
          supplierId: q.supplierId,
          supplierName: q.supplierName,
          supplierActive: q.supplierActive,
          leadTimeDays: q.leadTimeDays,
          paymentTermsDays: q.paymentTermsDays,
          validUntil: q.validUntil,
          notes: q.notes,
          prices: q.prices,
        })),
      supplierHistory: async (ids) =>
        repo.supplierHistory(ids ?? (await load()).quotes.map((q) => q.supplierId)),
      scorecard: async () => computeScorecard(repo, await load(), this.clock.today()),
      proposeDraft: async (supplierId, rationale) => {
        const draft = await this.orders.createDraft(
          { kind: 'agent', launchedBy: actor, runId },
          rfqId,
          supplierId,
          rationale,
        );
        return { ...draft, supplierId };
      },
    };
  }
}
