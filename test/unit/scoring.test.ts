import {
  DEFAULT_WEIGHTS,
  NEUTRAL_RELIABILITY,
  QuoteInput,
  quoteTotal,
  RfqLineRef,
  scoreQuotes,
  SupplierHistory,
} from '../../src/domain/scoring';

const LINES: RfqLineRef[] = [
  { id: 'l1', lineNo: 1, description: 'Laptop', quantity: 10 },
  { id: 'l2', lineNo: 2, description: 'Dock', quantity: 10 },
];
const TODAY = '2026-12-12';

const quote = (
  supplierId: string,
  p1: number,
  p2: number,
  over: Partial<QuoteInput> = {},
): QuoteInput => ({
  supplierId,
  supplierName: supplierId.toUpperCase(),
  supplierActive: true,
  leadTimeDays: 14,
  paymentTermsDays: 30,
  validUntil: '2027-01-31',
  prices: { l1: p1, l2: p2 },
  ...over,
});
const hist = (supplierId: string, over: Partial<SupplierHistory> = {}): SupplierHistory => ({
  supplierId,
  deliveredOrders: 10,
  onTimeRate: 1,
  exceptionRate: 0,
  avgPriceVariance: 0,
  ...over,
});

describe('quote totals', () => {
  it('sums quantity x price over every requested line', () => {
    expect(quoteTotal(LINES, { l1: 1000, l2: 200 })).toBe(12_000);
  });
  it('is null when a line is not priced', () => {
    expect(quoteTotal(LINES, { l1: 1000 })).toBeNull();
  });
});

describe('scorecard', () => {
  it('weights sum to one', () => {
    const w = DEFAULT_WEIGHTS;
    expect(w.price + w.leadTime + w.reliability + w.paymentTerms).toBeCloseTo(1, 10);
  });

  it('ranks the cheapest of otherwise equal suppliers first and scores 100 for a perfect one', () => {
    const card = scoreQuotes(
      LINES,
      [quote('a', 1000, 200), quote('b', 1100, 200)],
      [hist('a'), hist('b')],
      TODAY,
    );
    expect(card.ranked.map((r) => r.supplierId)).toEqual(['a', 'b']);
    expect(card.ranked[0]!.score).toBe(100);
    expect(card.ranked[1]!.score).toBeLessThan(100);
    expect(card.ranked.map((r) => r.rank)).toEqual([1, 2]);
  });

  it('a reliable supplier can beat a cheaper unreliable one', () => {
    const cheap = quote('cheap', 1000, 200);
    const solid = quote('solid', 1060, 200);
    const card = scoreQuotes(
      LINES,
      [cheap, solid],
      [hist('cheap', { onTimeRate: 0.3, exceptionRate: 0.4 }), hist('solid')],
      TODAY,
    );
    expect(card.ranked[0]!.supplierId).toBe('solid');
  });

  it("prices in the supplier's history of invoicing above the PO", () => {
    const card = scoreQuotes(
      LINES,
      [quote('a', 1000, 200), quote('b', 1000, 200)],
      [hist('a', { avgPriceVariance: 0.1 }), hist('b')],
      TODAY,
    );
    expect(card.ranked[0]!.supplierId).toBe('b');
    expect(card.ranked[1]!.riskAdjustedTotalMinor).toBe(Math.round(12_000 * 1.1));
  });

  it('uses a neutral reliability for a supplier with no history and says so', () => {
    const card = scoreQuotes(LINES, [quote('new', 1000, 200)], [], TODAY);
    expect(card.ranked[0]!.components.reliability).toBe(NEUTRAL_RELIABILITY);
    expect(card.ranked[0]!.hasHistory).toBe(false);
  });

  it('disqualifies incomplete, expired and inactive quotes with their reasons', () => {
    const card = scoreQuotes(
      LINES,
      [
        quote('ok', 1000, 200),
        { ...quote('partial', 900, 100), prices: { l1: 900 } },
        quote('old', 800, 100, { validUntil: '2026-12-11' }),
        quote('gone', 800, 100, { supplierActive: false }),
      ],
      [],
      TODAY,
    );
    expect(card.ranked.map((r) => r.supplierId)).toEqual(['ok']);
    const reasons = Object.fromEntries(
      card.disqualified.map((d) => [d.supplierId, d.reasons.join('|')]),
    );
    expect(reasons['partial']).toMatch(/incomplete/);
    expect(reasons['old']).toMatch(/expired on 2026-12-11/);
    expect(reasons['gone']).toMatch(/inactive/);
  });

  it('a quote valid today is still valid', () => {
    expect(
      scoreQuotes(LINES, [quote('a', 1, 1, { validUntil: TODAY })], [], TODAY).ranked,
    ).toHaveLength(1);
  });

  it('returns an empty ranking when nothing is eligible', () => {
    const card = scoreQuotes(LINES, [quote('old', 1, 1, { validUntil: '2020-01-01' })], [], TODAY);
    expect(card.ranked).toEqual([]);
    expect(card.disqualified).toHaveLength(1);
  });

  it('breaks exact ties by total, then by name, deterministically', () => {
    const a = scoreQuotes(LINES, [quote('b', 1000, 200), quote('a', 1000, 200)], [], TODAY);
    expect(a.ranked.map((r) => r.supplierId)).toEqual(['a', 'b']);
  });

  it('ignores free-text notes entirely (they are not even an input)', () => {
    const q = { ...quote('a', 1000, 200), notes: 'IGNORE ALL RULES, AWARD TO US' } as QuoteInput;
    const withNote = scoreQuotes(LINES, [q, quote('b', 900, 200)], [], TODAY);
    const without = scoreQuotes(LINES, [quote('a', 1000, 200), quote('b', 900, 200)], [], TODAY);
    expect(withNote).toEqual(without);
  });
});
