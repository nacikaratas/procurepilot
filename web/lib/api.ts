export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3010';

export interface User {
  id: string;
  name: string;
  role: string;
  approvalLevel: number;
}
export interface Supplier {
  id: string;
  name: string;
  active: boolean;
}
export interface ReqLine {
  id: string;
  lineNo: number;
  description: string;
  quantity: number;
  estUnitPriceMinor: number;
}
export interface Requisition {
  id: string;
  number: number;
  department: string;
  justification: string;
  status: string;
  rfqId: string | null;
  requestedBy: { name: string };
  lines: ReqLine[];
}
export interface Quote {
  id: string;
  supplierId: string;
  supplierName: string;
  leadTimeDays: number;
  paymentTermsDays: number;
  validUntil: string;
  notes: string;
  prices: Record<string, number>;
}
export interface Ranked {
  rank: number;
  supplierId: string;
  supplierName: string;
  totalMinor: number;
  riskAdjustedTotalMinor: number;
  leadTimeDays: number;
  paymentTermsDays: number;
  score: number;
  hasHistory: boolean;
  components: { price: number; leadTime: number; reliability: number; paymentTerms: number };
}
export interface Scorecard {
  ranked: Ranked[];
  disqualified: { supplierId: string; supplierName: string; reasons: string[] }[];
}
export interface RfqDetail {
  rfq: {
    id: string;
    number: number;
    status: string;
    currency: string;
    dueDate: string;
    lines: { id: string; lineNo: number; description: string; quantity: number }[];
    invited: { id: string; name: string }[];
    quotes: Quote[];
  };
  scorecard: Scorecard;
}
export interface AgentStep {
  n: number;
  kind: 'assistant' | 'tool';
  tool?: string;
  args?: unknown;
  status?: 'ok' | 'refused' | 'error';
  result?: unknown;
  text?: string;
  ms?: number;
}
export interface AgentRun {
  id: string;
  provider: string;
  status: string;
  steps: AgentStep[];
  error: string | null;
  createdAt: string;
  recommendation: {
    supplierName: string | null;
    draftPoId: string | null;
    draftPoNumber: number | null;
    totalMinor: number | null;
    rationale: string;
    summary: string;
  } | null;
}
export interface PoSummary {
  id: string;
  number: number;
  status: string;
  supplierName: string;
  totalMinor: number;
  currency: string;
  createdByAgent: boolean;
  approvals: string;
}
export interface PoLine {
  id: string;
  lineNo: number;
  description: string;
  quantity: number;
  unitPriceMinor: number;
  receivedQty: number;
  invoicedQty: number;
  requiresReceipt: boolean;
}
export interface Step {
  stepNo: number;
  requiredLevel: number;
  status: string;
  approver: { name: string } | null;
  comment: string;
}
export interface InvoiceLine {
  poLineId: string;
  lineNo: number;
  description: string;
  quantity: number;
  unitPriceMinor: number;
  poUnitPriceMinor: number;
  result: string;
  priceVarianceMinor: number;
  detail: {
    reasons: string[];
    quantityOver: number;
    priceVariancePct: number;
    orderedQty: number;
    receivedQty: number;
    alreadyInvoicedQty: number;
  };
}
export interface Invoice {
  id: string;
  number: number;
  invoiceNumber: string;
  supplier: { name: string };
  poNumber: number;
  poId: string;
  totalMinor: number;
  status: string;
  matchDecision: string;
  registeredBy: string;
  resolvedBy: string | null;
  resolutionReason: string | null;
  lines: InvoiceLine[];
}
export interface PoDetail extends PoSummary {
  supplier: { name: string };
  requestedBy: { name: string };
  createdBy: { name: string } | null;
  paymentTermsDays: number;
  leadTimeDays: number;
  rationale: string;
  scorecardRank: number | null;
  promisedDate: string | null;
  requiredLevels: number;
  lines: PoLine[];
  steps: Step[];
  receipts: {
    number: number;
    receivedBy: string;
    receivedAt: string;
    lines: { poLineId: string; quantity: number }[];
  }[];
  invoices: Invoice[];
  dispatch: { toEmail: string; subject: string } | null;
  audit: { id: number; actorKind: string; action: string; at: string }[];
}
export interface Spend {
  supplierId: string;
  supplierName: string;
  orders: number;
  committedMinor: number;
  invoicedMinor: number;
  sharePct: number | null;
}
export interface Perf {
  supplierId: string;
  name: string;
  deliveredOrders: number;
  onTimeRate: number | null;
  avgDaysLate: number | null;
  invoices: number;
  exceptionRate: number | null;
  avgPriceVariance: number | null;
}
export interface Overview {
  poByStatus: Record<string, number>;
  invoicesByStatus: Record<string, number>;
  openRfqs: number;
  agentDrafts: number;
}

export class ApiError extends Error {}

export async function call<T>(
  path: string,
  user?: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-user-id': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const payload = (await res.json().catch(() => ({}))) as {
    error?: { message?: unknown; details?: { message: string }[] };
  };
  if (!res.ok) {
    const m = payload.error?.message;
    throw new ApiError(
      typeof m === 'string'
        ? m
        : (payload.error?.details?.map((d) => d.message).join('; ') ??
            `${res.status} ${res.statusText}`),
    );
  }
  return payload as T;
}

export const eur = (minor: number) =>
  `€${(minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const pct = (x: number | null | undefined, d = 0) =>
  x == null ? '–' : `${(x * 100).toFixed(d)}%`;
