import { AgentDataPort, DraftResult, QuoteView, RfqView } from '../../src/domain/agent';
import { scoreQuotes, Scorecard, SupplierHistory } from '../../src/domain/scoring';

export const S1 = '11111111-1111-4111-8111-111111111111';
export const S2 = '22222222-2222-4222-8222-222222222222';
export const S3 = '33333333-3333-4333-8333-333333333333';
export const L1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

export const RFQ: RfqView = {
  id: 'rfq-1',
  number: 7,
  status: 'open',
  currency: 'EUR',
  dueDate: '2027-01-15',
  department: 'IT',
  justification: 'Laptop refresh',
  lines: [{ id: L1, lineNo: 1, description: 'Laptop 14"', quantity: 10 }],
};

export const quotes = (notes = ''): QuoteView[] => [
  {
    supplierId: S1,
    supplierName: 'Nordic Parts',
    supplierActive: true,
    leadTimeDays: 5,
    paymentTermsDays: 30,
    validUntil: '2027-06-01',
    notes,
    prices: { [L1]: 125_000 },
  },
  {
    supplierId: S2,
    supplierName: 'Bosphorus Trading',
    supplierActive: true,
    leadTimeDays: 10,
    paymentTermsDays: 45,
    validUntil: '2027-06-01',
    notes: '',
    prices: { [L1]: 110_000 },
  },
  {
    supplierId: S3,
    supplierName: 'Old Quote Ltd',
    supplierActive: true,
    leadTimeDays: 3,
    paymentTermsDays: 30,
    validUntil: '2020-01-01',
    notes: '',
    prices: { [L1]: 90_000 },
  },
];

export const HISTORY: SupplierHistory[] = [
  { supplierId: S1, deliveredOrders: 8, onTimeRate: 1, exceptionRate: 0, avgPriceVariance: 0 },
  {
    supplierId: S2,
    deliveredOrders: 8,
    onTimeRate: 0.9,
    exceptionRate: 0.1,
    avgPriceVariance: 0.01,
  },
];

/** In-memory port: lets the agent loop be tested without a database. Records every write attempt. */
export class MemoryAgentData implements AgentDataPort {
  drafts: { supplierId: string; rationale: string }[] = [];
  constructor(
    private readonly notes = '',
    private readonly today = '2026-12-12',
  ) {}

  async getRfq(): Promise<RfqView> {
    return RFQ;
  }
  async listQuotes(): Promise<QuoteView[]> {
    return quotes(this.notes);
  }
  async supplierHistory(ids?: string[]): Promise<SupplierHistory[]> {
    return HISTORY.filter((h) => !ids || ids.includes(h.supplierId));
  }
  async scorecard(): Promise<Scorecard> {
    return scoreQuotes(
      RFQ.lines,
      quotes(this.notes).map((q) => ({ ...q })),
      HISTORY,
      this.today,
    );
  }
  async proposeDraft(supplierId: string, rationale: string): Promise<DraftResult> {
    const card = await this.scorecard();
    const q = card.ranked.find((r) => r.supplierId === supplierId);
    if (!q) throw new Error('that supplier has no eligible quote on this RFQ');
    this.drafts.push({ supplierId, rationale });
    return { poId: 'po-1', number: 42, totalMinor: q.totalMinor, supplierId };
  }
}
