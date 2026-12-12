import { Minor } from '../domain/money';
import { PolicyTier } from '../domain/approval-policy';
import { InvoiceDecision, LineResult, ToleranceRule } from '../domain/matching';
import { PoStatus } from '../domain/po-state';
import { Actor } from '../domain/rbac';
import { AgentRecommendation, AgentStep } from '../domain/agent';
import { RfqLineRef, SupplierHistory } from '../domain/scoring';

export interface Clock {
  now(): Date;
  today(): string; // YYYY-MM-DD
}

export const systemClock: Clock = {
  now: () => new Date(),
  today: () => new Date().toISOString().slice(0, 10),
};

// ---- read models -----------------------------------------------------------------------------------------------------
export interface Ref {
  id: string;
  name: string;
}

export interface SupplierRow extends Ref {
  email: string;
  taxId: string;
  paymentTermsDays: number;
  active: boolean;
}

export interface UserRow extends Actor {
  email: string;
}

export interface RequisitionView {
  id: string;
  number: number;
  requestedBy: Ref;
  department: string;
  justification: string;
  status: 'open' | 'sourcing' | 'ordered' | 'cancelled';
  createdAt: Date;
  rfqId: string | null;
  lines: {
    id: string;
    lineNo: number;
    description: string;
    quantity: number;
    estUnitPriceMinor: Minor;
  }[];
}

export interface QuoteRow {
  id: string;
  supplierId: string;
  supplierName: string;
  supplierActive: boolean;
  leadTimeDays: number;
  paymentTermsDays: number;
  validUntil: string;
  notes: string;
  submittedAt: Date;
  prices: Record<string, Minor>;
}

export interface RfqDetail {
  id: string;
  number: number;
  status: 'open' | 'awarded' | 'cancelled';
  currency: string;
  dueDate: string;
  createdAt: Date;
  requisitionId: string;
  requisitionNumber: number;
  requestedBy: Ref;
  department: string;
  justification: string;
  lines: RfqLineRef[];
  invited: Ref[];
  quotes: QuoteRow[];
}

export interface PoLineView {
  id: string;
  lineNo: number;
  description: string;
  quantity: number;
  unitPriceMinor: Minor;
  requiresReceipt: boolean;
  overReceiptPct: number;
  receivedQty: number;
  invoicedQty: number;
}

export interface ApprovalStepView {
  stepNo: number;
  requiredLevel: number;
  status: 'pending' | 'approved' | 'rejected';
  approver: Ref | null;
  comment: string;
  decidedAt: Date | null;
}

export interface PoHeader {
  id: string;
  number: number;
  status: PoStatus;
  rfqId: string | null;
  supplier: SupplierRow;
  requestedBy: Ref;
  createdBy: Ref | null;
  createdByAgent: boolean;
  agentRunId: string | null;
  rationale: string;
  scorecardRank: number | null;
  currency: string;
  totalMinor: Minor;
  leadTimeDays: number;
  paymentTermsDays: number;
  promisedDate: string | null;
  createdAt: Date;
  issuedAt: Date | null;
}

export interface ReceiptView {
  id: string;
  number: number;
  receivedAt: Date;
  receivedBy: string;
  note: string;
  lines: { poLineId: string; quantity: number }[];
}

export interface InvoiceLineView {
  poLineId: string;
  lineNo: number;
  description: string;
  quantity: number;
  unitPriceMinor: Minor;
  poUnitPriceMinor: Minor;
  result: LineResult;
  priceVarianceMinor: Minor;
  detail: {
    reasons: string[];
    quantityOver: number;
    priceVariancePct: number;
    orderedQty: number;
    receivedQty: number;
    alreadyInvoicedQty: number;
  };
}

export interface InvoiceView {
  id: string;
  number: number;
  invoiceNumber: string;
  supplier: Ref;
  poId: string;
  poNumber: number;
  invoiceDate: string;
  currency: string;
  totalMinor: Minor;
  status: 'approved' | 'exception' | 'rejected';
  matchDecision: InvoiceDecision;
  registeredBy: string;
  registeredById: string;
  registeredAt: Date;
  resolvedBy: string | null;
  resolutionReason: string | null;
  resolvedAt: Date | null;
  lines: InvoiceLineView[];
}

export interface PoDetail extends PoHeader {
  lines: PoLineView[];
  steps: ApprovalStepView[];
  requiredLevels: number;
  receipts: ReceiptView[];
  invoices: InvoiceView[];
  dispatch: { toEmail: string; subject: string; queuedAt: Date } | null;
}

export interface PoSummary {
  id: string;
  number: number;
  status: PoStatus;
  supplierName: string;
  totalMinor: Minor;
  currency: string;
  createdByAgent: boolean;
  createdAt: Date;
  approvals: string; // "1/3"
}

export interface AgentRunRow {
  id: string;
  rfqId: string;
  provider: string;
  status: 'running' | 'completed' | 'failed';
  steps: AgentStep[];
  recommendation: AgentRecommendation | null;
  error: string | null;
  createdAt: Date;
}

export interface SpendRow {
  supplierId: string;
  supplierName: string;
  orders: number;
  committedMinor: Minor;
  invoicedMinor: Minor;
  sharePct: number | null;
}

export interface SupplierPerformanceRow {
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

// ---- write models ----------------------------------------------------------------------------------------------------
export interface NewPo {
  rfqId: string | null;
  supplierId: string;
  requestedBy: string;
  createdBy: string | null;
  agentRunId: string | null;
  currency: string;
  leadTimeDays: number;
  paymentTermsDays: number;
  rationale: string;
  scorecardRank: number;
  lines: { description: string; quantity: number; unitPriceMinor: Minor }[];
}

export interface NewInvoice {
  supplierId: string;
  poId: string;
  invoiceNumber: string;
  invoiceDate: string;
  currency: string;
  totalMinor: Minor;
  status: 'approved' | 'exception';
  matchDecision: InvoiceDecision;
  registeredBy: string;
  lines: {
    poLineId: string;
    quantity: number;
    unitPriceMinor: Minor;
    result: LineResult;
    priceVarianceMinor: Minor;
    detail: InvoiceLineView['detail'];
  }[];
}

export interface AuditEntry {
  actorKind: 'user' | 'agent' | 'system';
  actorId: string | null;
  action: string;
  entity: string;
  entityId: string;
  data?: Record<string, unknown>;
}

/** Everything the services need from persistence, bound to one transaction when inside `UnitOfWork.run`. */
export interface Repo {
  // directory
  getUser(id: string): Promise<UserRow | null>;
  listUsers(): Promise<UserRow[]>;
  listSuppliers(): Promise<SupplierRow[]>;
  getSupplier(id: string): Promise<SupplierRow | null>;
  // requisitions and sourcing
  createRequisition(input: {
    requestedBy: string;
    department: string;
    justification: string;
    lines: { description: string; quantity: number; estUnitPriceMinor: Minor }[];
  }): Promise<string>;
  getRequisition(id: string): Promise<RequisitionView | null>;
  listRequisitions(): Promise<RequisitionView[]>;
  setRequisitionStatus(id: string, status: RequisitionView['status']): Promise<void>;
  createRfq(input: {
    requisitionId: string;
    supplierIds: string[];
    dueDate: string;
    currency: string;
    createdBy: string;
  }): Promise<string>;
  getRfq(id: string): Promise<RfqDetail | null>;
  listRfqs(): Promise<
    Pick<RfqDetail, 'id' | 'number' | 'status' | 'requisitionNumber' | 'department' | 'dueDate'>[]
  >;
  setRfqStatus(id: string, status: RfqDetail['status']): Promise<void>;
  insertQuote(input: {
    rfqId: string;
    supplierId: string;
    leadTimeDays: number;
    paymentTermsDays: number;
    validUntil: string;
    notes: string;
    prices: { requisitionLineId: string; unitPriceMinor: Minor }[];
  }): Promise<string>;
  supplierHistory(supplierIds?: string[]): Promise<SupplierHistory[]>;
  // agent
  startAgentRun(input: { rfqId: string; requestedBy: string; provider: string }): Promise<string>;
  finishAgentRun(
    id: string,
    input: {
      status: 'completed' | 'failed';
      steps: AgentStep[];
      recommendation: AgentRecommendation | null;
      error: string | null;
    },
  ): Promise<void>;
  listAgentRuns(rfqId: string): Promise<AgentRunRow[]>;
  // purchase orders
  policy(): Promise<PolicyTier[]>;
  createPo(input: NewPo): Promise<string>;
  lockPo(id: string): Promise<PoHeader | null>;
  getPo(id: string): Promise<PoDetail | null>;
  listPos(): Promise<PoSummary[]>;
  insertSteps(poId: string, levels: number): Promise<void>;
  decideStep(
    poId: string,
    stepNo: number,
    approverId: string,
    status: 'approved' | 'rejected',
    comment: string,
  ): Promise<boolean>;
  setPoStatus(
    id: string,
    status: PoStatus,
    extra?: { issuedAt?: Date; promisedDate?: string },
  ): Promise<void>;
  insertDispatch(poId: string, toEmail: string, subject: string, body: string): Promise<void>;
  // receiving
  insertReceipt(input: {
    poId: string;
    receivedBy: string;
    receivedAt: Date;
    note: string;
    lines: { poLineId: string; quantity: number }[];
  }): Promise<string>;
  poLineProgress(
    poId: string,
    lock?: boolean,
  ): Promise<
    {
      poLineId: string;
      lineNo: number;
      orderedQty: number;
      unitPriceMinor: Minor;
      requiresReceipt: boolean;
      receivedQty: number;
      invoicedQty: number;
    }[]
  >;
  // invoices
  toleranceFor(supplierId: string): Promise<ToleranceRule>;
  getTolerances(): Promise<
    {
      supplierId: string | null;
      supplierName: string | null;
      pricePct: number;
      priceAbsMinor: Minor;
      qtyPct: number;
    }[]
  >;
  upsertTolerance(supplierId: string | null, rule: ToleranceRule): Promise<void>;
  insertInvoice(input: NewInvoice): Promise<string>;
  getInvoice(id: string): Promise<InvoiceView | null>;
  listInvoices(status?: string): Promise<InvoiceView[]>;
  resolveInvoice(
    id: string,
    resolvedBy: string,
    status: 'approved' | 'rejected',
    reason: string,
  ): Promise<boolean>;
  // reporting and audit
  spendBySupplier(): Promise<SpendRow[]>;
  supplierPerformance(): Promise<SupplierPerformanceRow[]>;
  overview(): Promise<Overview>;
  audit(entry: AuditEntry): Promise<void>;
  auditTrail(
    entity: string,
    entityId: string,
  ): Promise<
    {
      id: number;
      actorKind: string;
      actorId: string | null;
      action: string;
      data: Record<string, unknown>;
      at: Date;
    }[]
  >;
}

export interface UnitOfWork {
  run<T>(work: (repo: Repo) => Promise<T>): Promise<T>;
  /** Reads outside a transaction. */
  read: Repo;
}
