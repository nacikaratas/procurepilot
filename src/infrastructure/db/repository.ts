import { Kysely, sql, Transaction } from 'kysely';
import {
  AgentRunRow,
  ApprovalStepView,
  AuditEntry,
  InvoiceLineView,
  InvoiceView,
  NewInvoice,
  NewPo,
  Overview,
  PoDetail,
  PoHeader,
  PoLineView,
  PoSummary,
  QuoteRow,
  ReceiptView,
  Repo,
  RequisitionView,
  RfqDetail,
  SpendRow,
  SupplierPerformanceRow,
  SupplierRow,
  UserRow,
} from '../../application/ports';
import { PolicyTier } from '../../domain/approval-policy';
import { ToleranceRule } from '../../domain/matching';
import { PoStatus } from '../../domain/po-state';
import { SupplierHistory } from '../../domain/scoring';
import { AgentRecommendation, AgentStep } from '../../domain/agent';
import { Database } from './database';

type Executor = Kysely<Database> | Transaction<Database>;
type Row = Record<string, unknown>;
type Query = ReturnType<typeof sql>;

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const json = (v: unknown) => sql`${JSON.stringify(v)}::jsonb`;

const HEADER_SQL = sql`
  SELECT po.*, s.name AS supplier_name, s.email AS supplier_email, s.tax_id AS supplier_tax_id,
         s.payment_terms_days AS supplier_terms, s.active AS supplier_active,
         r.name AS requester_name, b.name AS buyer_name
    FROM purchase_orders po
    JOIN suppliers s ON s.id = po.supplier_id
    JOIN users r ON r.id = po.requested_by
    LEFT JOIN users b ON b.id = po.created_by`;

/** PostgreSQL adapter. Plain SQL on purpose: constraints, locks, window functions and views are the point. */
export class KyselyRepo implements Repo {
  constructor(private readonly db: Executor) {}

  private async rows<T = Row>(query: Query): Promise<T[]> {
    const result = await query.execute(this.db);
    return result.rows as T[];
  }

  private async one<T = Row>(query: Query): Promise<T | null> {
    return (await this.rows<T>(query))[0] ?? null;
  }

  // ---- directory -----------------------------------------------------------------------------------------------------
  private toUser = (r: Row): UserRow => ({
    id: r.id as string,
    name: r.name as string,
    email: r.email as string,
    role: r.role as UserRow['role'],
    approvalLevel: num(r.approval_level),
  });

  async getUser(id: string): Promise<UserRow | null> {
    const r = await this.one(
      sql`SELECT id, name, email, role, approval_level FROM users WHERE id = ${id}`,
    );
    return r ? this.toUser(r) : null;
  }

  async listUsers(): Promise<UserRow[]> {
    const rows = await this.rows(
      sql`SELECT id, name, email, role, approval_level FROM users ORDER BY role, approval_level, name`,
    );
    return rows.map(this.toUser);
  }

  private toSupplier = (r: Row): SupplierRow => ({
    id: r.id as string,
    name: r.name as string,
    email: r.email as string,
    taxId: r.tax_id as string,
    paymentTermsDays: num(r.payment_terms_days),
    active: r.active as boolean,
  });

  async listSuppliers(): Promise<SupplierRow[]> {
    return (await this.rows(sql`SELECT * FROM suppliers ORDER BY name`)).map(this.toSupplier);
  }

  async getSupplier(id: string): Promise<SupplierRow | null> {
    const r = await this.one(sql`SELECT * FROM suppliers WHERE id = ${id}`);
    return r ? this.toSupplier(r) : null;
  }

  // ---- requisitions and sourcing -------------------------------------------------------------------------------------
  async createRequisition(input: Parameters<Repo['createRequisition']>[0]): Promise<string> {
    const head = await this.one<{ id: string }>(sql`
      INSERT INTO requisitions (requested_by, department, justification)
      VALUES (${input.requestedBy}, ${input.department}, ${input.justification}) RETURNING id`);
    const id = head!.id;
    let lineNo = 1;
    for (const l of input.lines) {
      await sql`INSERT INTO requisition_lines (requisition_id, line_no, description, quantity, est_unit_price_minor)
                VALUES (${id}, ${lineNo++}, ${l.description}, ${l.quantity}, ${l.estUnitPriceMinor})`.execute(
        this.db,
      );
    }
    return id;
  }

  private async requisitions(where: Query): Promise<RequisitionView[]> {
    const heads = await this.rows(sql`
      SELECT r.id, r.number, r.department, r.justification, r.status, r.created_at, r.requested_by AS user_id,
             u.name AS user_name, f.id AS rfq_id
        FROM requisitions r JOIN users u ON u.id = r.requested_by LEFT JOIN rfqs f ON f.requisition_id = r.id
       WHERE ${where} ORDER BY r.number DESC`);
    if (heads.length === 0) return [];
    const lines = await this.rows(sql`
      SELECT id, requisition_id, line_no, description, quantity, est_unit_price_minor
        FROM requisition_lines WHERE requisition_id = ANY(${heads.map((h) => h.id as string)}::uuid[])
       ORDER BY requisition_id, line_no`);
    return heads.map((h) => ({
      id: h.id as string,
      number: num(h.number),
      requestedBy: { id: h.user_id as string, name: h.user_name as string },
      department: h.department as string,
      justification: h.justification as string,
      status: h.status as RequisitionView['status'],
      createdAt: h.created_at as Date,
      rfqId: (h.rfq_id as string | null) ?? null,
      lines: lines
        .filter((l) => l.requisition_id === h.id)
        .map((l) => ({
          id: l.id as string,
          lineNo: num(l.line_no),
          description: l.description as string,
          quantity: num(l.quantity),
          estUnitPriceMinor: num(l.est_unit_price_minor),
        })),
    }));
  }

  async getRequisition(id: string): Promise<RequisitionView | null> {
    return (await this.requisitions(sql`r.id = ${id}`))[0] ?? null;
  }

  async listRequisitions(): Promise<RequisitionView[]> {
    return this.requisitions(sql`true`);
  }

  async setRequisitionStatus(id: string, status: RequisitionView['status']): Promise<void> {
    await sql`UPDATE requisitions SET status = ${status} WHERE id = ${id}`.execute(this.db);
  }

  async createRfq(input: Parameters<Repo['createRfq']>[0]): Promise<string> {
    const head = await this.one<{ id: string }>(sql`
      INSERT INTO rfqs (requisition_id, due_date, currency, created_by)
      VALUES (${input.requisitionId}, ${input.dueDate}::date, ${input.currency}, ${input.createdBy}) RETURNING id`);
    for (const supplierId of input.supplierIds) {
      await sql`INSERT INTO rfq_suppliers (rfq_id, supplier_id) VALUES (${head!.id}, ${supplierId})`.execute(
        this.db,
      );
    }
    return head!.id;
  }

  async getRfq(id: string): Promise<RfqDetail | null> {
    const h = await this.one(sql`
      SELECT f.id, f.number, f.status, f.currency, f.due_date, f.created_at, f.requisition_id, q.number AS requisition_number,
             q.department, q.justification, u.id AS user_id, u.name AS user_name
        FROM rfqs f JOIN requisitions q ON q.id = f.requisition_id JOIN users u ON u.id = q.requested_by
       WHERE f.id = ${id}`);
    if (!h) return null;
    const lines = await this.rows(sql`
      SELECT id, line_no, description, quantity FROM requisition_lines
       WHERE requisition_id = ${h.requisition_id as string} ORDER BY line_no`);
    const invited = await this.rows(sql`
      SELECT s.id, s.name FROM rfq_suppliers rs JOIN suppliers s ON s.id = rs.supplier_id WHERE rs.rfq_id = ${id} ORDER BY s.name`);
    const quotes = await this.rows(sql`
      SELECT q.id, q.supplier_id, s.name AS supplier_name, s.active, q.lead_time_days, q.payment_terms_days, q.valid_until,
             q.notes, q.submitted_at
        FROM quotes q JOIN suppliers s ON s.id = q.supplier_id WHERE q.rfq_id = ${id} ORDER BY s.name`);
    const prices =
      quotes.length === 0
        ? []
        : await this.rows(sql`
            SELECT quote_id, requisition_line_id, unit_price_minor FROM quote_lines
             WHERE quote_id = ANY(${quotes.map((q) => q.id as string)}::uuid[])`);
    return {
      id: h.id as string,
      number: num(h.number),
      status: h.status as RfqDetail['status'],
      currency: (h.currency as string).trim(),
      dueDate: h.due_date as string,
      createdAt: h.created_at as Date,
      requisitionId: h.requisition_id as string,
      requisitionNumber: num(h.requisition_number),
      requestedBy: { id: h.user_id as string, name: h.user_name as string },
      department: h.department as string,
      justification: h.justification as string,
      lines: lines.map((l) => ({
        id: l.id as string,
        lineNo: num(l.line_no),
        description: l.description as string,
        quantity: num(l.quantity),
      })),
      invited: invited.map((i) => ({ id: i.id as string, name: i.name as string })),
      quotes: quotes.map((q): QuoteRow => ({
        id: q.id as string,
        supplierId: q.supplier_id as string,
        supplierName: q.supplier_name as string,
        supplierActive: q.active as boolean,
        leadTimeDays: num(q.lead_time_days),
        paymentTermsDays: num(q.payment_terms_days),
        validUntil: q.valid_until as string,
        notes: q.notes as string,
        submittedAt: q.submitted_at as Date,
        prices: Object.fromEntries(
          prices
            .filter((p) => p.quote_id === q.id)
            .map((p) => [p.requisition_line_id as string, num(p.unit_price_minor)]),
        ),
      })),
    };
  }

  async listRfqs() {
    const rows = await this.rows(sql`
      SELECT f.id, f.number, f.status, f.due_date, q.number AS requisition_number, q.department
        FROM rfqs f JOIN requisitions q ON q.id = f.requisition_id ORDER BY f.number DESC`);
    return rows.map((r) => ({
      id: r.id as string,
      number: num(r.number),
      status: r.status as RfqDetail['status'],
      requisitionNumber: num(r.requisition_number),
      department: r.department as string,
      dueDate: r.due_date as string,
    }));
  }

  async setRfqStatus(id: string, status: RfqDetail['status']): Promise<void> {
    await sql`UPDATE rfqs SET status = ${status} WHERE id = ${id}`.execute(this.db);
  }

  async insertQuote(input: Parameters<Repo['insertQuote']>[0]): Promise<string> {
    const head = await this.one<{ id: string }>(sql`
      INSERT INTO quotes (rfq_id, supplier_id, lead_time_days, payment_terms_days, valid_until, notes)
      VALUES (${input.rfqId}, ${input.supplierId}, ${input.leadTimeDays}, ${input.paymentTermsDays}, ${input.validUntil}::date, ${input.notes})
      RETURNING id`);
    for (const p of input.prices) {
      await sql`INSERT INTO quote_lines (quote_id, requisition_line_id, unit_price_minor)
                VALUES (${head!.id}, ${p.requisitionLineId}, ${p.unitPriceMinor})`.execute(this.db);
    }
    return head!.id;
  }

  async supplierHistory(supplierIds?: string[]): Promise<SupplierHistory[]> {
    const rows = await this.rows(sql`
      SELECT supplier_id, delivered_orders, on_time_rate, exception_rate, avg_price_variance
        FROM v_supplier_performance
       WHERE ${supplierIds ? sql`supplier_id = ANY(${supplierIds}::uuid[])` : sql`true`}`);
    return rows.map((r) => ({
      supplierId: r.supplier_id as string,
      deliveredOrders: num(r.delivered_orders),
      onTimeRate: numOrNull(r.on_time_rate),
      exceptionRate: numOrNull(r.exception_rate),
      avgPriceVariance: numOrNull(r.avg_price_variance),
    }));
  }

  // ---- agent ---------------------------------------------------------------------------------------------------------
  async startAgentRun(input: {
    rfqId: string;
    requestedBy: string;
    provider: string;
  }): Promise<string> {
    const r = await this.one<{ id: string }>(sql`
      INSERT INTO agent_runs (rfq_id, requested_by, provider)
      VALUES (${input.rfqId}, ${input.requestedBy}, ${input.provider}) RETURNING id`);
    return r!.id;
  }

  async finishAgentRun(
    id: string,
    input: {
      status: 'completed' | 'failed';
      steps: AgentStep[];
      recommendation: AgentRecommendation | null;
      error: string | null;
    },
  ): Promise<void> {
    await sql`UPDATE agent_runs SET status = ${input.status}, steps = ${json(input.steps)},
              recommendation = ${input.recommendation ? json(input.recommendation) : null}, error = ${input.error}
              WHERE id = ${id}`.execute(this.db);
  }

  async listAgentRuns(rfqId: string): Promise<AgentRunRow[]> {
    const rows = await this.rows(
      sql`SELECT * FROM agent_runs WHERE rfq_id = ${rfqId} ORDER BY created_at DESC`,
    );
    return rows.map((r) => ({
      id: r.id as string,
      rfqId: r.rfq_id as string,
      provider: r.provider as string,
      status: r.status as AgentRunRow['status'],
      steps: r.steps as AgentStep[],
      recommendation: (r.recommendation as AgentRecommendation | null) ?? null,
      error: (r.error as string | null) ?? null,
      createdAt: r.created_at as Date,
    }));
  }

  // ---- purchase orders -----------------------------------------------------------------------------------------------
  async policy(): Promise<PolicyTier[]> {
    const rows = await this.rows(
      sql`SELECT up_to_minor, levels FROM approval_policy ORDER BY up_to_minor NULLS LAST`,
    );
    return rows.map((r) => ({ upToMinor: numOrNull(r.up_to_minor), levels: num(r.levels) }));
  }

  async createPo(input: NewPo): Promise<string> {
    const total = input.lines.reduce((t, l) => t + l.quantity * l.unitPriceMinor, 0);
    const head = await this.one<{ id: string }>(sql`
      INSERT INTO purchase_orders (rfq_id, supplier_id, requested_by, created_by, created_by_agent, agent_run_id, currency,
                                   total_minor, lead_time_days, payment_terms_days, rationale, scorecard_rank)
      VALUES (${input.rfqId}, ${input.supplierId}, ${input.requestedBy}, ${input.createdBy}, ${input.createdBy === null},
              ${input.agentRunId}, ${input.currency}, ${total}, ${input.leadTimeDays}, ${input.paymentTermsDays}, ${input.rationale}, ${input.scorecardRank})
      RETURNING id`);
    let lineNo = 1;
    for (const l of input.lines) {
      await sql`INSERT INTO po_lines (po_id, line_no, description, quantity, unit_price_minor)
                VALUES (${head!.id}, ${lineNo++}, ${l.description}, ${l.quantity}, ${l.unitPriceMinor})`.execute(
        this.db,
      );
    }
    return head!.id;
  }

  private toHeader = (r: Row): PoHeader => ({
    id: r.id as string,
    number: num(r.number),
    status: r.status as PoStatus,
    rfqId: (r.rfq_id as string | null) ?? null,
    supplier: {
      id: r.supplier_id as string,
      name: r.supplier_name as string,
      email: r.supplier_email as string,
      taxId: r.supplier_tax_id as string,
      paymentTermsDays: num(r.supplier_terms),
      active: r.supplier_active as boolean,
    },
    requestedBy: { id: r.requested_by as string, name: r.requester_name as string },
    createdBy: r.created_by ? { id: r.created_by as string, name: r.buyer_name as string } : null,
    createdByAgent: r.created_by_agent as boolean,
    agentRunId: (r.agent_run_id as string | null) ?? null,
    rationale: r.rationale as string,
    scorecardRank: numOrNull(r.scorecard_rank),
    currency: (r.currency as string).trim(),
    totalMinor: num(r.total_minor),
    leadTimeDays: num(r.lead_time_days),
    paymentTermsDays: num(r.payment_terms_days),
    promisedDate: (r.promised_date as string | null) ?? null,
    createdAt: r.created_at as Date,
    issuedAt: (r.issued_at as Date | null) ?? null,
  });

  async lockPo(id: string): Promise<PoHeader | null> {
    // the lock is taken on the PO row alone; the joins are for display only
    await sql`SELECT 1 FROM purchase_orders WHERE id = ${id} FOR UPDATE`.execute(this.db);
    const r = await this.one(sql`${HEADER_SQL} WHERE po.id = ${id}`);
    return r ? this.toHeader(r) : null;
  }

  async getPo(id: string): Promise<PoDetail | null> {
    const r = await this.one(sql`${HEADER_SQL} WHERE po.id = ${id}`);
    if (!r) return null;
    const header = this.toHeader(r);
    const lines = await this.rows(sql`
      SELECT line_no, po_line_id, description, ordered_qty, unit_price_minor, requires_receipt, over_receipt_pct,
             received_qty, invoiced_qty
        FROM v_po_line_status WHERE po_id = ${id} ORDER BY line_no`);
    const steps = await this.rows(sql`
      SELECT a.step_no, a.required_level, a.status, a.comment, a.decided_at, u.id AS user_id, u.name AS user_name
        FROM approval_steps a LEFT JOIN users u ON u.id = a.approver_id WHERE a.po_id = ${id} ORDER BY a.step_no`);
    const receipts = await this.rows(sql`
      SELECT g.id, g.number, g.received_at, g.note, u.name AS receiver
        FROM goods_receipts g JOIN users u ON u.id = g.received_by WHERE g.po_id = ${id} ORDER BY g.number`);
    const receiptLines =
      receipts.length === 0
        ? []
        : await this.rows(sql`
            SELECT receipt_id, po_line_id, quantity FROM goods_receipt_lines
             WHERE receipt_id = ANY(${receipts.map((x) => x.id as string)}::uuid[])`);
    const dispatch = await this.one(
      sql`SELECT to_email, subject, queued_at FROM po_dispatches WHERE po_id = ${id}`,
    );
    const invoices = await this.invoices(sql`i.po_id = ${id}`);
    const need = await this.one(sql`SELECT required_levels(${header.totalMinor}::bigint) AS n`);
    return {
      ...header,
      lines: lines.map((l): PoLineView => ({
        id: l.po_line_id as string,
        lineNo: num(l.line_no),
        description: l.description as string,
        quantity: num(l.ordered_qty),
        unitPriceMinor: num(l.unit_price_minor),
        requiresReceipt: l.requires_receipt as boolean,
        overReceiptPct: Number(l.over_receipt_pct),
        receivedQty: num(l.received_qty),
        invoicedQty: num(l.invoiced_qty),
      })),
      steps: steps.map((s): ApprovalStepView => ({
        stepNo: num(s.step_no),
        requiredLevel: num(s.required_level),
        status: s.status as ApprovalStepView['status'],
        approver: s.user_id ? { id: s.user_id as string, name: s.user_name as string } : null,
        comment: s.comment as string,
        decidedAt: (s.decided_at as Date | null) ?? null,
      })),
      requiredLevels: num(need?.n),
      receipts: receipts.map((g): ReceiptView => ({
        id: g.id as string,
        number: num(g.number),
        receivedAt: g.received_at as Date,
        receivedBy: g.receiver as string,
        note: g.note as string,
        lines: receiptLines
          .filter((x) => x.receipt_id === g.id)
          .map((x) => ({ poLineId: x.po_line_id as string, quantity: num(x.quantity) })),
      })),
      invoices,
      dispatch: dispatch
        ? {
            toEmail: dispatch.to_email as string,
            subject: dispatch.subject as string,
            queuedAt: dispatch.queued_at as Date,
          }
        : null,
    };
  }

  async listPos(): Promise<PoSummary[]> {
    const rows = await this.rows(sql`
      SELECT po.id, po.number, po.status, po.total_minor, po.currency, po.created_by_agent, po.created_at, s.name AS supplier_name,
             (SELECT count(*) FILTER (WHERE a.status = 'approved') || '/' || count(*) FROM approval_steps a WHERE a.po_id = po.id) AS approvals
        FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id ORDER BY po.number DESC`);
    return rows.map((r) => ({
      id: r.id as string,
      number: num(r.number),
      status: r.status as PoStatus,
      supplierName: r.supplier_name as string,
      totalMinor: num(r.total_minor),
      currency: (r.currency as string).trim(),
      createdByAgent: r.created_by_agent as boolean,
      createdAt: r.created_at as Date,
      approvals: (r.approvals as string | null) ?? '0/0',
    }));
  }

  async insertSteps(poId: string, levels: number): Promise<void> {
    for (let step = 1; step <= levels; step++) {
      await sql`INSERT INTO approval_steps (po_id, step_no, required_level) VALUES (${poId}, ${step}, ${step})`.execute(
        this.db,
      );
    }
  }

  async decideStep(
    poId: string,
    stepNo: number,
    approverId: string,
    status: 'approved' | 'rejected',
    comment: string,
  ): Promise<boolean> {
    // WHERE status = 'pending': of two concurrent decisions on one step exactly one updates a row
    const result = await sql`
      UPDATE approval_steps SET status = ${status}, approver_id = ${approverId}, comment = ${comment}, decided_at = now()
       WHERE po_id = ${poId} AND step_no = ${stepNo} AND status = 'pending'`.execute(this.db);
    return Number(result.numAffectedRows ?? 0) === 1;
  }

  async setPoStatus(
    id: string,
    status: PoStatus,
    extra: { issuedAt?: Date; promisedDate?: string } = {},
  ): Promise<void> {
    await sql`UPDATE purchase_orders SET status = ${status},
              issued_at = COALESCE(${extra.issuedAt?.toISOString() ?? null}::timestamptz, issued_at),
              promised_date = COALESCE(${extra.promisedDate ?? null}::date, promised_date)
              WHERE id = ${id}`.execute(this.db);
  }

  async insertDispatch(
    poId: string,
    toEmail: string,
    subject: string,
    body: string,
  ): Promise<void> {
    await sql`INSERT INTO po_dispatches (po_id, to_email, subject, body)
              VALUES (${poId}, ${toEmail}, ${subject}, ${body})`.execute(this.db);
  }

  // ---- receiving -----------------------------------------------------------------------------------------------------
  async insertReceipt(input: Parameters<Repo['insertReceipt']>[0]): Promise<string> {
    const head = await this.one<{ id: string }>(sql`
      INSERT INTO goods_receipts (po_id, received_by, received_at, note)
      VALUES (${input.poId}, ${input.receivedBy}, ${input.receivedAt.toISOString()}::timestamptz, ${input.note}) RETURNING id`);
    for (const l of input.lines) {
      await sql`INSERT INTO goods_receipt_lines (receipt_id, po_line_id, quantity)
                VALUES (${head!.id}, ${l.poLineId}, ${l.quantity})`.execute(this.db);
    }
    return head!.id;
  }

  async poLineProgress(poId: string, lock = false) {
    if (lock)
      await sql`SELECT 1 FROM po_lines WHERE po_id = ${poId} ORDER BY id FOR UPDATE`.execute(
        this.db,
      );
    const rows = await this.rows(sql`
      SELECT po_line_id, line_no, ordered_qty, unit_price_minor, requires_receipt, received_qty, invoiced_qty
        FROM v_po_line_status WHERE po_id = ${poId} ORDER BY line_no`);
    return rows.map((r) => ({
      poLineId: r.po_line_id as string,
      lineNo: num(r.line_no),
      orderedQty: num(r.ordered_qty),
      unitPriceMinor: num(r.unit_price_minor),
      requiresReceipt: r.requires_receipt as boolean,
      receivedQty: num(r.received_qty),
      invoicedQty: num(r.invoiced_qty),
    }));
  }

  // ---- invoices ------------------------------------------------------------------------------------------------------
  async toleranceFor(supplierId: string): Promise<ToleranceRule> {
    const r = await this.one(sql`
      SELECT price_pct, price_abs_minor, qty_pct FROM tolerance_rules
       WHERE supplier_id = ${supplierId} OR supplier_id IS NULL ORDER BY supplier_id NULLS LAST LIMIT 1`);
    return {
      pricePct: Number(r?.price_pct ?? 0),
      priceAbsMinor: num(r?.price_abs_minor),
      qtyPct: Number(r?.qty_pct ?? 0),
    };
  }

  async getTolerances() {
    const rows = await this.rows(sql`
      SELECT t.supplier_id, s.name, t.price_pct, t.price_abs_minor, t.qty_pct
        FROM tolerance_rules t LEFT JOIN suppliers s ON s.id = t.supplier_id ORDER BY t.supplier_id NULLS FIRST, s.name`);
    return rows.map((r) => ({
      supplierId: (r.supplier_id as string | null) ?? null,
      supplierName: (r.name as string | null) ?? null,
      pricePct: Number(r.price_pct),
      priceAbsMinor: num(r.price_abs_minor),
      qtyPct: Number(r.qty_pct),
    }));
  }

  async upsertTolerance(supplierId: string | null, rule: ToleranceRule): Promise<void> {
    if (supplierId === null) {
      await sql`UPDATE tolerance_rules SET price_pct = ${rule.pricePct}, price_abs_minor = ${rule.priceAbsMinor}, qty_pct = ${rule.qtyPct}
                WHERE supplier_id IS NULL`.execute(this.db);
      return;
    }
    await sql`INSERT INTO tolerance_rules (supplier_id, price_pct, price_abs_minor, qty_pct)
              VALUES (${supplierId}, ${rule.pricePct}, ${rule.priceAbsMinor}, ${rule.qtyPct})
              ON CONFLICT (supplier_id) DO UPDATE SET price_pct = EXCLUDED.price_pct,
                price_abs_minor = EXCLUDED.price_abs_minor, qty_pct = EXCLUDED.qty_pct`.execute(
      this.db,
    );
  }

  async insertInvoice(input: NewInvoice): Promise<string> {
    const head = await this.one<{ id: string }>(sql`
      INSERT INTO invoices (supplier_id, po_id, invoice_number, invoice_date, currency, total_minor, status, match_decision, registered_by)
      VALUES (${input.supplierId}, ${input.poId}, ${input.invoiceNumber}, ${input.invoiceDate}::date, ${input.currency},
              ${input.totalMinor}, ${input.status}, ${input.matchDecision}, ${input.registeredBy}) RETURNING id`);
    for (const l of input.lines) {
      await sql`INSERT INTO invoice_lines (invoice_id, po_line_id, quantity, unit_price_minor, result, price_variance_minor, detail)
                VALUES (${head!.id}, ${l.poLineId}, ${l.quantity}, ${l.unitPriceMinor}, ${l.result}, ${l.priceVarianceMinor}, ${json(l.detail)})`.execute(
        this.db,
      );
    }
    return head!.id;
  }

  private async invoices(where: Query): Promise<InvoiceView[]> {
    const heads = await this.rows(sql`
      SELECT i.*, s.name AS supplier_name, po.number AS po_number, reg.name AS registrar, res.name AS resolver
        FROM invoices i JOIN suppliers s ON s.id = i.supplier_id JOIN purchase_orders po ON po.id = i.po_id
        JOIN users reg ON reg.id = i.registered_by LEFT JOIN users res ON res.id = i.resolved_by
       WHERE ${where} ORDER BY i.number DESC`);
    if (heads.length === 0) return [];
    const lines = await this.rows(sql`
      SELECT il.*, pl.line_no, pl.description, pl.unit_price_minor AS po_price
        FROM invoice_lines il JOIN po_lines pl ON pl.id = il.po_line_id
       WHERE il.invoice_id = ANY(${heads.map((h) => h.id as string)}::uuid[]) ORDER BY pl.line_no`);
    return heads.map((h): InvoiceView => ({
      id: h.id as string,
      number: num(h.number),
      invoiceNumber: h.invoice_number as string,
      supplier: { id: h.supplier_id as string, name: h.supplier_name as string },
      poId: h.po_id as string,
      poNumber: num(h.po_number),
      invoiceDate: h.invoice_date as string,
      currency: (h.currency as string).trim(),
      totalMinor: num(h.total_minor),
      status: h.status as InvoiceView['status'],
      matchDecision: h.match_decision as InvoiceView['matchDecision'],
      registeredBy: h.registrar as string,
      registeredById: h.registered_by as string,
      registeredAt: h.registered_at as Date,
      resolvedBy: (h.resolver as string | null) ?? null,
      resolutionReason: (h.resolution_reason as string | null) ?? null,
      resolvedAt: (h.resolved_at as Date | null) ?? null,
      lines: lines
        .filter((l) => l.invoice_id === h.id)
        .map((l): InvoiceLineView => ({
          poLineId: l.po_line_id as string,
          lineNo: num(l.line_no),
          description: l.description as string,
          quantity: num(l.quantity),
          unitPriceMinor: num(l.unit_price_minor),
          poUnitPriceMinor: num(l.po_price),
          result: l.result as InvoiceLineView['result'],
          priceVarianceMinor: num(l.price_variance_minor),
          detail: l.detail as InvoiceLineView['detail'],
        })),
    }));
  }

  async getInvoice(id: string): Promise<InvoiceView | null> {
    return (await this.invoices(sql`i.id = ${id}`))[0] ?? null;
  }

  async listInvoices(status?: string): Promise<InvoiceView[]> {
    return this.invoices(status ? sql`i.status = ${status}` : sql`true`);
  }

  async resolveInvoice(
    id: string,
    resolvedBy: string,
    status: 'approved' | 'rejected',
    reason: string,
  ): Promise<boolean> {
    const result = await sql`
      UPDATE invoices SET status = ${status}, resolved_by = ${resolvedBy}, resolution_reason = ${reason}, resolved_at = now()
       WHERE id = ${id} AND status = 'exception'`.execute(this.db);
    return Number(result.numAffectedRows ?? 0) === 1;
  }

  // ---- reporting and audit -------------------------------------------------------------------------------------------
  async spendBySupplier(): Promise<SpendRow[]> {
    const rows = await this.rows(sql`
      WITH committed AS (
        SELECT supplier_id, count(*) AS orders, COALESCE(SUM(total_minor), 0)::bigint AS committed_minor
          FROM purchase_orders WHERE status IN ('issued', 'partially_received', 'received') GROUP BY supplier_id
      ), billed AS (
        SELECT supplier_id, COALESCE(SUM(total_minor), 0)::bigint AS invoiced_minor
          FROM invoices WHERE status = 'approved' GROUP BY supplier_id
      )
      SELECT s.id, s.name, COALESCE(c.orders, 0) AS orders, COALESCE(c.committed_minor, 0) AS committed_minor,
             COALESCE(b.invoiced_minor, 0) AS invoiced_minor,
             ROUND(100.0 * COALESCE(c.committed_minor, 0) / NULLIF(SUM(COALESCE(c.committed_minor, 0)) OVER (), 0), 1) AS share_pct
        FROM suppliers s LEFT JOIN committed c ON c.supplier_id = s.id LEFT JOIN billed b ON b.supplier_id = s.id
       ORDER BY committed_minor DESC, s.name`);
    return rows.map((r) => ({
      supplierId: r.id as string,
      supplierName: r.name as string,
      orders: num(r.orders),
      committedMinor: num(r.committed_minor),
      invoicedMinor: num(r.invoiced_minor),
      sharePct: numOrNull(r.share_pct),
    }));
  }

  async supplierPerformance(): Promise<SupplierPerformanceRow[]> {
    const rows = await this.rows(sql`SELECT * FROM v_supplier_performance ORDER BY name`);
    return rows.map((r) => ({
      supplierId: r.supplier_id as string,
      name: r.name as string,
      deliveredOrders: num(r.delivered_orders),
      onTimeRate: numOrNull(r.on_time_rate),
      avgDaysLate: numOrNull(r.avg_days_late),
      invoices: num(r.invoices),
      exceptionRate: numOrNull(r.exception_rate),
      avgPriceVariance: numOrNull(r.avg_price_variance),
    }));
  }

  async overview(): Promise<Overview> {
    const po = await this.rows(
      sql`SELECT status, count(*) AS n FROM purchase_orders GROUP BY status`,
    );
    const inv = await this.rows(sql`SELECT status, count(*) AS n FROM invoices GROUP BY status`);
    const open = await this.one(sql`SELECT count(*) AS n FROM rfqs WHERE status = 'open'`);
    const drafts = await this.one(
      sql`SELECT count(*) AS n FROM purchase_orders WHERE created_by_agent AND status = 'draft'`,
    );
    return {
      poByStatus: Object.fromEntries(po.map((r) => [r.status as string, num(r.n)])),
      invoicesByStatus: Object.fromEntries(inv.map((r) => [r.status as string, num(r.n)])),
      openRfqs: num(open?.n),
      agentDrafts: num(drafts?.n),
    };
  }

  async audit(e: AuditEntry): Promise<void> {
    await sql`INSERT INTO audit_log (actor_kind, actor_id, action, entity, entity_id, data)
              VALUES (${e.actorKind}, ${e.actorId}, ${e.action}, ${e.entity}, ${e.entityId}, ${json(e.data ?? {})})`.execute(
      this.db,
    );
  }

  async auditTrail(entity: string, entityId: string) {
    const rows = await this.rows(sql`
      SELECT id, actor_kind, actor_id, action, data, at FROM audit_log WHERE entity = ${entity} AND entity_id = ${entityId} ORDER BY id`);
    return rows.map((r) => ({
      id: num(r.id),
      actorKind: r.actor_kind as string,
      actorId: (r.actor_id as string | null) ?? null,
      action: r.action as string,
      data: r.data as Record<string, unknown>,
      at: r.at as Date,
    }));
  }
}
