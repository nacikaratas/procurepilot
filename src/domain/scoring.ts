import { Minor } from './money';

export interface RfqLineRef {
  id: string;
  lineNo: number;
  description: string;
  quantity: number;
}

export interface QuoteInput {
  supplierId: string;
  supplierName: string;
  supplierActive: boolean;
  leadTimeDays: number;
  paymentTermsDays: number;
  validUntil: string; // YYYY-MM-DD
  /** requisition line id -> unit price (minor units) */
  prices: Record<string, Minor>;
}

export interface SupplierHistory {
  supplierId: string;
  deliveredOrders: number;
  onTimeRate: number | null;
  exceptionRate: number | null;
  avgPriceVariance: number | null;
}

export interface ScoreWeights {
  price: number;
  leadTime: number;
  reliability: number;
  paymentTerms: number;
}

export const DEFAULT_WEIGHTS: ScoreWeights = {
  price: 0.5,
  leadTime: 0.2,
  reliability: 0.2,
  paymentTerms: 0.1,
};
/** A supplier we have never received from is neither trusted nor condemned. */
export const NEUTRAL_RELIABILITY = 0.6;

export interface ScoredQuote {
  rank: number;
  supplierId: string;
  supplierName: string;
  totalMinor: Minor;
  /** Total inflated by the supplier's history of invoicing above the PO price. */
  riskAdjustedTotalMinor: Minor;
  leadTimeDays: number;
  paymentTermsDays: number;
  components: { price: number; leadTime: number; reliability: number; paymentTerms: number };
  score: number; // 0..100
  hasHistory: boolean;
}

export interface Disqualified {
  supplierId: string;
  supplierName: string;
  reasons: string[];
}

export interface Scorecard {
  ranked: ScoredQuote[];
  disqualified: Disqualified[];
  weights: ScoreWeights;
}

const round = (x: number, d = 4): number => Math.round(x * 10 ** d) / 10 ** d;

export function quoteTotal(
  lines: readonly RfqLineRef[],
  prices: Record<string, Minor>,
): Minor | null {
  let total = 0;
  for (const line of lines) {
    const price = prices[line.id];
    if (price === undefined) return null;
    total += price * line.quantity;
  }
  return total;
}

/**
 * Deterministic, explainable ranking. Quotes that are incomplete, expired, or from inactive suppliers are
 * disqualified (with the reasons); the rest are scored 0..100 from price, lead time, reliability and payment terms.
 * Supplier free-text notes are deliberately NOT an input.
 */
export function scoreQuotes(
  lines: readonly RfqLineRef[],
  quotes: readonly QuoteInput[],
  history: readonly SupplierHistory[],
  today: string,
  weights: ScoreWeights = DEFAULT_WEIGHTS,
): Scorecard {
  const historyBySupplier = new Map(history.map((h) => [h.supplierId, h]));
  const eligible: { q: QuoteInput; total: Minor }[] = [];
  const disqualified: Disqualified[] = [];

  for (const q of quotes) {
    const reasons: string[] = [];
    const total = quoteTotal(lines, q.prices);
    if (total === null) reasons.push('incomplete: not every requested line is priced');
    if (q.validUntil < today) reasons.push(`expired on ${q.validUntil}`);
    if (!q.supplierActive) reasons.push('supplier is inactive');
    if (reasons.length > 0 || total === null) {
      disqualified.push({ supplierId: q.supplierId, supplierName: q.supplierName, reasons });
    } else {
      eligible.push({ q, total });
    }
  }
  if (eligible.length === 0) return { ranked: [], disqualified, weights };

  const adjusted = eligible.map(({ q, total }) => {
    const variance = Math.max(historyBySupplier.get(q.supplierId)?.avgPriceVariance ?? 0, 0);
    return { q, total, risk: Math.round(total * (1 + variance)) };
  });
  const bestPrice = Math.min(...adjusted.map((a) => a.risk));
  const bestLead = Math.max(Math.min(...adjusted.map((a) => a.q.leadTimeDays)), 1);
  const longestTerms = Math.max(...adjusted.map((a) => a.q.paymentTermsDays), 1);

  const scored = adjusted.map(({ q, total, risk }) => {
    const h = historyBySupplier.get(q.supplierId);
    const hasHistory = (h?.deliveredOrders ?? 0) > 0;
    const onTime = h?.onTimeRate ?? NEUTRAL_RELIABILITY;
    const reliability = hasHistory
      ? onTime * (1 - 0.5 * (h?.exceptionRate ?? 0))
      : NEUTRAL_RELIABILITY;
    const components = {
      price: bestPrice / risk,
      leadTime: bestLead / Math.max(q.leadTimeDays, 1),
      reliability,
      paymentTerms: q.paymentTermsDays / longestTerms,
    };
    const score =
      100 *
      (weights.price * components.price +
        weights.leadTime * components.leadTime +
        weights.reliability * components.reliability +
        weights.paymentTerms * components.paymentTerms);
    return {
      supplierId: q.supplierId,
      supplierName: q.supplierName,
      totalMinor: total,
      riskAdjustedTotalMinor: risk,
      leadTimeDays: q.leadTimeDays,
      paymentTermsDays: q.paymentTermsDays,
      components: {
        price: round(components.price),
        leadTime: round(components.leadTime),
        reliability: round(components.reliability),
        paymentTerms: round(components.paymentTerms),
      },
      score: round(score, 2),
      hasHistory,
    };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.totalMinor - b.totalMinor ||
      a.supplierName.localeCompare(b.supplierName),
  );
  return { ranked: scored.map((s, i) => ({ rank: i + 1, ...s })), disqualified, weights };
}
