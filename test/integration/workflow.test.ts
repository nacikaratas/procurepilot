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

let env: TestEnv;
let api: Api;

beforeAll(async () => {
  env = await startTestEnv();
  api = new Api(env, await seedDirectory(env));
});
afterAll(() => env.stop());

describe('directory and seed', () => {
  it('seeding is idempotent', async () => {
    const again = await api.post('/v1/demo/seed').expect(200);
    expect(again.body).toEqual({ seeded: false });
  });

  it('knows the supplier track records the agent relies on (computed by a SQL view from real orders)', async () => {
    const rows = (await api.get('/v1/reports/supplier-performance').expect(200)).body as {
      name: string;
      onTimeRate: number | null;
      exceptionRate: number | null;
      deliveredOrders: number;
      avgPriceVariance: number | null;
    }[];
    const by = Object.fromEntries(rows.map((r) => [r.name.split(' ')[0]!, r]));
    expect(by['Nordic']).toMatchObject({
      deliveredOrders: 8,
      onTimeRate: 1,
      exceptionRate: 0,
      avgPriceVariance: 0,
    });
    expect(by['Alpine']).toMatchObject({ deliveredOrders: 8, onTimeRate: 0.5, exceptionRate: 1 });
    expect(by['Alpine']!.avgPriceVariance).toBeCloseTo(0.04, 3);
    expect(by['Bosphorus']).toMatchObject({
      deliveredOrders: 10,
      onTimeRate: 0.9,
      exceptionRate: 0,
    });
    expect(by['Carpathian']).toMatchObject({ deliveredOrders: 0, onTimeRate: null });
  });
});

describe('sourcing', () => {
  it('ranks quotes with an explainable scorecard and disqualifies the expired one', async () => {
    const s = await sourcing(api, { quotes: STANDARD_QUOTES });
    const { rfq, scorecard, totals } = (await api.get(`/v1/rfqs/${s.rfqId}`).expect(200)).body;
    expect(rfq.quotes).toHaveLength(4);
    expect(scorecard.ranked.map((r: { supplierId: string }) => r.supplierId)).toEqual(
      ['Nordic', 'Bosphorus', 'Alpine'].map((n) => api.dir.suppliers[n]),
    );
    expect(scorecard.ranked[0].components.reliability).toBe(1);
    expect(scorecard.disqualified).toHaveLength(1);
    expect(scorecard.disqualified[0].reasons[0]).toMatch(/expired on 2020-01-01/);
    expect(totals[api.dir.suppliers['Nordic']!]).toBe(10 * (128_000 + 18_000));
  });

  it('only a buyer opens RFQs; only invited suppliers quote; one RFQ per requisition', async () => {
    const req = (
      await api
        .post('/v1/requisitions', 'Ayşe', {
          department: 'Ops',
          justification: 'Replacement chairs',
          lines: [{ description: 'Chair', quantity: 4, estUnitPriceMinor: 20_000 }],
        })
        .expect(201)
    ).body;
    await api
      .post(`/v1/requisitions/${req.id}/rfq`, 'Ayşe', {
        supplierIds: [api.dir.suppliers['Nordic']],
        dueDate: '2099-01-01',
      })
      .expect(403);
    await api
      .post(`/v1/requisitions/${req.id}/rfq`, undefined, {
        supplierIds: [api.dir.suppliers['Nordic']],
        dueDate: '2099-01-01',
      })
      .expect(401);
    const rfq = (
      await api
        .post(`/v1/requisitions/${req.id}/rfq`, 'Mert', {
          supplierIds: [api.dir.suppliers['Nordic']],
          dueDate: '2099-01-01',
        })
        .expect(201)
    ).body;
    await api
      .post(`/v1/requisitions/${req.id}/rfq`, 'Mert', {
        supplierIds: [api.dir.suppliers['Nordic']],
        dueDate: '2099-01-01',
      })
      .expect(409);
    const quote = {
      leadTimeDays: 3,
      paymentTermsDays: 30,
      validUntil: '2099-01-01',
      prices: [{ requisitionLineId: req.lines[0].id, unitPriceMinor: 19_000 }],
    };
    const outsider = await api
      .post(`/v1/rfqs/${rfq.id}/quotes`, 'Mert', {
        ...quote,
        supplierId: api.dir.suppliers['Bosphorus'],
      })
      .expect(422);
    expect(outsider.body.error.message).toMatch(/only invited/);
    await api
      .post(`/v1/rfqs/${rfq.id}/quotes`, 'Mert', {
        ...quote,
        supplierId: api.dir.suppliers['Nordic'],
      })
      .expect(201);
    await api
      .post(`/v1/rfqs/${rfq.id}/quotes`, 'Mert', {
        ...quote,
        supplierId: api.dir.suppliers['Nordic'],
      })
      .expect(409);
  });

  it('a human who skips the top-ranked supplier must explain; an ineligible quote is refused', async () => {
    const s = await sourcing(api, { quotes: STANDARD_QUOTES });
    const alpine = api.dir.suppliers['Alpine'];
    const noReason = await api
      .post('/v1/purchase-orders', 'Mert', { rfqId: s.rfqId, supplierId: alpine })
      .expect(422);
    expect(noReason.body.error.message).toMatch(/ranked #3/);
    await api
      .post('/v1/purchase-orders', 'Mert', {
        rfqId: s.rfqId,
        supplierId: alpine,
        rationale: 'Budget owner prefers the lowest sticker price',
      })
      .expect(201);
    const expired = await api
      .post('/v1/purchase-orders', 'Mert', {
        rfqId: s.rfqId,
        supplierId: api.dir.suppliers['Carpathian'],
        rationale: 'cheapest by far, please',
      })
      .expect(422);
    expect(expired.body.error.message).toMatch(/expired/);
  });
});

describe('approval chains by amount', () => {
  async function poOfTotal(unitPrice: number, qty: number) {
    const s = await sourcing(api, {
      laptopQty: qty,
      dockQty: 1,
      quotes: { Nordic: { laptop: unitPrice, dock: 1_000, lead: 5, terms: 30 } },
    });
    const po = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Nordic'],
          rationale: 'only quote',
        })
        .expect(201)
    ).body;
    return { id: po.id as string, total: po.totalMinor as number };
  }

  it.each([
    [98_999, 1, 1, 99_999],
    [99_000, 1, 2, 100_000],
    [999_000, 1, 3, 1_000_000],
    [4_999_000, 1, 4, 5_000_000],
  ])(
    'laptop price %i x%i + 1,000 dock: %i approval tier(s) for a total of %i',
    async (unit, qty, levels, total) => {
      const po = await poOfTotal(unit, qty);
      expect(po.total).toBe(total);
      const submitted = (await api.post(`/v1/purchase-orders/${po.id}/submit`, 'Mert').expect(200))
        .body;
      expect(submitted.steps).toHaveLength(levels);
      expect(submitted.requiredLevels).toBe(levels);
      expect(submitted.steps.map((s: { requiredLevel: number }) => s.requiredLevel)).toEqual(
        Array.from({ length: levels }, (_, i) => i + 1),
      );
    },
  );
});

describe('the purchase order lifecycle', () => {
  it('runs requisition -> RFQ -> PO -> approvals -> issue -> receipts -> invoice, with every control in the way', async () => {
    const s = await sourcing(api, { quotes: STANDARD_QUOTES });
    const nordic = api.dir.suppliers['Nordic'];
    const draft = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: nordic,
          rationale: 'Top scorecard',
        })
        .expect(201)
    ).body;
    expect(draft).toMatchObject({
      status: 'draft',
      totalMinor: 1_460_000,
      createdByAgent: false,
      requiredLevels: 3,
    });
    expect(
      draft.lines.map((l: { quantity: number; unitPriceMinor: number }) => [
        l.quantity,
        l.unitPriceMinor,
      ]),
    ).toEqual([
      [10, 128_000],
      [10, 18_000],
    ]);
    const po = `/v1/purchase-orders/${draft.id}`;

    // nothing can be skipped
    await api.post(`${po}/issue`, 'Mert').expect(422);
    await api.post(`${po}/approve`, 'Selin').expect(422); // not submitted yet
    await api.post(`${po}/submit`, 'Selin').expect(403); // approvers do not submit
    await api.post(`${po}/submit`, 'Mert').expect(200);
    await api.post(`${po}/submit`, 'Mert').expect(422); // already submitted

    // who may approve
    await api.post(`${po}/approve`, 'Ayşe').expect(403); // requester role
    await api.post(`${po}/approve`, 'Mert').expect(403); // buyer role
    await api.post(`${po}/approve`, 'Deniz').expect(200); // tier 3 may cover step 1
    const afterFirst = (await api.get(po).expect(200)).body;
    expect(afterFirst.steps.map((s: { status: string }) => s.status)).toEqual([
      'approved',
      'pending',
      'pending',
    ]);
    const again = await api.post(`${po}/approve`, 'Deniz').expect(422); // nobody decides two steps
    expect(again.body.error.message).toMatch(/already decided/);
    const tooLow = await api.post(`${po}/approve`, 'Selin').expect(422); // step 2 needs tier 2
    expect(tooLow.body.error.message).toMatch(/tier 2/);
    await api.post(`${po}/approve`, 'Burak', { comment: 'within budget' }).expect(200);
    await api.post(`${po}/issue`, 'Mert').expect(422); // step 3 pending: the database and the service both refuse
    const approved = (await api.post(`${po}/approve`, 'Kaan').expect(200)).body;
    expect(approved.status).toBe('approved');
    expect(approved.dispatch).toBeNull(); // approved is not sent

    // issue: queues the supplier message, awards the RFQ
    const issued = (await api.post(`${po}/issue`, 'Mert').expect(200)).body;
    expect(issued.status).toBe('issued');
    expect(issued.promisedDate).toBeTruthy();
    expect(issued.dispatch).toMatchObject({
      toEmail: 'po@nordic-parts.example',
      subject: `Purchase order PO-${issued.number}`,
    });
    const rfq = (await api.get(`/v1/rfqs/${s.rfqId}`).expect(200)).body.rfq;
    expect(rfq.status).toBe('awarded');
    const reqs = (await api.get('/v1/requisitions').expect(200)).body as {
      id: string;
      status: string;
    }[];
    expect(reqs.find((r) => r.id === s.requisitionId)!.status).toBe('ordered');
    await api.post(`${po}/cancel`, 'Mert').expect(422); // too late to cancel an issued order

    // goods receipt: partial, over-receipt, role
    const [laptop, dock] = issued.lines;
    await api
      .post(`${po}/receipts`, 'Mert', { lines: [{ poLineId: laptop.id, quantity: 1 }] })
      .expect(403);
    const part = (
      await api
        .post(`${po}/receipts`, 'Emre', {
          lines: [
            { poLineId: laptop.id, quantity: 6 },
            { poLineId: dock.id, quantity: 10 },
          ],
        })
        .expect(201)
    ).body;
    expect(part.status).toBe('partially_received');
    const over = await api
      .post(`${po}/receipts`, 'Emre', { lines: [{ poLineId: laptop.id, quantity: 5 }] })
      .expect(422);
    expect(over.body.error.message).toMatch(/exceed the ordered quantity/);
    const full = (
      await api
        .post(`${po}/receipts`, 'Emre', { lines: [{ poLineId: laptop.id, quantity: 4 }] })
        .expect(201)
    ).body;
    expect(full.status).toBe('received');
    expect(full.receipts).toHaveLength(2);

    // invoice: exact match is paid without a human; the same invoice number twice is refused
    const invoiceBody = {
      poId: issued.id,
      invoiceNumber: 'NP-2026-001',
      invoiceDate: '2026-12-12',
      lines: [
        { poLineId: laptop.id, quantity: 10, unitPriceMinor: 128_000 },
        { poLineId: dock.id, quantity: 10, unitPriceMinor: 18_000 },
      ],
    };
    await api.post('/v1/invoices', 'Mert', invoiceBody).expect(403);
    const invoice = (await api.post('/v1/invoices', 'Zeynep', invoiceBody).expect(201)).body;
    expect(invoice).toMatchObject({
      status: 'approved',
      matchDecision: 'auto_approved',
      totalMinor: 1_460_000,
    });
    expect(invoice.lines.map((l: { result: string }) => l.result)).toEqual(['matched', 'matched']);
    const dup = await api.post('/v1/invoices', 'Zeynep', invoiceBody).expect(409);
    expect(dup.body.error.message).toMatch(/duplicate invoice/);
    // everything is billed: a further invoice for the same goods is an exception
    const extra = (
      await api
        .post('/v1/invoices', 'Zeynep', { ...invoiceBody, invoiceNumber: 'NP-2026-002' })
        .expect(201)
    ).body;
    expect(extra).toMatchObject({ status: 'exception', matchDecision: 'exception' });
    expect(extra.lines[0].result).toBe('quantity_variance');

    // audit trail of the whole story
    const trail = (await api.get(po).expect(200)).body.audit.map(
      (e: { action: string }) => e.action,
    );
    expect(trail).toEqual([
      'po.draft_created',
      'po.submitted',
      'po.approve',
      'po.approve',
      'po.approve',
      'po.issued',
      'po.received',
      'po.received',
    ]);
  });

  it('a rejection ends the order and needs a comment; a rejected order cannot be issued', async () => {
    const po = await issuedLessPo();
    await api.post(`/v1/purchase-orders/${po}/submit`, 'Mert').expect(200);
    await api.post(`/v1/purchase-orders/${po}/reject`, 'Selin').expect(400);
    const rejected = (
      await api
        .post(`/v1/purchase-orders/${po}/reject`, 'Selin', { comment: 'over budget this quarter' })
        .expect(200)
    ).body;
    expect(rejected.status).toBe('rejected');
    expect(rejected.steps[0]).toMatchObject({
      status: 'rejected',
      comment: 'over budget this quarter',
    });
    await api.post(`/v1/purchase-orders/${po}/approve`, 'Burak').expect(422);
    await api.post(`/v1/purchase-orders/${po}/issue`, 'Mert').expect(422);
    // the RFQ is still open: a new PO can be drafted for it
    const rfqId = rfqOf.get(po)!;
    await api
      .post('/v1/purchase-orders', 'Mert', {
        rfqId,
        supplierId: api.dir.suppliers['Nordic'],
        rationale: 'second attempt',
      })
      .expect(201);
  });

  it('only one order per RFQ can be in flight', async () => {
    const s = await sourcing(api, {
      quotes: { Nordic: STANDARD_QUOTES['Nordic']!, Bosphorus: STANDARD_QUOTES['Bosphorus']! },
    });
    const a = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Nordic'],
          rationale: 'first',
        })
        .expect(201)
    ).body;
    const b = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Bosphorus'],
          rationale: 'Second opinion draft',
        })
        .expect(201)
    ).body;
    await api.post(`/v1/purchase-orders/${a.id}/submit`, 'Mert').expect(200);
    const clash = await api.post(`/v1/purchase-orders/${b.id}/submit`, 'Mert').expect(409);
    expect(clash.body.error.message).toMatch(/already in flight/);
  });
});

const rfqOf = new Map<string, string>();
async function issuedLessPo(): Promise<string> {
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
  rfqOf.set(po.id, s.rfqId);
  return po.id as string;
}

describe('3-way match through the API', () => {
  async function receivedPo(received: [number, number] = [10, 10]) {
    const po = await issuedPo(api);
    const [laptop, dock] = po.lines;
    await api
      .post(`/v1/purchase-orders/${po.id}/receipts`, 'Emre', {
        lines: [
          { poLineId: laptop!.id, quantity: received[0] },
          { poLineId: dock!.id, quantity: received[1] },
        ].filter((l) => l.quantity > 0),
      })
      .expect(201);
    return { po, laptop: laptop!, dock: dock! };
  }
  const bill = (
    poId: string,
    n: string,
    lines: { poLineId: string; quantity: number; unitPriceMinor: number }[],
  ) => ({ poId, invoiceNumber: n, invoiceDate: '2026-12-12', lines });

  it('a small overcharge inside the tolerance is paid with a note; a larger one is an exception', async () => {
    const { po, laptop, dock } = await receivedPo();
    // tolerance: 2 % or 5.00 EUR in total. laptop +1,000 minor = 0.78 %
    const small = (
      await api
        .post(
          '/v1/invoices',
          'Zeynep',
          bill(po.id, 'T-1', [
            { poLineId: laptop.id, quantity: 10, unitPriceMinor: 129_000 },
            { poLineId: dock.id, quantity: 10, unitPriceMinor: 18_000 },
          ]),
        )
        .expect(201)
    ).body;
    expect(small).toMatchObject({ status: 'approved', matchDecision: 'approved_within_tolerance' });
    expect(small.lines[0]).toMatchObject({
      result: 'within_tolerance',
      priceVarianceMinor: 10_000,
    });
    const { po: po2, laptop: l2, dock: d2 } = await receivedPo();
    const big = (
      await api
        .post(
          '/v1/invoices',
          'Zeynep',
          bill(po2.id, 'T-2', [
            { poLineId: l2.id, quantity: 10, unitPriceMinor: 140_000 },
            { poLineId: d2.id, quantity: 10, unitPriceMinor: 18_000 },
          ]),
        )
        .expect(201)
    ).body;
    expect(big).toMatchObject({ status: 'exception', matchDecision: 'exception' });
    expect(big.lines[0]).toMatchObject({ result: 'price_variance' });
    expect(big.lines[0].detail.reasons[0]).toMatch(/above the PO/);
  });

  it('bills for more than was received are exceptions; nothing received is an exception too', async () => {
    const { po, laptop, dock } = await receivedPo([6, 0]);
    const inv = (
      await api
        .post(
          '/v1/invoices',
          'Zeynep',
          bill(po.id, 'Q-1', [
            { poLineId: laptop.id, quantity: 10, unitPriceMinor: 128_000 },
            { poLineId: dock.id, quantity: 10, unitPriceMinor: 18_000 },
          ]),
        )
        .expect(201)
    ).body;
    expect(inv.lines.map((l: { result: string }) => l.result)).toEqual([
      'quantity_variance',
      'not_received',
    ]);
    expect(inv.lines[0].detail).toMatchObject({ quantityOver: 4, receivedQty: 6, orderedQty: 10 });
    const ok = (
      await api
        .post(
          '/v1/invoices',
          'Zeynep',
          bill(po.id, 'Q-2', [{ poLineId: laptop.id, quantity: 6, unitPriceMinor: 128_000 }]),
        )
        .expect(201)
    ).body;
    expect(ok.status).toBe('approved');
  });

  it('a supplier-specific tolerance overrides the global one', async () => {
    const { po, laptop, dock } = await receivedPo();
    const line = (price: number) => [
      { poLineId: laptop.id, quantity: 10, unitPriceMinor: price },
      { poLineId: dock.id, quantity: 10, unitPriceMinor: 18_000 },
    ];
    const before = (
      await api.post('/v1/invoices', 'Zeynep', bill(po.id, 'S-1', line(140_000))).expect(201)
    ).body;
    expect(before.status).toBe('exception'); // 9.4 % above
    await api
      .put('/v1/tolerance-rules', 'Mert', {
        supplierId: api.dir.suppliers['Nordic'],
        pricePct: 10,
        priceAbsMinor: 0,
        qtyPct: 0,
      })
      .expect(403);
    await api
      .put('/v1/tolerance-rules', 'Zeynep', {
        supplierId: api.dir.suppliers['Nordic'],
        pricePct: 10,
        priceAbsMinor: 0,
        qtyPct: 0,
      })
      .expect(200);
    const { po: po2, laptop: l2, dock: d2 } = await receivedPo();
    const after = (
      await api
        .post(
          '/v1/invoices',
          'Zeynep',
          bill(po2.id, 'S-2', [
            { poLineId: l2.id, quantity: 10, unitPriceMinor: 140_000 },
            { poLineId: d2.id, quantity: 10, unitPriceMinor: 18_000 },
          ]),
        )
        .expect(201)
    ).body;
    expect(after).toMatchObject({ status: 'approved', matchDecision: 'approved_within_tolerance' });
    await api
      .put('/v1/tolerance-rules', 'Zeynep', {
        supplierId: api.dir.suppliers['Nordic'],
        pricePct: 2,
        priceAbsMinor: 500,
        qtyPct: 2,
      })
      .expect(200);
  });

  it('exceptions are resolved by a second clerk, with a written reason', async () => {
    const { po, laptop, dock } = await receivedPo();
    const inv = (
      await api
        .post(
          '/v1/invoices',
          'Zeynep',
          bill(po.id, 'R-1', [
            { poLineId: laptop.id, quantity: 10, unitPriceMinor: 150_000 },
            { poLineId: dock.id, quantity: 10, unitPriceMinor: 18_000 },
          ]),
        )
        .expect(201)
    ).body;
    expect(inv.status).toBe('exception');
    const path = `/v1/invoices/${inv.id}/resolve`;
    const self = await api
      .post(path, 'Zeynep', { decision: 'approve', reason: 'I know this supplier well enough' })
      .expect(422);
    expect(self.body.error.message).toMatch(/segregation/);
    await api.post(path, 'Mert', { decision: 'approve', reason: 'not my job at all' }).expect(403);
    await api.post(path, 'Okan', { decision: 'approve', reason: 'short' }).expect(400);
    const resolved = (
      await api
        .post(path, 'Okan', {
          decision: 'approve',
          reason: 'Supplier price list changed; confirmed by phone',
        })
        .expect(200)
    ).body;
    expect(resolved).toMatchObject({
      status: 'approved',
      matchDecision: 'exception',
      resolvedBy: 'Okan Polat',
    });
    await api.post(path, 'Okan', { decision: 'reject', reason: 'changed my mind' }).expect(409);
    // an approved exception now counts as billed
    const pos = (await api.get(`/v1/purchase-orders/${po.id}`).expect(200)).body;
    expect(pos.lines.map((l: { invoicedQty: number }) => l.invoicedQty)).toEqual([10, 10]);
  });

  it('a rejected invoice does not count as billed', async () => {
    const { po, laptop } = await receivedPo();
    const inv = (
      await api
        .post(
          '/v1/invoices',
          'Zeynep',
          bill(po.id, 'J-1', [{ poLineId: laptop.id, quantity: 10, unitPriceMinor: 190_000 }]),
        )
        .expect(201)
    ).body;
    await api
      .post(`/v1/invoices/${inv.id}/resolve`, 'Okan', {
        decision: 'reject',
        reason: 'wrong price, ask for credit note',
      })
      .expect(200);
    const again = (
      await api
        .post(
          '/v1/invoices',
          'Zeynep',
          bill(po.id, 'J-2', [{ poLineId: laptop.id, quantity: 10, unitPriceMinor: 128_000 }]),
        )
        .expect(201)
    ).body;
    expect(again.status).toBe('approved');
  });

  it('invoices only for issued orders and only for lines of that order', async () => {
    const s = await sourcing(api, { quotes: { Nordic: STANDARD_QUOTES['Nordic']! } });
    const draft = (
      await api
        .post('/v1/purchase-orders', 'Mert', {
          rfqId: s.rfqId,
          supplierId: api.dir.suppliers['Nordic'],
          rationale: 'only quote',
        })
        .expect(201)
    ).body;
    const refused = await api
      .post(
        '/v1/invoices',
        'Zeynep',
        bill(draft.id, 'D-1', [
          { poLineId: draft.lines[0].id, quantity: 1, unitPriceMinor: 128_000 },
        ]),
      )
      .expect(422);
    expect(refused.body.error.message).toMatch(/only for issued orders/);
    const { po } = await receivedPo();
    const foreign = await api
      .post(
        '/v1/invoices',
        'Zeynep',
        bill(po.id, 'D-2', [{ poLineId: draft.lines[0].id, quantity: 1, unitPriceMinor: 128_000 }]),
      )
      .expect(400);
    expect(foreign.body.error.message).toMatch(/outside this purchase order/);
  });
});

describe('reports', () => {
  it('spend shares add up and follow what was actually ordered and billed', async () => {
    const spend = (await api.get('/v1/reports/spend').expect(200)).body as {
      supplierName: string;
      committedMinor: number;
      invoicedMinor: number;
      sharePct: number | null;
      orders: number;
    }[];
    const total = spend.reduce((t, r) => t + r.committedMinor, 0);
    expect(total).toBeGreaterThan(0);
    const shares = spend.reduce((t, r) => t + (r.sharePct ?? 0), 0);
    expect(shares).toBeGreaterThan(99.5);
    expect(shares).toBeLessThan(100.5);
    const alpine = spend.find((r) => r.supplierName.startsWith('Alpine'))!;
    expect(alpine).toMatchObject({ orders: 8, committedMinor: 8 * 200_000 });
    const overview = (await api.get('/v1/reports/overview').expect(200)).body;
    expect(overview.poByStatus.received).toBeGreaterThanOrEqual(36);
  });
});

// keep helper imports used
void approveAndIssue;
