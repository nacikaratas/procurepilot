/**
 * EXPLAIN evidence for docs/database.md. Loads ~100k orders (300k lines, receipts and invoices) into a scratch database
 * and measures the hot queries with and without the indexes that serve them.
 *   npx tsx scripts/explain-report.ts postgres://postgres:postgres@localhost:5436/postgres
 */
import fs from 'node:fs';
import { Client } from 'pg';
import { migrateUp } from '../src/infrastructure/db/migrate';

const ORDERS = 100_000;
const SCRATCH = 'procurepilot_explain';

async function explain(c: Client, query: string): Promise<string> {
  const r = await c.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF, SUMMARY ON) ${query}`);
  return r.rows.map((row: { 'QUERY PLAN': string }) => row['QUERY PLAN']).join('\n');
}

async function main(adminUrl: string) {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${SCRATCH}`);
  await admin.end();
  const url = adminUrl.replace(/\/[^/]+$/, `/${SCRATCH}`);
  await migrateUp(url);

  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query('SET session_replication_role = replica'); // bulk import: workflow triggers off, like the demo history
  await c.query(
    `INSERT INTO users (id, name, email, role) VALUES ('00000000-0000-4000-8000-000000000001', 'U', 'u@x.example', 'requester')`,
  );
  await c.query(
    `INSERT INTO suppliers (id, name, tax_id, email) VALUES ('00000000-0000-4000-8000-0000000000aa', 'S', 'T1', 's@x.example')`,
  );
  await c.query(`
    INSERT INTO purchase_orders (supplier_id, requested_by, created_by, status, currency, total_minor, lead_time_days, payment_terms_days, promised_date, issued_at)
    SELECT '00000000-0000-4000-8000-0000000000aa', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001',
           'received', 'EUR', 3000, 5, 30, current_date, now() FROM generate_series(1, ${ORDERS})`);
  await c.query(`
    INSERT INTO po_lines (po_id, line_no, description, quantity, unit_price_minor)
    SELECT po.id, n, 'line', 1, 1000 FROM purchase_orders po, generate_series(1, 3) n`);
  await c.query(`
    INSERT INTO goods_receipts (po_id, received_by) SELECT id, '00000000-0000-4000-8000-000000000001' FROM purchase_orders`);
  await c.query(`
    INSERT INTO goods_receipt_lines (receipt_id, po_line_id, quantity)
    SELECT g.id, l.id, 1 FROM goods_receipts g JOIN po_lines l ON l.po_id = g.po_id`);
  await c.query(`
    INSERT INTO invoices (supplier_id, po_id, invoice_number, invoice_date, currency, total_minor, status, match_decision, registered_by, resolved_by, resolution_reason)
    SELECT '00000000-0000-4000-8000-0000000000aa', po.id, 'INV-' || row_number() OVER (), current_date, 'EUR', 3000,
           'approved', 'auto_approved', '00000000-0000-4000-8000-000000000001', NULL, NULL FROM purchase_orders po`);
  // 1 % of the invoices wait in the exception queue
  await c.query(`
    UPDATE invoices SET status = 'exception', match_decision = 'exception' WHERE number % 100 = 0`);
  await c.query(`
    INSERT INTO invoice_lines (invoice_id, po_line_id, quantity, unit_price_minor, result, price_variance_minor)
    SELECT i.id, l.id, 1, 1000, 'matched', 0 FROM invoices i JOIN po_lines l ON l.po_id = i.po_id`);
  await c.query('RESET session_replication_role');
  await c.query('VACUUM ANALYZE');

  const one = (await c.query(`SELECT po_id FROM po_lines OFFSET 54321 LIMIT 1`)).rows[0]
    .po_id as string;
  const lineStatus = `SELECT * FROM v_po_line_status WHERE po_id = '${one}'`;
  const queue = `SELECT id, invoice_number, registered_at FROM invoices WHERE status = 'exception' ORDER BY registered_at LIMIT 50`;
  const out: string[] = [
    `# ${ORDERS.toLocaleString()} orders, 300,000 lines, receipts and invoice lines; 1% of invoices in exception\n`,
  ];

  out.push(
    '## 1. Ordered / received / invoiced for one PO (v_po_line_status), WITHOUT the indexes on receipt and invoice lines\n',
  );
  await c.query('DROP INDEX goods_receipt_lines_po_line; DROP INDEX invoice_lines_po_line');
  out.push(await explain(c, lineStatus));
  await c.query(
    'CREATE INDEX goods_receipt_lines_po_line ON goods_receipt_lines (po_line_id); CREATE INDEX invoice_lines_po_line ON invoice_lines (po_line_id); ANALYZE',
  );
  out.push(
    '\n\n## 2. Same query WITH goods_receipt_lines_po_line and invoice_lines_po_line (two LATERAL index lookups per line)\n',
  );
  out.push(await explain(c, lineStatus));

  out.push('\n\n## 3. The AP exception queue, WITHOUT the partial index\n');
  await c.query('DROP INDEX invoices_open_exceptions');
  out.push(await explain(c, queue));
  await c.query(
    `CREATE INDEX invoices_open_exceptions ON invoices (registered_at) WHERE status = 'exception'; ANALYZE invoices`,
  );
  out.push('\n\n## 4. The same queue WITH invoices_open_exceptions (partial index)\n');
  out.push(await explain(c, queue));

  const sizes = await c.query(`
    SELECT pg_size_pretty(pg_relation_size('invoices_open_exceptions')) AS partial,
           pg_size_pretty(pg_relation_size('invoices_po')) AS full_index_on_same_table,
           pg_size_pretty(pg_relation_size('invoices')) AS table`);
  out.push(
    `\n\n## 5. Sizes\n\npartial exception index: ${sizes.rows[0].partial}   a full index on the same table: ${sizes.rows[0].full_index_on_same_table}   invoices table: ${sizes.rows[0].table}`,
  );
  await c.end();

  const text = out.join('\n');
  console.log(text);
  fs.writeFileSync('docs/explain-queries.txt', text + '\n');
  const cleanup = new Client({ connectionString: adminUrl });
  await cleanup.connect();
  await cleanup.query(`DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`);
  await cleanup.end();
}

main(process.argv[2] ?? 'postgres://postgres:postgres@localhost:5436/postgres').catch((e) => {
  console.error(e);
  process.exit(1);
});
