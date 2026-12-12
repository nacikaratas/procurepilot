import { sql } from 'kysely';
import { KyselyRepo } from '../../src/infrastructure/db/repository';
import {
  Api,
  issuedPo,
  seedDirectory,
  sourcing,
  startTestEnv,
  STANDARD_QUOTES,
  TestEnv,
} from '../support/env';

/** Race conditions: many requests at once against a real PostgreSQL. */
let env: TestEnv;
let api: Api;

beforeAll(async () => {
  env = await startTestEnv();
  api = new Api(env, await seedDirectory(env));
});
afterAll(() => env.stop());

const statuses = (responses: { status: number }[]) =>
  responses.reduce<Record<number, number>>(
    (acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }),
    {},
  );

describe('invoices racing for the same goods', () => {
  it('twelve simultaneous invoices for one fully received line: exactly one is paid, eleven become exceptions', async () => {
    const po = await issuedPo(api);
    const laptop = po.lines[0]!;
    await api
      .post(`/v1/purchase-orders/${po.id}/receipts`, 'Emre', {
        lines: [{ poLineId: laptop.id, quantity: 10 }],
      })
      .expect(201);

    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        api.post('/v1/invoices', 'Zeynep', {
          poId: po.id,
          invoiceNumber: `RACE-${i}`,
          invoiceDate: '2026-12-12',
          lines: [{ poLineId: laptop.id, quantity: 10, unitPriceMinor: laptop.unitPriceMinor }],
        }),
      ),
    );
    expect(statuses(responses)).toEqual({ 201: 12 });
    const outcomes = responses.map((r) => r.body.status as string).sort();
    expect(outcomes.filter((s) => s === 'approved')).toHaveLength(1);
    expect(outcomes.filter((s) => s === 'exception')).toHaveLength(11);
    const detail = (await api.get(`/v1/purchase-orders/${po.id}`).expect(200)).body;
    expect(detail.lines[0].invoicedQty).toBe(10); // never more than was received
    for (const r of responses.filter((x) => x.body.status === 'exception')) {
      expect(r.body.lines[0]).toMatchObject({ result: 'quantity_variance' });
    }
  });

  it('the same invoice number submitted twice at once: one is stored', async () => {
    const po = await issuedPo(api);
    await api
      .post(`/v1/purchase-orders/${po.id}/receipts`, 'Emre', {
        lines: [{ poLineId: po.lines[0]!.id, quantity: 10 }],
      })
      .expect(201);
    const body = {
      poId: po.id,
      invoiceNumber: 'SAME-1',
      invoiceDate: '2026-12-12',
      lines: [
        { poLineId: po.lines[0]!.id, quantity: 2, unitPriceMinor: po.lines[0]!.unitPriceMinor },
      ],
    };
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => api.post('/v1/invoices', 'Zeynep', body)),
    );
    expect(statuses(responses)).toEqual({ 201: 1, 409: 5 });
  });
});

describe('goods receipts racing for the same line', () => {
  it('twenty simultaneous one-unit receipts of a 10-unit line: exactly ten succeed (service level)', async () => {
    const po = await issuedPo(api);
    const laptop = po.lines[0]!;
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        api.post(`/v1/purchase-orders/${po.id}/receipts`, 'Emre', {
          lines: [{ poLineId: laptop.id, quantity: 1 }],
        }),
      ),
    );
    expect(statuses(responses)).toEqual({ 201: 10, 422: 10 });
    const detail = (await api.get(`/v1/purchase-orders/${po.id}`).expect(200)).body;
    expect(detail.lines[0].receivedQty).toBe(10);
    expect(detail.status).toBe('partially_received'); // the docks are still missing
  });

  it('...and the database alone guarantees it even when the service is bypassed (no PO lock)', async () => {
    const po = await issuedPo(api, {
      laptopQty: 100,
      dockQty: 1,
      quotes: { Nordic: STANDARD_QUOTES['Nordic']! },
    }); // cap = 105
    const lineId = po.lines[0]!.id;
    const attempt = () =>
      env.db.transaction().execute(async (trx) => {
        const r = await sql<{
          id: string;
        }>`INSERT INTO goods_receipts (po_id, received_by) VALUES (${po.id}, ${api.dir.users['Emre']!}) RETURNING id`.execute(
          trx,
        );
        await sql`INSERT INTO goods_receipt_lines (receipt_id, po_line_id, quantity) VALUES (${r.rows[0]!.id}, ${lineId}, 10)`.execute(
          trx,
        );
      });
    const results = await Promise.allSettled(Array.from({ length: 20 }, attempt));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10); // 10 x 10 = 100; the 11th would reach 110 > 105
    const total = await sql<{
      n: string;
    }>`SELECT SUM(quantity) AS n FROM goods_receipt_lines WHERE po_line_id = ${lineId}`.execute(
      env.db,
    );
    expect(Number(total.rows[0]!.n)).toBeLessThanOrEqual(105);
  });
});

describe('approvals and state changes racing', () => {
  async function submittedPo() {
    const s = await sourcing(api, { quotes: { Nordic: STANDARD_QUOTES['Nordic']! } });
    const po = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Nordic'],
          rationale: 'only quote',
        })
        .expect(201)
    ).body;
    return po.id as string;
  }

  it('five identical simultaneous approvals by one person decide one step', async () => {
    const id = await submittedPo();
    await api.post(`/v1/purchase-orders/${id}/submit`, 'Mert').expect(200);
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        api.post(`/v1/purchase-orders/${id}/approve`, 'Selin', { comment: 'ok' }),
      ),
    );
    expect(statuses(responses)).toEqual({ 200: 1, 422: 4 });
    const po = (await api.get(`/v1/purchase-orders/${id}`).expect(200)).body;
    expect(po.steps.map((s: { status: string }) => s.status)).toEqual([
      'approved',
      'pending',
      'pending',
    ]);
  });

  it('five simultaneous submits create the approval chain once', async () => {
    const id = await submittedPo();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => api.post(`/v1/purchase-orders/${id}/submit`, 'Mert')),
    );
    expect(statuses(responses)).toEqual({ 200: 1, 422: 4 });
    expect((await api.get(`/v1/purchase-orders/${id}`).expect(200)).body.steps).toHaveLength(3);
  });

  it('two approvers deciding the same step at the database level: exactly one UPDATE wins', async () => {
    const id = await submittedPo();
    await api.post(`/v1/purchase-orders/${id}/submit`, 'Mert').expect(200);
    const decide = (who: string) =>
      new KyselyRepo(env.db).decideStep(id, 1, api.dir.users[who]!, 'approved', 'race');
    const results = await Promise.allSettled([
      decide('Selin'),
      decide('Burak'),
      decide('Deniz'),
      decide('Kaan'),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled' && r.value === true);
    expect(won).toHaveLength(1);
    // the losers either saw 0 rows or hit the guard; none of them decided a second time
    const steps = await sql<{
      n: string;
    }>`SELECT count(*) AS n FROM approval_steps WHERE po_id = ${id} AND status = 'approved'`.execute(
      env.db,
    );
    expect(Number(steps.rows[0]!.n)).toBe(1);
  });

  it('five simultaneous issues of an approved order send one message', async () => {
    const s = await sourcing(api, { quotes: { Nordic: STANDARD_QUOTES['Nordic']! } });
    const po = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Nordic'],
          rationale: 'only quote',
        })
        .expect(201)
    ).body;
    await api.post(`/v1/purchase-orders/${po.id}/submit`, 'Mert').expect(200);
    for (const who of ['Selin', 'Burak', 'Deniz'])
      await api.post(`/v1/purchase-orders/${po.id}/approve`, who).expect(200);
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => api.post(`/v1/purchase-orders/${po.id}/issue`, 'Mert')),
    );
    expect(statuses(responses)).toEqual({ 200: 1, 422: 4 });
    const n = await sql<{
      n: string;
    }>`SELECT count(*) AS n FROM po_dispatches WHERE po_id = ${po.id}`.execute(env.db);
    expect(Number(n.rows[0]!.n)).toBe(1);
  });

  it('two orders for one RFQ submitted at once: only one goes in flight', async () => {
    const s = await sourcing(api, {
      quotes: { Nordic: STANDARD_QUOTES['Nordic']!, Bosphorus: STANDARD_QUOTES['Bosphorus']! },
    });
    const a = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Nordic'],
          rationale: 'first draft',
        })
        .expect(201)
    ).body;
    const b = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Bosphorus'],
          rationale: 'second draft here',
        })
        .expect(201)
    ).body;
    const responses = await Promise.all([
      api.post(`/v1/purchase-orders/${a.id}/submit`, 'Mert'),
      api.post(`/v1/purchase-orders/${b.id}/submit`, 'Mert'),
    ]);
    expect(statuses(responses)).toEqual({ 200: 1, 409: 1 });
  });
});
