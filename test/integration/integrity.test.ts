import { sql } from 'kysely';
import {
  Api,
  approveAndIssue,
  issuedPo,
  seedDirectory,
  sourcing,
  startTestEnv,
  STANDARD_QUOTES,
  TestEnv,
} from '../support/env';

/**
 * These tests go AROUND the application and talk SQL directly: the invariants must hold even for a script, a console
 * session or a buggy release. Every statement below is something the services would never send; the database refuses it.
 */
let env: TestEnv;
let api: Api;

beforeAll(async () => {
  env = await startTestEnv();
  api = new Api(env, await seedDirectory(env));
});
afterAll(() => env.stop());

const run = (q: ReturnType<typeof sql>) => q.execute(env.db);
const uid = (name: string) => api.dir.users[name]!;

async function draft(supplier = 'Nordic') {
  const s = await sourcing(api, { quotes: { [supplier]: STANDARD_QUOTES[supplier]! } });
  const po = (
    await api
      .post('/v1/purchase-orders', 'Mert', {
        rfqId: s.rfqId,
        supplierId: api.dir.suppliers[supplier],
        rationale: 'only quote',
      })
      .expect(201)
  ).body;
  return { s, po: po as { id: string; totalMinor: number; lines: { id: string }[] } };
}

async function submitted() {
  const d = await draft();
  await api.post(`/v1/purchase-orders/${d.po.id}/submit`, 'Mert').expect(200);
  return d;
}

describe('the purchase order state machine', () => {
  it('cannot skip approval or be forced into a later state', async () => {
    const { po } = await draft();
    await expect(
      run(sql`UPDATE purchase_orders SET status = 'issued' WHERE id = ${po.id}`),
    ).rejects.toThrow(/illegal purchase order transition draft -> issued/);
    await expect(
      run(sql`UPDATE purchase_orders SET status = 'received' WHERE id = ${po.id}`),
    ).rejects.toThrow(/illegal/);
    await expect(
      run(sql`UPDATE purchase_orders SET status = 'approved' WHERE id = ${po.id}`),
    ).rejects.toThrow(/illegal/);
  });

  it('pending_approval needs the full chain for the order size', async () => {
    const { po } = await draft(); // 3 tiers
    await expect(
      run(sql`UPDATE purchase_orders SET status = 'pending_approval' WHERE id = ${po.id}`),
    ).rejects.toThrow(/needs an approval chain of 3 steps, found 0/);
    await run(
      sql`INSERT INTO approval_steps (po_id, step_no, required_level) VALUES (${po.id}, 1, 1), (${po.id}, 2, 2)`,
    );
    await expect(
      run(sql`UPDATE purchase_orders SET status = 'pending_approval' WHERE id = ${po.id}`),
    ).rejects.toThrow(/chain of 3 steps, found 2/);
  });

  it('approved needs every step approved', async () => {
    const { po } = await submitted();
    await expect(
      run(sql`UPDATE purchase_orders SET status = 'approved' WHERE id = ${po.id}`),
    ).rejects.toThrow(/every approval step must be approved first/);
    await expect(
      run(sql`UPDATE purchase_orders SET status = 'rejected' WHERE id = ${po.id}`),
    ).rejects.toThrow(/rejecting approval step/);
  });

  it('steps are created pending, in tier order, only while the order is a draft', async () => {
    const { po } = await draft();
    await expect(
      run(sql`INSERT INTO approval_steps (po_id, step_no, required_level) VALUES (${po.id}, 1, 3)`),
    ).rejects.toThrow(/step n requires tier n/);
    await expect(
      run(
        sql`INSERT INTO approval_steps (po_id, step_no, required_level, status, approver_id, decided_at) VALUES (${po.id}, 1, 1, 'approved', ${uid('Selin')}, now())`,
      ),
    ).rejects.toThrow(/starts pending/);
    const { po: live } = await submitted();
    await expect(
      run(
        sql`INSERT INTO approval_steps (po_id, step_no, required_level) VALUES (${live.id}, 4, 4)`,
      ),
    ).rejects.toThrow(/created when a draft is submitted/);
  });

  it('an order that left draft cannot change supplier, total or requester', async () => {
    const { po } = await submitted();
    await expect(
      run(sql`UPDATE purchase_orders SET total_minor = 1 WHERE id = ${po.id}`),
    ).rejects.toThrow(/cannot change supplier, total or requester/);
    await expect(
      run(
        sql`UPDATE purchase_orders SET supplier_id = ${api.dir.suppliers['Alpine']!} WHERE id = ${po.id}`,
      ),
    ).rejects.toThrow(/cannot change supplier/);
  });

  it('is never deleted, and a fresh order always starts as a draft', async () => {
    const { po } = await draft();
    await expect(run(sql`DELETE FROM purchase_orders WHERE id = ${po.id}`)).rejects.toThrow(
      /append-only/,
    );
    await expect(
      run(sql`INSERT INTO purchase_orders (supplier_id, requested_by, created_by_agent, agent_run_id, status, currency, total_minor, lead_time_days, payment_terms_days)
              SELECT supplier_id, requested_by, false, NULL, 'approved', 'EUR', total_minor, 1, 1 FROM purchase_orders WHERE id = ${po.id}`),
    ).rejects.toThrow(/starts as a draft/);
  });
});

describe('order lines and totals', () => {
  it('lines are frozen the moment the draft is submitted', async () => {
    const { po } = await submitted();
    await expect(
      run(sql`UPDATE po_lines SET quantity = 1 WHERE id = ${po.lines[0]!.id}`),
    ).rejects.toThrow(/frozen/);
    await expect(run(sql`DELETE FROM po_lines WHERE id = ${po.lines[0]!.id}`)).rejects.toThrow(
      /frozen/,
    );
    await expect(
      run(
        sql`INSERT INTO po_lines (po_id, line_no, description, quantity, unit_price_minor) VALUES (${po.id}, 9, 'extra', 1, 100)`,
      ),
    ).rejects.toThrow(/frozen/);
  });

  it('the header total must equal the sum of the lines, checked at commit', async () => {
    const { po } = await draft();
    await expect(
      env.db.transaction().execute(async (trx) => {
        await sql`UPDATE purchase_orders SET total_minor = total_minor + 1 WHERE id = ${po.id}`.execute(
          trx,
        ); // fine now, fails at COMMIT
      }),
    ).rejects.toThrow(/does not equal the sum of its lines/);
    await expect(
      env.db.transaction().execute(async (trx) => {
        await sql`UPDATE po_lines SET quantity = quantity + 1 WHERE id = ${po.lines[0]!.id}`.execute(
          trx,
        );
      }),
    ).rejects.toThrow(/does not equal the sum of its lines/);
    // changing both consistently in one transaction is allowed on a draft
    await env.db.transaction().execute(async (trx) => {
      await sql`UPDATE po_lines SET quantity = quantity + 1 WHERE id = ${po.lines[0]!.id}`.execute(
        trx,
      );
      await sql`UPDATE purchase_orders SET total_minor = (SELECT SUM(quantity * unit_price_minor) FROM po_lines WHERE po_id = ${po.id}) WHERE id = ${po.id}`.execute(
        trx,
      );
    });
  });

  it('the approval chain length is data: required_levels() follows the policy table at every boundary', async () => {
    const levels = async (total: number) =>
      Number(
        (await sql<{ n: number }>`SELECT required_levels(${total}::bigint) AS n`.execute(env.db))
          .rows[0]!.n,
      );
    expect(
      [0, 99_999, 100_000, 999_999, 1_000_000, 4_999_999, 5_000_000, 90_000_000_000].map((t) => [
        t,
        0,
      ]),
    ).toHaveLength(8);
    expect(
      await Promise.all(
        [1, 99_999, 100_000, 999_999, 1_000_000, 4_999_999, 5_000_000, 90_000_000_000].map(levels),
      ),
    ).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
  });
});

describe('approval steps: who may decide, in what order', () => {
  const decide = (poId: string, step: number, who: string, status = 'approved') =>
    run(
      sql`UPDATE approval_steps SET status = ${status}, approver_id = ${uid(who)}, decided_at = now() WHERE po_id = ${poId} AND step_no = ${step}`,
    );

  it('refuses the requester, the buyer and non-approvers (segregation of duties)', async () => {
    const { po } = await submitted();
    await expect(decide(po.id, 1, 'Ayşe')).rejects.toThrow(/lacks authority/); // the requester is not an approver at all
    await expect(decide(po.id, 1, 'Mert')).rejects.toThrow(/lacks authority/);
    // an approver who is also the requester of the order: make Selin the requester of a fresh order
    const { s } = await draft();
    await run(
      sql`UPDATE requisitions SET requested_by = ${uid('Kaan')} WHERE id = ${s.requisitionId}`,
    );
    const own = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Nordic']!,
          rationale: 'another draft for the same RFQ',
        })
        .expect(201)
    ).body;
    await api.post(`/v1/purchase-orders/${own.id}/submit`, 'Mert').expect(200);
    await expect(decide(own.id, 1, 'Kaan')).rejects.toThrow(/segregation of duties/);
  });

  it('needs the tier of the step, and the earlier steps first', async () => {
    const { po } = await submitted();
    await expect(decide(po.id, 2, 'Burak')).rejects.toThrow(
      /earlier approval steps must be approved first/,
    );
    await decide(po.id, 1, 'Selin');
    await expect(decide(po.id, 2, 'Selin')).rejects.toThrow(/lacks authority \(tier 2 required\)/);
  });

  it('nobody decides two steps; a decided step is immutable; decisions need a pending order', async () => {
    const { po } = await submitted();
    await decide(po.id, 1, 'Burak');
    await expect(decide(po.id, 2, 'Burak')).rejects.toThrow(/approval_one_step_per_person/);
    await expect(decide(po.id, 1, 'Deniz')).rejects.toThrow(/decided approval step is immutable/);
    await expect(run(sql`DELETE FROM approval_steps WHERE po_id = ${po.id}`)).rejects.toThrow(
      /append-only/,
    );
    const { po: d } = await draft();
    await run(
      sql`INSERT INTO approval_steps (po_id, step_no, required_level) VALUES (${d.id}, 1, 1)`,
    );
    await expect(decide(d.id, 1, 'Selin')).rejects.toThrow(/not awaiting approval/); // still a draft
  });
});

describe('goods receipts', () => {
  async function issued() {
    return issuedPo(api);
  }
  const receive = (poId: string, lineId: string, qty: number, at = sql`now()`) =>
    env.db.transaction().execute(async (trx) => {
      const r = await sql<{
        id: string;
      }>`INSERT INTO goods_receipts (po_id, received_by, received_at) VALUES (${poId}, ${uid('Emre')}, ${at}) RETURNING id`.execute(
        trx,
      );
      await sql`INSERT INTO goods_receipt_lines (receipt_id, po_line_id, quantity) VALUES (${r.rows[0]!.id}, ${lineId}, ${qty})`.execute(
        trx,
      );
    });

  it('caps cumulative receipts at ordered + the line tolerance, whatever the caller does', async () => {
    const po = await issued();
    const laptop = po.lines[0]!.id;
    await receive(po.id, laptop, 10);
    await expect(receive(po.id, laptop, 1)).rejects.toThrow(/would exceed the ordered quantity 10/);
    await run(sql`SELECT 1`);
    // a 5 % tolerance on a 100-unit line allows 105
    const big = await issuedPo(api, {
      laptopQty: 100,
      dockQty: 1,
      quotes: { Nordic: STANDARD_QUOTES['Nordic']! },
    });
    await receive(big.id, big.lines[0]!.id, 105);
    await expect(receive(big.id, big.lines[0]!.id, 1)).rejects.toThrow(/exceed/);
  });

  it('only against issued orders, never in the future, never edited afterwards', async () => {
    const { po: d } = await draft();
    await expect(receive(d.id, d.lines[0]!.id, 1)).rejects.toThrow(
      /only be received against an issued order/,
    );
    const po = await issued();
    await expect(
      receive(po.id, po.lines[0]!.id, 1, sql`now() + interval '2 days'`),
    ).rejects.toThrow(/in the future/);
    await receive(po.id, po.lines[0]!.id, 2);
    await expect(
      run(sql`UPDATE goods_receipt_lines SET quantity = 1 WHERE po_line_id = ${po.lines[0]!.id}`),
    ).rejects.toThrow(/append-only/);
    await expect(run(sql`DELETE FROM goods_receipts WHERE po_id = ${po.id}`)).rejects.toThrow(
      /append-only/,
    );
  });

  it("a receipt line must belong to the receipt's own order, and services are not received", async () => {
    const a = await issued();
    const b = await issued();
    await expect(receive(a.id, b.lines[0]!.id, 1)).rejects.toThrow(
      /does not belong to the receipt/,
    );
    // turn the dock line of a fresh draft into a service before submission
    const { po } = await draft();
    await run(sql`UPDATE po_lines SET requires_receipt = false WHERE id = ${po.lines[1]!.id}`);
    await approveAndIssue(api, po.id);
    await expect(receive(po.id, po.lines[1]!.id, 1)).rejects.toThrow(
      /service: it is matched in two ways/,
    );
  });
});

describe('invoices', () => {
  async function exceptionInvoice() {
    const po = await issuedPo(api);
    await api
      .post(`/v1/purchase-orders/${po.id}/receipts`, 'Emre', {
        lines: [{ poLineId: po.lines[0]!.id, quantity: 10 }],
      })
      .expect(201);
    const inv = (
      await api
        .post('/v1/invoices', 'Zeynep', {
          poId: po.id,
          invoiceNumber: `X-${Math.random()}`,
          invoiceDate: '2026-12-12',
          lines: [{ poLineId: po.lines[0]!.id, quantity: 10, unitPriceMinor: 200_000 }],
        })
        .expect(201)
    ).body;
    expect(inv.status).toBe('exception');
    return { po, inv: inv as { id: string } };
  }

  it('an exception can only be approved with a reason and by someone else than the registrar', async () => {
    const { inv } = await exceptionInvoice();
    await expect(
      run(
        sql`UPDATE invoices SET status = 'approved', resolved_by = ${uid('Okan')} WHERE id = ${inv.id}`,
      ),
    ).rejects.toThrow(/override_needs_reason/);
    await expect(
      run(
        sql`UPDATE invoices SET status = 'approved', resolved_by = ${uid('Okan')}, resolution_reason = 'short' WHERE id = ${inv.id}`,
      ),
    ).rejects.toThrow(/override_needs_reason/);
    await expect(
      run(
        sql`UPDATE invoices SET status = 'approved', resolved_by = ${uid('Zeynep')}, resolution_reason = 'approving my own invoice' WHERE id = ${inv.id}`,
      ),
    ).rejects.toThrow(/resolver_not_registrar/);
    await expect(
      run(sql`UPDATE invoices SET status = 'rejected' WHERE id = ${inv.id}`),
    ).rejects.toThrow(/rejected_has_resolver/);
  });

  it('an invoice never changes, and an auto-approved one cannot be re-opened', async () => {
    const { inv } = await exceptionInvoice();
    await expect(
      run(sql`UPDATE invoices SET total_minor = 1 WHERE id = ${inv.id}`),
    ).rejects.toThrow(/never changes/);
    await expect(
      run(sql`UPDATE invoices SET match_decision = 'auto_approved' WHERE id = ${inv.id}`),
    ).rejects.toThrow(/never changes/);
    await expect(run(sql`DELETE FROM invoices WHERE id = ${inv.id}`)).rejects.toThrow(
      /append-only/,
    );
    await expect(
      run(sql`UPDATE invoice_lines SET unit_price_minor = 1 WHERE invoice_id = ${inv.id}`),
    ).rejects.toThrow(/append-only/);
    await run(
      sql`UPDATE invoices SET status = 'rejected', resolved_by = ${uid('Okan')}, resolution_reason = 'duplicate of a credit note' WHERE id = ${inv.id}`,
    );
    await expect(
      run(
        sql`UPDATE invoices SET status = 'approved', resolved_by = ${uid('Okan')}, resolution_reason = 'changed my mind again' WHERE id = ${inv.id}`,
      ),
    ).rejects.toThrow(/illegal invoice transition|only an invoice in exception/);
  });

  it('header and lines must agree, supplier and currency must match the order, lines must belong to it', async () => {
    const po = await issuedPo(api);
    const other = await issuedPo(api);
    const insert = (supplier: string, total: number, lineOf: string, currency = 'EUR') =>
      env.db.transaction().execute(async (trx) => {
        const inv = await sql<{ id: string }>`
          INSERT INTO invoices (supplier_id, po_id, invoice_number, invoice_date, currency, total_minor, status, match_decision, registered_by)
          VALUES (${supplier}, ${po.id}, ${`T-${Math.random()}`}, '2026-12-12', ${currency}, ${total}, 'approved', 'auto_approved', ${uid('Zeynep')}) RETURNING id`.execute(
          trx,
        );
        await sql`INSERT INTO invoice_lines (invoice_id, po_line_id, quantity, unit_price_minor, result, price_variance_minor)
                  VALUES (${inv.rows[0]!.id}, ${lineOf}, 1, 1000, 'matched', 0)`.execute(trx);
      });
    const nordic = api.dir.suppliers['Nordic']!;
    await expect(insert(nordic, 999, po.lines[0]!.id)).rejects.toThrow(
      /does not equal the sum of its lines/,
    );
    await expect(insert(api.dir.suppliers['Alpine']!, 1000, po.lines[0]!.id)).rejects.toThrow(
      /supplier and currency must match/,
    );
    await expect(insert(nordic, 1000, po.lines[0]!.id, 'USD')).rejects.toThrow(
      /supplier and currency must match/,
    );
    await expect(insert(nordic, 1000, other.lines[0]!.id)).rejects.toThrow(
      /must reference a line of the invoice's purchase order/,
    );
    await insert(nordic, 1000, po.lines[0]!.id); // the consistent one goes through
  });
});

describe('the rest of the model', () => {
  it('a supplier only reaches an order through an issued PO: dispatches cannot be forged', async () => {
    const { po } = await draft();
    await expect(
      run(
        sql`INSERT INTO po_dispatches (po_id, to_email, subject, body) VALUES (${po.id}, 'x@y.z', 's', 'b')`,
      ),
    ).rejects.toThrow(/only an issued purchase order can be sent/);
    const issued = await issuedPo(api);
    await expect(
      run(sql`UPDATE po_dispatches SET to_email = 'evil@example.com' WHERE po_id = ${issued.id}`),
    ).rejects.toThrow(/append-only/);
    await expect(
      run(
        sql`INSERT INTO po_dispatches (po_id, to_email, subject, body) VALUES (${issued.id}, 'x@y.z', 's', 'b')`,
      ),
    ).rejects.toThrow(/po_dispatches_po_id_key/);
  });

  it('the audit log is append-only', async () => {
    await expect(run(sql`UPDATE audit_log SET action = 'nothing happened'`)).rejects.toThrow(
      /append-only/,
    );
    await expect(run(sql`DELETE FROM audit_log`)).rejects.toThrow(/append-only/);
  });

  it("quotes need an open RFQ, an invited supplier and a line of the RFQ's own requisition", async () => {
    const s = await sourcing(api, { quotes: { Nordic: STANDARD_QUOTES['Nordic']! } });
    const other = await sourcing(api, { quotes: { Nordic: STANDARD_QUOTES['Nordic']! } });
    await expect(
      run(
        sql`INSERT INTO quotes (rfq_id, supplier_id, lead_time_days, payment_terms_days, valid_until) VALUES (${s.rfqId}, ${api.dir.suppliers['Alpine']!}, 1, 1, '2099-01-01')`,
      ),
    ).rejects.toThrow(/quotes_rfq_id_supplier_id_fkey/);
    const quote = (await run(sql<{ id: string }>`SELECT id FROM quotes WHERE rfq_id = ${s.rfqId}`))
      .rows[0] as { id: string };
    await expect(
      run(
        sql`INSERT INTO quote_lines (quote_id, requisition_line_id, unit_price_minor) VALUES (${quote.id}, ${other.lineIds.laptop}, 1000)`,
      ),
    ).rejects.toThrow(/must price a line of this RFQ/);
    await expect(
      run(sql`UPDATE quote_lines SET unit_price_minor = 1 WHERE quote_id = ${quote.id}`),
    ).rejects.toThrow(/append-only/);
    await run(sql`UPDATE rfqs SET status = 'awarded' WHERE id = ${s.rfqId}`);
    await expect(
      run(
        sql`INSERT INTO quotes (rfq_id, supplier_id, lead_time_days, payment_terms_days, valid_until) VALUES (${s.rfqId}, ${api.dir.suppliers['Nordic']!}, 1, 1, '2099-01-01')`,
      ),
    ).rejects.toThrow(/open RFQ|quotes_rfq_id_supplier_id_key/);
  });

  it('approvers have a tier, nobody else does; there is exactly one global tolerance rule', async () => {
    await expect(
      run(
        sql`INSERT INTO users (name, email, role, approval_level) VALUES ('X', 'x1@example.com', 'approver', 0)`,
      ),
    ).rejects.toThrow(/approver_has_level/);
    await expect(
      run(
        sql`INSERT INTO users (name, email, role, approval_level) VALUES ('Y', 'y1@example.com', 'buyer', 2)`,
      ),
    ).rejects.toThrow(/approver_has_level/);
    await expect(
      run(
        sql`INSERT INTO tolerance_rules (supplier_id, price_pct, price_abs_minor, qty_pct) VALUES (NULL, 1, 1, 1)`,
      ),
    ).rejects.toThrow(/tolerance_one_global/);
  });
});
