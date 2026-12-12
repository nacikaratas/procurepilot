import { matchInvoice, MatchInputLine, ToleranceRule } from '../../src/domain/matching';

const RULE: ToleranceRule = { pricePct: 2, priceAbsMinor: 500, qtyPct: 5 };

const line = (over: Partial<MatchInputLine> = {}): MatchInputLine => ({
  poLineId: 'l1',
  invoiceQty: 10,
  invoiceUnitPriceMinor: 10_000,
  orderedQty: 10,
  poUnitPriceMinor: 10_000,
  requiresReceipt: true,
  receivedQty: 10,
  alreadyInvoicedQty: 0,
  ...over,
});

const one = (over: Partial<MatchInputLine>, rule = RULE) => {
  const out = matchInvoice([line(over)], rule);
  return { ...out.lines[0]!, decision: out.decision };
};

describe('3-way match: price', () => {
  it('matches an exact invoice', () => {
    expect(one({})).toMatchObject({
      result: 'matched',
      decision: 'auto_approved',
      priceVarianceMinor: 0,
    });
  });
  it('accepts a cheaper invoice', () => {
    expect(one({ invoiceUnitPriceMinor: 9_000 })).toMatchObject({
      result: 'matched',
      priceVarianceMinor: -10_000,
    });
  });
  it('accepts a small overcharge by percentage (2% of 10,000 = 200 per unit)', () => {
    expect(one({ invoiceUnitPriceMinor: 10_200 })).toMatchObject({
      result: 'within_tolerance',
      decision: 'approved_within_tolerance',
    });
  });
  it('rejects just above the percentage when the absolute allowance is exceeded too', () => {
    // +201 per unit = 2.01 % and +2,010 in total (> 500)
    expect(one({ invoiceUnitPriceMinor: 10_201 })).toMatchObject({
      result: 'price_variance',
      decision: 'exception',
    });
  });
  it('accepts a larger percentage when the absolute amount is tiny (OR rule)', () => {
    // 1 unit of 1,000: +50 = 5 % but only 50 in total, below the 500 allowance
    expect(
      one({
        invoiceQty: 1,
        orderedQty: 1,
        receivedQty: 1,
        poUnitPriceMinor: 1_000,
        invoiceUnitPriceMinor: 1_050,
      }),
    ).toMatchObject({
      result: 'within_tolerance',
    });
  });
  it('treats a zero tolerance rule as strict', () => {
    expect(
      one({ invoiceUnitPriceMinor: 10_001 }, { pricePct: 0, priceAbsMinor: 0, qtyPct: 0 }).result,
    ).toBe('price_variance');
  });
});

describe('3-way match: quantity', () => {
  it('bills what was received', () => {
    expect(one({ invoiceQty: 6, receivedQty: 6 })).toMatchObject({ result: 'matched' });
  });
  it('flags billing for more than was received', () => {
    expect(one({ invoiceQty: 10, receivedQty: 6 })).toMatchObject({
      result: 'quantity_variance',
      quantityOver: 4,
      decision: 'exception',
    });
  });
  it('flags a line nothing was received for', () => {
    expect(one({ receivedQty: 0 })).toMatchObject({
      result: 'not_received',
      decision: 'exception',
    });
  });
  it('nets out earlier approved invoices (no double billing)', () => {
    expect(one({ invoiceQty: 6, receivedQty: 10, alreadyInvoicedQty: 6 })).toMatchObject({
      result: 'quantity_variance',
      quantityOver: 2,
    });
    expect(one({ invoiceQty: 4, receivedQty: 10, alreadyInvoicedQty: 6 })).toMatchObject({
      result: 'matched',
    });
  });
  it('tolerates a tiny overage relative to the receivable quantity', () => {
    // 100 received, 5 % => 5 units allowed
    const base = { orderedQty: 100, receivedQty: 100 };
    expect(one({ ...base, invoiceQty: 105 }).result).toBe('within_tolerance');
    expect(one({ ...base, invoiceQty: 106 }).result).toBe('quantity_variance');
  });
  it('matches services in two ways: up to the ordered quantity, no receipt needed', () => {
    expect(one({ requiresReceipt: false, receivedQty: 0, invoiceQty: 10 })).toMatchObject({
      result: 'matched',
    });
    expect(one({ requiresReceipt: false, receivedQty: 0, invoiceQty: 12 }).result).toBe(
      'quantity_variance',
    );
  });
});

describe('3-way match: combining', () => {
  it('reports the most severe problem and keeps every reason', () => {
    const r = one({ invoiceQty: 10, receivedQty: 6, invoiceUnitPriceMinor: 11_000 });
    expect(r.result).toBe('quantity_variance');
    expect(r.reasons).toHaveLength(2);
  });
  it('one bad line makes the whole invoice an exception', () => {
    const out = matchInvoice(
      [line({ poLineId: 'a' }), line({ poLineId: 'b', receivedQty: 0 })],
      RULE,
    );
    expect(out.decision).toBe('exception');
    expect(out.lines.map((l) => l.result)).toEqual(['matched', 'not_received']);
  });
  it('a within-tolerance line downgrades auto approval but is not an exception', () => {
    const out = matchInvoice(
      [line({ poLineId: 'a' }), line({ poLineId: 'b', invoiceUnitPriceMinor: 10_100 })],
      RULE,
    );
    expect(out.decision).toBe('approved_within_tolerance');
  });
});

describe('3-way match: invariants over random inputs', () => {
  // small deterministic PRNG so failures are reproducible
  const rng = (seed: number) => () =>
    (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;

  it('never auto-approves a line that bills more than was received or pays more than the tolerance', () => {
    const next = rng(2026);
    for (let i = 0; i < 3000; i++) {
      const ordered = 1 + Math.floor(next() * 50);
      const received = Math.floor(next() * (ordered + 3));
      const already = Math.floor(next() * (received + 1));
      const qty = 1 + Math.floor(next() * ordered);
      const poPrice = 100 + Math.floor(next() * 100_000);
      const price = Math.max(1, Math.round(poPrice * (0.9 + next() * 0.2)));
      const input = line({
        orderedQty: ordered,
        receivedQty: received,
        alreadyInvoicedQty: already,
        invoiceQty: qty,
        poUnitPriceMinor: poPrice,
        invoiceUnitPriceMinor: price,
      });
      const { lines, decision } = matchInvoice([input], RULE);
      const m = lines[0]!;
      if (decision === 'auto_approved') {
        expect(qty).toBeLessThanOrEqual(Math.max(received - already, 0));
        expect(price).toBeLessThanOrEqual(poPrice);
        expect(received).toBeGreaterThan(0);
      }
      if (decision !== 'exception' && price > poPrice) {
        const pct = ((price - poPrice) / poPrice) * 100;
        expect(pct <= RULE.pricePct || (price - poPrice) * qty <= RULE.priceAbsMinor).toBe(true);
      }
      expect(m.priceVarianceMinor).toBe((price - poPrice) * qty);
    }
  });
});
