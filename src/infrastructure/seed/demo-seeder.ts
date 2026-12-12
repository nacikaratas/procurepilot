import { Kysely, sql, Transaction } from 'kysely';
import { Clock } from '../../application/ports';
import { Database } from '../db/database';

interface SupplierProfile {
  name: string;
  taxId: string;
  email: string;
  paymentTerms: number;
  orders: number;
  latePattern: (i: number) => number; // days late for order i (0 = on time)
  invoiceMarkupPct: number;
}

// Track records the sourcing agent will see. Carpathian has no history on purpose (a new supplier).
const SUPPLIERS: SupplierProfile[] = [
  {
    name: 'Alpine Office Supply',
    taxId: 'AT-U10000001',
    email: 'orders@alpine-office.example',
    paymentTerms: 30,
    orders: 8,
    latePattern: (i) => (i % 2 === 0 ? 3 + i : 0),
    invoiceMarkupPct: 4,
  },
  {
    name: 'Bosphorus Trading',
    taxId: 'TR-1000000002',
    email: 'sales@bosphorus-trading.example',
    paymentTerms: 45,
    orders: 10,
    latePattern: (i) => (i === 3 ? 2 : 0),
    invoiceMarkupPct: 0.5,
  },
  {
    name: 'Nordic Parts',
    taxId: 'SE-5560000003',
    email: 'po@nordic-parts.example',
    paymentTerms: 30,
    orders: 8,
    latePattern: () => 0,
    invoiceMarkupPct: 0,
  },
  {
    name: 'Danube Logistics',
    taxId: 'HU-10000004',
    email: 'desk@danube-logistics.example',
    paymentTerms: 60,
    orders: 8,
    latePattern: (i) => (i === 2 || i === 5 ? 4 : 0),
    invoiceMarkupPct: 1,
  },
  {
    name: 'Carpathian Wholesale',
    taxId: 'RO-10000005',
    email: 'quotes@carpathian.example',
    paymentTerms: 30,
    orders: 0,
    latePattern: () => 0,
    invoiceMarkupPct: 0,
  },
];

const USERS = [
  { name: 'Ayşe Demir', email: 'ayse.demir@ledgerline.example', role: 'requester', level: 0 },
  { name: 'Mert Kaya', email: 'mert.kaya@ledgerline.example', role: 'buyer', level: 0 },
  { name: 'Selin Aydın', email: 'selin.aydin@ledgerline.example', role: 'approver', level: 1 },
  { name: 'Burak Yıldız', email: 'burak.yildiz@ledgerline.example', role: 'approver', level: 2 },
  { name: 'Deniz Çelik', email: 'deniz.celik@ledgerline.example', role: 'approver', level: 3 },
  { name: 'Kaan Arslan', email: 'kaan.arslan@ledgerline.example', role: 'approver', level: 4 },
  { name: 'Emre Şahin', email: 'emre.sahin@ledgerline.example', role: 'receiver', level: 0 },
  { name: 'Zeynep Acar', email: 'zeynep.acar@ledgerline.example', role: 'ap_clerk', level: 0 },
  { name: 'Okan Polat', email: 'okan.polat@ledgerline.example', role: 'ap_clerk', level: 0 },
];

const HISTORY_UNIT_PRICE = 20_000;
const HISTORY_QTY = 10;
const LEAD_DAYS = 10;

/**
 * Loads a demo company: users, suppliers and a past of delivered and invoiced orders (the "track record" the agent's
 * scorecard uses). The history is an IMPORT: it is written with triggers off (session_replication_role = replica),
 * which needs a superuser, exactly like a real data migration of legacy orders would.
 */
export class DemoSeeder {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly clock: Clock,
  ) {}

  async seed(): Promise<{ seeded: boolean }> {
    const exists = await sql<{ n: string }>`SELECT count(*) AS n FROM users`.execute(this.db);
    if (Number(exists.rows[0]?.n ?? 0) > 0) return { seeded: false };
    await this.db.transaction().execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx);
      const ids = await this.insertDirectory(trx);
      for (const profile of SUPPLIERS) await this.insertHistory(trx, profile, ids);
    });
    return { seeded: true };
  }

  private async insertDirectory(trx: Transaction<Database>) {
    const users: Record<string, string> = {};
    for (const u of USERS) {
      const r = await sql<{ id: string }>`
        INSERT INTO users (name, email, role, approval_level) VALUES (${u.name}, ${u.email}, ${u.role}, ${u.level}) RETURNING id`.execute(
        trx,
      );
      users[u.email] = r.rows[0]!.id;
    }
    const suppliers: Record<string, string> = {};
    for (const s of SUPPLIERS) {
      const r = await sql<{ id: string }>`
        INSERT INTO suppliers (name, tax_id, email, payment_terms_days) VALUES (${s.name}, ${s.taxId}, ${s.email}, ${s.paymentTerms}) RETURNING id`.execute(
        trx,
      );
      suppliers[s.name] = r.rows[0]!.id;
    }
    return { users, suppliers };
  }

  private async insertHistory(
    trx: Transaction<Database>,
    p: SupplierProfile,
    ids: { users: Record<string, string>; suppliers: Record<string, string> },
  ) {
    const requester = ids.users['ayse.demir@ledgerline.example']!;
    const buyer = ids.users['mert.kaya@ledgerline.example']!;
    const approver = ids.users['selin.aydin@ledgerline.example']!;
    const receiver = ids.users['emre.sahin@ledgerline.example']!;
    const registrar = ids.users['zeynep.acar@ledgerline.example']!;
    const resolver = ids.users['okan.polat@ledgerline.example']!;
    const supplierId = ids.suppliers[p.name]!;
    const markedUp = Math.round(HISTORY_UNIT_PRICE * (1 + p.invoiceMarkupPct / 100));
    const poTotal = HISTORY_UNIT_PRICE * HISTORY_QTY;

    for (let i = 0; i < p.orders; i++) {
      const issuedDaysAgo = 240 - i * 22;
      const late = p.latePattern(i);
      const receiptDaysAgo = issuedDaysAgo - LEAD_DAYS - late;
      const po = await sql<{ id: string; line_id: string }>`
        WITH po AS (
          INSERT INTO purchase_orders (supplier_id, requested_by, created_by, status, currency, total_minor, lead_time_days,
                                       payment_terms_days, promised_date, issued_at, created_at)
          VALUES (${supplierId}, ${requester}, ${buyer}, 'received', 'EUR', ${poTotal}, ${LEAD_DAYS}, ${p.paymentTerms},
                  (${this.clock.today()}::date - ${issuedDaysAgo - LEAD_DAYS}::int), now() - make_interval(days => ${issuedDaysAgo}),
                  now() - make_interval(days => ${issuedDaysAgo + 3}))
          RETURNING id)
        , line AS (
          INSERT INTO po_lines (po_id, line_no, description, quantity, unit_price_minor)
          SELECT id, 1, 'Catalogue goods (history)', ${HISTORY_QTY}, ${HISTORY_UNIT_PRICE} FROM po RETURNING id)
        SELECT po.id, line.id AS line_id FROM po, line`.execute(trx);
      const { id: poId, line_id: lineId } = po.rows[0]!;
      await sql`INSERT INTO approval_steps (po_id, step_no, required_level, status, approver_id, decided_at)
                VALUES (${poId}, 1, 1, 'approved', ${approver}, now() - make_interval(days => ${issuedDaysAgo + 1}))`.execute(
        trx,
      );
      const receipt = await sql<{ id: string }>`
        INSERT INTO goods_receipts (po_id, received_by, received_at)
        VALUES (${poId}, ${receiver}, now() - make_interval(days => ${receiptDaysAgo})) RETURNING id`.execute(
        trx,
      );
      await sql`INSERT INTO goods_receipt_lines (receipt_id, po_line_id, quantity) VALUES (${receipt.rows[0]!.id}, ${lineId}, ${HISTORY_QTY})`.execute(
        trx,
      );

      const overTolerance =
        p.invoiceMarkupPct > 2 && (markedUp - HISTORY_UNIT_PRICE) * HISTORY_QTY > 500;
      const decision =
        markedUp === HISTORY_UNIT_PRICE
          ? 'auto_approved'
          : overTolerance
            ? 'exception'
            : 'approved_within_tolerance';
      const result =
        decision === 'auto_approved'
          ? 'matched'
          : overTolerance
            ? 'price_variance'
            : 'within_tolerance';
      const invoice = await sql<{ id: string }>`
        INSERT INTO invoices (supplier_id, po_id, invoice_number, invoice_date, currency, total_minor, status, match_decision,
                              registered_by, registered_at, resolved_by, resolution_reason, resolved_at)
        VALUES (${supplierId}, ${poId}, ${`HIST-${p.taxId}-${i + 1}`}, (${this.clock.today()}::date - ${receiptDaysAgo}::int), 'EUR',
                ${markedUp * HISTORY_QTY}, 'approved', ${decision}, ${registrar}, now() - make_interval(days => ${receiptDaysAgo}),
                ${overTolerance ? resolver : null}::uuid,
                ${overTolerance ? 'Historic price variance accepted: supplier price list had changed.' : null}::text,
                CASE WHEN ${overTolerance}::boolean THEN now() - make_interval(days => ${receiptDaysAgo}) END)
        RETURNING id`.execute(trx);
      const detail = JSON.stringify({
        reasons: result === 'matched' ? [] : [`price ${p.invoiceMarkupPct}% above the PO`],
        quantityOver: 0,
        priceVariancePct: p.invoiceMarkupPct,
        orderedQty: HISTORY_QTY,
        receivedQty: HISTORY_QTY,
        alreadyInvoicedQty: 0,
      });
      await sql`INSERT INTO invoice_lines (invoice_id, po_line_id, quantity, unit_price_minor, result, price_variance_minor, detail)
                VALUES (${invoice.rows[0]!.id}, ${lineId}, ${HISTORY_QTY}, ${markedUp}, ${result}, ${(markedUp - HISTORY_UNIT_PRICE) * HISTORY_QTY}, ${detail}::jsonb)`.execute(
        trx,
      );
    }
  }
}
