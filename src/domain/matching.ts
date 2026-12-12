import { Minor } from './money';

/** Tolerances of the 3-way match. Price: within pct OR within an absolute amount. Quantity: relative overage. */
export interface ToleranceRule {
  pricePct: number;
  priceAbsMinor: Minor;
  qtyPct: number;
}

export type LineResult =
  'matched' | 'within_tolerance' | 'price_variance' | 'quantity_variance' | 'not_received';

export type InvoiceDecision = 'auto_approved' | 'approved_within_tolerance' | 'exception';

export interface MatchInputLine {
  poLineId: string;
  invoiceQty: number;
  invoiceUnitPriceMinor: Minor;
  orderedQty: number;
  poUnitPriceMinor: Minor;
  requiresReceipt: boolean;
  receivedQty: number;
  /** Quantity already billed by earlier APPROVED invoices for this PO line. */
  alreadyInvoicedQty: number;
}

export interface LineMatch {
  poLineId: string;
  result: LineResult;
  priceVarianceMinor: Minor;
  priceVariancePct: number;
  /** Units billed beyond what was received (goods) or ordered (services), net of earlier invoices. */
  quantityOver: number;
  reasons: string[];
}

export interface MatchOutcome {
  lines: LineMatch[];
  decision: InvoiceDecision;
}

const SEVERITY: Record<LineResult, number> = {
  matched: 0,
  within_tolerance: 1,
  price_variance: 2,
  quantity_variance: 3,
  not_received: 4,
};

function matchLine(line: MatchInputLine, rule: ToleranceRule): LineMatch {
  const reasons: string[] = [];
  let result: LineResult = 'matched';
  const raise = (candidate: LineResult, reason: string): void => {
    reasons.push(reason);
    if (SEVERITY[candidate] > SEVERITY[result]) result = candidate;
  };

  // quantity: goods are billable up to what was received, services up to what was ordered
  const billable = line.requiresReceipt ? line.receivedQty : line.orderedQty;
  if (line.requiresReceipt && line.receivedQty === 0) {
    raise('not_received', 'nothing has been received for this line');
  }
  const remaining = Math.max(billable - line.alreadyInvoicedQty, 0);
  const over = Math.max(line.invoiceQty - remaining, 0);
  if (over > 0 && !(line.requiresReceipt && line.receivedQty === 0)) {
    const allowed = Math.floor((billable * rule.qtyPct) / 100);
    if (over <= allowed) {
      raise(
        'within_tolerance',
        `billed ${over} unit(s) over the receivable quantity (tolerance ${allowed})`,
      );
    } else {
      raise(
        'quantity_variance',
        `billed ${line.invoiceQty} but only ${remaining} unit(s) are receivable (received ${line.receivedQty}, already invoiced ${line.alreadyInvoicedQty})`,
      );
    }
  }

  // price: cheaper than the PO is accepted; dearer must be within the percentage OR the absolute allowance
  const perUnit = line.invoiceUnitPriceMinor - line.poUnitPriceMinor;
  const priceVarianceMinor = perUnit * line.invoiceQty;
  const priceVariancePct =
    line.poUnitPriceMinor === 0 ? 0 : (perUnit / line.poUnitPriceMinor) * 100;
  if (perUnit > 0) {
    const withinPct = priceVariancePct <= rule.pricePct;
    const withinAbs = priceVarianceMinor <= rule.priceAbsMinor;
    if (withinPct || withinAbs) {
      raise(
        'within_tolerance',
        `price ${priceVariancePct.toFixed(2)}% above the PO (within tolerance)`,
      );
    } else {
      raise(
        'price_variance',
        `price ${priceVariancePct.toFixed(2)}% above the PO (tolerance ${rule.pricePct}% or ${rule.priceAbsMinor} minor units)`,
      );
    }
  }

  return {
    poLineId: line.poLineId,
    result,
    priceVarianceMinor,
    priceVariancePct,
    quantityOver: over,
    reasons,
  };
}

/** The 3-way (PO / goods receipt / invoice) match; services without a receipt are matched in two ways. */
export function matchInvoice(lines: readonly MatchInputLine[], rule: ToleranceRule): MatchOutcome {
  const matched = lines.map((l) => matchLine(l, rule));
  const worst = matched.reduce((m, l) => Math.max(m, SEVERITY[l.result]), 0);
  const decision: InvoiceDecision =
    worst >= SEVERITY.price_variance
      ? 'exception'
      : worst === SEVERITY.within_tolerance
        ? 'approved_within_tolerance'
        : 'auto_approved';
  return { lines: matched, decision };
}
