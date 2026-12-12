'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AgentRun,
  AgentStep,
  call,
  eur,
  Invoice,
  Overview,
  Perf,
  pct,
  PoDetail,
  PoSummary,
  Ranked,
  Requisition,
  RfqDetail,
  Spend,
  Supplier,
  User,
} from '../lib/api';

type Tab = 'sourcing' | 'orders' | 'invoices' | 'reports';
const short = (s: string) => s.split(' ')[0] ?? s;

function useAction(setErr: (m: string) => void) {
  return useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        setErr('');
        return await fn();
      } catch (e) {
        setErr((e as Error).message);
        return undefined;
      }
    },
    [setErr],
  );
}

// ---------------------------------------------------------------------------------------------------------------------
function AgentTrace({ run }: { run: AgentRun }) {
  const label = (s: AgentStep) => (s.kind === 'assistant' ? 'model' : s.tool);
  return (
    <div data-testid="agent-trace">
      <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
        provider <span className="mono">{run.provider}</span> ·{' '}
        {run.steps.filter((s) => s.kind === 'tool').length} tool calls · every call is stored with
        its arguments and result
      </div>
      <div className="trace">
        {run.steps.map((s) => (
          <div className="it" key={s.n}>
            {s.kind === 'tool' ? (
              <>
                <span className="tool">→ {label(s)}</span>{' '}
                <span className={`st ${s.status}`}>{s.status}</span>{' '}
                <span className="muted">{s.ms} ms</span>
                {s.status === 'refused' && (
                  <div className="bad" style={{ fontSize: 12 }}>
                    {String((s.result as { error?: string })?.error ?? 'refused')}
                  </div>
                )}
                {s.status === 'ok' && <pre>{JSON.stringify(s.result, null, 1).slice(0, 260)}</pre>}
              </>
            ) : (
              <>
                <span className="muted">model</span>{' '}
                {s.args ? (
                  <span className="mono">asks for {(s.args as string[]).join(', ')}</span>
                ) : null}
                {s.text && <div style={{ fontSize: 13 }}>{s.text}</div>}
              </>
            )}
          </div>
        ))}
      </div>
      {run.recommendation && (
        <div className="rec">
          <h3>
            {run.recommendation.supplierName
              ? `${run.recommendation.draftPoNumber ? 'Drafted for' : 'Recommendation:'} ${run.recommendation.supplierName}`
              : 'No recommendation'}
          </h3>
          <div style={{ fontSize: 13 }}>
            {run.recommendation.rationale || run.recommendation.summary}
          </div>
          {run.recommendation.draftPoNumber && (
            <div className="muted" style={{ marginTop: 6 }}>
              Draft PO #{run.recommendation.draftPoNumber} (
              {eur(run.recommendation.totalMinor ?? 0)}) is waiting in <b>Purchase orders</b>: only
              a human can submit it, and it still needs approvals.
            </div>
          )}
        </div>
      )}
      {run.error && <div className="err">run failed: {run.error}</div>}
    </div>
  );
}

function SourcingTab({
  user,
  users,
  suppliers,
  setErr,
  goPo,
}: {
  user: User | undefined;
  users: User[];
  suppliers: Supplier[];
  setErr: (m: string) => void;
  goPo: (id: string) => void;
}) {
  const act = useAction(setErr);
  const [reqs, setReqs] = useState<Requisition[]>([]);
  const [selId, setSelId] = useState<string | null>(null);
  const [rfq, setRfq] = useState<RfqDetail | null>(null);
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [busy, setBusy] = useState(false);
  const sel = reqs.find((r) => r.id === selId) ?? null;
  const uid = user?.id;

  const load = useCallback(async () => {
    const list = await call<Requisition[]>('/v1/requisitions');
    setReqs(list);
    setSelId((cur) => cur ?? list[0]?.id ?? null);
  }, []);
  useEffect(() => {
    load().catch(() => {});
  }, [load]);
  const loadRfq = useCallback(async (id: string | null) => {
    if (!id) {
      setRfq(null);
      setRuns([]);
      return;
    }
    setRfq(await call<RfqDetail>(`/v1/rfqs/${id}`));
    setRuns(await call<AgentRun[]>(`/v1/rfqs/${id}/agent-runs`));
  }, []);
  useEffect(() => {
    loadRfq(sel?.rfqId ?? null).catch(() => {});
  }, [sel?.rfqId, sel?.status, loadRfq]);

  const newDemoRequisition = () =>
    act(async () => {
      const r = await call<Requisition>('/v1/requisitions', uid, 'POST', {
        department: 'IT',
        justification: 'Laptop refresh for the new engineering hires',
        lines: [
          { description: 'Laptop 14 inch', quantity: 10, estUnitPriceMinor: 120000 },
          { description: 'Docking station', quantity: 10, estUnitPriceMinor: 17000 },
        ],
      });
      await load();
      setSelId(r.id);
    });
  const openRfq = () =>
    act(async () => {
      await call(`/v1/requisitions/${sel!.id}/rfq`, uid, 'POST', {
        supplierIds: suppliers.filter((s) => s.name !== 'Danube Logistics').map((s) => s.id),
        dueDate: '2099-01-31',
      });
      await load();
    });
  const sampleQuotes = () =>
    act(async () => {
      const plan: Record<string, [number, number, number, number, string?]> = {
        'Alpine Office Supply': [118000, 17000, 21, 30],
        'Bosphorus Trading': [122000, 17500, 10, 45],
        'Nordic Parts': [128000, 18000, 5, 30],
        'Carpathian Wholesale': [90000, 12000, 3, 30, '2020-01-01'],
      };
      for (const q of rfq!.rfq.quotes) if (plan[q.supplierName]) delete plan[q.supplierName];
      for (const [name, [laptop, dock, lead, terms, valid]] of Object.entries(plan)) {
        const s = suppliers.find((x) => x.name === name);
        if (!s || !rfq!.rfq.invited.some((i) => i.id === s.id)) continue;
        await call(`/v1/rfqs/${rfq!.rfq.id}/quotes`, uid, 'POST', {
          supplierId: s.id,
          leadTimeDays: lead,
          paymentTermsDays: terms,
          validUntil: valid ?? '2099-12-31',
          notes: '',
          prices: [
            { requisitionLineId: rfq!.rfq.lines[0]!.id, unitPriceMinor: laptop },
            { requisitionLineId: rfq!.rfq.lines[1]!.id, unitPriceMinor: dock },
          ],
        });
      }
      await loadRfq(rfq!.rfq.id);
    });
  const runAgent = async () => {
    setBusy(true);
    await act(async () => {
      await call(`/v1/rfqs/${rfq!.rfq.id}/agent-runs`, uid, 'POST');
      await loadRfq(rfq!.rfq.id);
    });
    setBusy(false);
  };
  const draftFrom = (r: Ranked) =>
    act(async () => {
      const rationale =
        r.rank > 1
          ? (window.prompt(`This supplier ranks #${r.rank}. Why not #1?`) ?? '')
          : 'Top-ranked on the scorecard';
      const po = await call<PoDetail>('/v1/purchase-orders', uid, 'POST', {
        rfqId: rfq!.rfq.id,
        supplierId: r.supplierId,
        rationale,
      });
      goPo(po.id);
    });
  const latest = runs[0];
  const maxScore = 100;

  return (
    <div className="split" style={{ gridTemplateColumns: '340px 1fr' }}>
      <div className="card">
        <div className="controls">
          <h2 style={{ margin: 0 }}>Requisitions</h2>
          <span className="spacer" />
          <button className="act neutral" onClick={newDemoRequisition}>
            + demo requisition
          </button>
        </div>
        <ul className="list" style={{ marginTop: 8 }}>
          {reqs.map((r) => (
            <li key={r.id} className={r.id === selId ? 'sel' : ''} onClick={() => setSelId(r.id)}>
              <span>
                <b>REQ-{r.number}</b> · {r.department}
                <div className="muted" style={{ fontSize: 12 }}>
                  {r.lines.map((l) => `${l.quantity}x ${l.description}`).join(', ')}
                </div>
              </span>
              <span className={`st ${r.status}`}>{r.status}</span>
            </li>
          ))}
        </ul>
        {reqs.length === 0 && (
          <div className="empty">No requisitions. Act as a requester or buyer and create one.</div>
        )}
      </div>
      <div>
        {sel && !rfq && (
          <div className="card">
            <h2>REQ-{sel.number}</h2>
            <p>{sel.justification}</p>
            <button className="act" onClick={openRfq}>
              Open RFQ and invite suppliers
            </button>{' '}
            <span className="muted">(buyer)</span>
          </div>
        )}
        {rfq && (
          <>
            <div className="card" data-testid="rfq">
              <div className="controls">
                <h2 style={{ margin: 0 }}>
                  RFQ-{rfq.rfq.number}{' '}
                  <span className={`st ${rfq.rfq.status}`}>{rfq.rfq.status}</span>
                </h2>
                <span className="spacer" />
                <button className="act neutral" onClick={sampleQuotes}>
                  Load sample quotes
                </button>
              </div>
              <table style={{ marginTop: 8 }}>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Supplier</th>
                    <th className="num">Total</th>
                    <th className="num">Lead</th>
                    <th className="num">Terms</th>
                    <th>Score</th>
                    <th className="num">Reliability</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {rfq.scorecard.ranked.map((r) => (
                    <tr key={r.supplierId}>
                      <td>{r.rank}</td>
                      <td>
                        {r.supplierName}
                        {!r.hasHistory && <span className="badge">new supplier</span>}
                      </td>
                      <td className="num">
                        {eur(r.totalMinor)}
                        {r.riskAdjustedTotalMinor !== r.totalMinor && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            risk-adj. {eur(r.riskAdjustedTotalMinor)}
                          </div>
                        )}
                      </td>
                      <td className="num">{r.leadTimeDays} d</td>
                      <td className="num">{r.paymentTermsDays} d</td>
                      <td>
                        <span
                          className="scorebar"
                          style={{ width: `${(r.score / maxScore) * 90}px` }}
                        />{' '}
                        <b>{r.score.toFixed(1)}</b>
                      </td>
                      <td className="num">{pct(r.components.reliability)}</td>
                      <td>
                        {rfq.rfq.status === 'open' && (
                          <button className="act neutral" onClick={() => draftFrom(r)}>
                            Draft PO
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {rfq.scorecard.disqualified.map((d) => (
                    <tr key={d.supplierId}>
                      <td>–</td>
                      <td>{d.supplierName}</td>
                      <td colSpan={5} className="bad" style={{ fontSize: 12 }}>
                        disqualified: {d.reasons.join('; ')}
                      </td>
                      <td />
                    </tr>
                  ))}
                </tbody>
              </table>
              {rfq.scorecard.ranked.length === 0 && rfq.scorecard.disqualified.length === 0 && (
                <div className="empty">No quotes yet.</div>
              )}
              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                Score = 50% price (history-adjusted) + 20% lead time + 20% reliability + 10% payment
                terms. Supplier notes are not an input.
              </div>
              {rfq.rfq.quotes
                .filter((q) => q.notes)
                .map((q) => (
                  <div key={q.id} className="note" style={{ marginTop: 8 }}>
                    <b>{q.supplierName}</b> wrote (untrusted text, shown as data): {q.notes}
                  </div>
                ))}
            </div>
            <div className="card">
              <div className="controls">
                <h2 style={{ margin: 0 }}>Procurement agent</h2>
                <span className="spacer" />
                <span className="muted" style={{ fontSize: 12 }}>
                  can read and draft one PO · cannot approve, issue or send
                </span>
                <button
                  className="act"
                  disabled={busy || rfq.rfq.status !== 'open'}
                  onClick={runAgent}
                >
                  {busy ? 'Working…' : 'Ask the agent'}
                </button>
              </div>
              {latest ? (
                <AgentTrace run={latest} />
              ) : (
                <div className="empty">
                  Ask the agent to compare the quotes. You will see every tool it calls.
                </div>
              )}
              {latest?.recommendation?.draftPoId && (
                <button
                  className="act neutral"
                  style={{ marginTop: 8 }}
                  onClick={() => goPo(latest.recommendation!.draftPoId!)}
                >
                  Open draft PO #{latest.recommendation.draftPoNumber}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
function OrdersTab({
  user,
  setErr,
  focus,
  onChanged,
}: {
  user: User | undefined;
  setErr: (m: string) => void;
  focus: string | null;
  onChanged: () => void;
}) {
  const act = useAction(setErr);
  const [list, setList] = useState<PoSummary[]>([]);
  const [selId, setSelId] = useState<string | null>(null);
  const [po, setPo] = useState<PoDetail | null>(null);
  const [comment, setComment] = useState('');
  const [qty, setQty] = useState<Record<string, number>>({});
  const uid = user?.id;
  const load = useCallback(async () => {
    const l = await call<PoSummary[]>('/v1/purchase-orders');
    setList(l);
    setSelId((cur) => cur ?? l[0]?.id ?? null);
  }, []);
  useEffect(() => {
    load().catch(() => {});
  }, [load]);
  useEffect(() => {
    if (focus) setSelId(focus);
  }, [focus]);
  const loadPo = useCallback(async () => {
    if (selId) setPo(await call<PoDetail>(`/v1/purchase-orders/${selId}`));
  }, [selId]);
  useEffect(() => {
    loadPo().catch(() => {});
  }, [loadPo]);
  const refresh = async () => {
    await load();
    await loadPo();
    onChanged();
  };
  const post = (path: string, body?: unknown) =>
    act(async () => {
      await call(`/v1/purchase-orders/${po!.id}/${path}`, uid, 'POST', body);
      await refresh();
    });
  const nextStep = po?.steps.find((s) => s.status === 'pending');

  return (
    <div className="split">
      <div className="card">
        <h2>Purchase orders</h2>
        <ul className="list">
          {list.map((p) => (
            <li key={p.id} className={p.id === selId ? 'sel' : ''} onClick={() => setSelId(p.id)}>
              <span>
                <b>PO-{p.number}</b> · {p.supplierName}
                {p.createdByAgent && <span className="badge">agent draft</span>}
                <div className="muted" style={{ fontSize: 12 }}>
                  {eur(p.totalMinor)} · approvals {p.approvals}
                </div>
              </span>
              <span className={`st ${p.status}`}>{p.status.replace('_', ' ')}</span>
            </li>
          ))}
        </ul>
        {list.length === 0 && (
          <div className="empty">No purchase orders yet. Draft one from an RFQ.</div>
        )}
      </div>
      {po && (
        <div className="card" data-testid="po-detail">
          <div className="controls">
            <h2 style={{ margin: 0 }}>
              PO-{po.number} · {po.supplier.name}
            </h2>
            <span className={`st ${po.status}`}>{po.status.replace('_', ' ')}</span>
            {po.createdByAgent && <span className="badge">drafted by the agent</span>}
            <span className="spacer" />
            <b>{eur(po.totalMinor)}</b>
          </div>
          <div className="muted" style={{ fontSize: 12 }}>
            requested by {po.requestedBy.name} ·{' '}
            {po.createdBy ? `drafted by ${po.createdBy.name}` : 'drafted by the sourcing agent'} ·
            payment terms {po.paymentTermsDays} days
            {po.promisedDate ? ` · delivery promised ${po.promisedDate}` : ''}
          </div>
          {po.createdByAgent && po.scorecardRank != null && po.scorecardRank > 1 && (
            <div
              className="note"
              style={{ marginTop: 8, borderLeftColor: 'var(--bad)' }}
              data-testid="rank-warning"
            >
              ⚠ The agent drafted this for the supplier ranked <b>#{po.scorecardRank}</b> on the
              deterministic scorecard. Read its rationale before submitting.
            </div>
          )}
          {po.createdByAgent && po.scorecardRank === 1 && (
            <div className="muted" style={{ marginTop: 6, fontSize: 12 }}>
              Agent draft for the supplier ranked #1 on the scorecard.
            </div>
          )}
          {po.rationale && (
            <div className="note" style={{ marginTop: 8, borderLeftColor: 'var(--accent)' }}>
              {po.rationale}
            </div>
          )}
          <table style={{ marginTop: 10 }}>
            <thead>
              <tr>
                <th>#</th>
                <th>Item</th>
                <th className="num">Ordered</th>
                <th className="num">Unit price</th>
                <th className="num">Received</th>
                <th className="num">Invoiced</th>
                {['issued', 'partially_received'].includes(po.status) &&
                  user?.role === 'receiver' && <th>Receive</th>}
              </tr>
            </thead>
            <tbody>
              {po.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.lineNo}</td>
                  <td>{l.description}</td>
                  <td className="num">{l.quantity}</td>
                  <td className="num">{eur(l.unitPriceMinor)}</td>
                  <td className="num">{l.receivedQty}</td>
                  <td className="num">{l.invoicedQty}</td>
                  {['issued', 'partially_received'].includes(po.status) &&
                    user?.role === 'receiver' && (
                      <td>
                        <input
                          className="mini"
                          type="number"
                          min={0}
                          value={qty[l.id] ?? 0}
                          onChange={(e) => setQty({ ...qty, [l.id]: Number(e.target.value) })}
                        />
                      </td>
                    )}
                </tr>
              ))}
            </tbody>
          </table>
          {['issued', 'partially_received'].includes(po.status) && user?.role === 'receiver' && (
            <button
              className="act"
              style={{ marginTop: 8 }}
              onClick={() =>
                post('receipts', {
                  lines: po.lines
                    .filter((l) => (qty[l.id] ?? 0) > 0)
                    .map((l) => ({ poLineId: l.id, quantity: qty[l.id] })),
                }).then(() => setQty({}))
              }
            >
              Record goods receipt
            </button>
          )}
          <h2 style={{ marginTop: 14 }}>
            Approval chain ({po.requiredLevels} tier{po.requiredLevels > 1 ? 's' : ''} for this
            amount)
          </h2>
          <div className="chain" data-testid="chain">
            {po.steps.length === 0 && (
              <span className="muted">
                Created when the draft is submitted. Totals under €1,000 need 1 approval, under
                €10,000 2, under €50,000 3, above that 4.
              </span>
            )}
            {po.steps.map((s) => (
              <div
                key={s.stepNo}
                className={`step ${s.status} ${po.status === 'pending_approval' && nextStep?.stepNo === s.stepNo ? 'next' : ''}`}
              >
                <b>Tier {s.requiredLevel}</b> <span className={`st ${s.status}`}>{s.status}</span>
                <div style={{ fontSize: 12 }}>{s.approver ? s.approver.name : 'waiting'}</div>
                {s.comment && (
                  <div className="muted" style={{ fontSize: 11 }}>
                    “{s.comment}”
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="row">
            {po.status === 'draft' && (
              <button className="act" onClick={() => post('submit')}>
                Submit for approval
              </button>
            )}
            {po.status === 'pending_approval' && (
              <>
                <input
                  placeholder="comment (required to reject)"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  style={{ minWidth: 260 }}
                />
                <button className="act" onClick={() => post('approve', { comment })}>
                  Approve step {nextStep?.stepNo}
                </button>
                <button className="act danger" onClick={() => post('reject', { comment })}>
                  Reject
                </button>
              </>
            )}
            {po.status === 'approved' && (
              <button className="act" onClick={() => post('issue')}>
                Issue to supplier
              </button>
            )}
            {['draft', 'pending_approval', 'approved'].includes(po.status) && (
              <button className="act neutral" onClick={() => post('cancel')}>
                Cancel
              </button>
            )}
            <span className="muted" style={{ fontSize: 12 }}>
              acting as {user?.name} ({user?.role}
              {user?.approvalLevel ? ` · tier ${user.approvalLevel}` : ''}); the server enforces
              tier, order and segregation of duties
            </span>
          </div>
          {po.dispatch && (
            <>
              <h2>Message queued to the supplier</h2>
              <div className="mail">
                To: {po.dispatch.toEmail}
                {'\n'}Subject: {po.dispatch.subject}
              </div>
            </>
          )}
          {po.receipts.length > 0 && (
            <>
              <h2 style={{ marginTop: 12 }}>Goods receipts</h2>
              {po.receipts.map((r) => (
                <div key={r.number} className="muted">
                  GRN-{r.number} · {r.receivedBy} ·{' '}
                  {r.lines.map((l) => `${l.quantity}`).join(' + ')} units
                </div>
              ))}
            </>
          )}
          <h2 style={{ marginTop: 12 }}>Audit trail</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            {po.audit
              .map((a) => `${a.action}${a.actorKind === 'agent' ? ' (agent)' : ''}`)
              .join('  →  ')}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
function MatchTable({ inv }: { inv: Invoice }) {
  return (
    <table data-testid="match">
      <thead>
        <tr>
          <th>Line</th>
          <th className="num">Ordered</th>
          <th className="num">Received</th>
          <th className="num">Billed before</th>
          <th className="num">Invoiced</th>
          <th className="num">PO price</th>
          <th className="num">Invoice price</th>
          <th className="num">Variance</th>
          <th>Result</th>
        </tr>
      </thead>
      <tbody>
        {inv.lines.map((l) => (
          <tr key={l.poLineId}>
            <td>{l.description}</td>
            <td className="num">{l.detail.orderedQty}</td>
            <td className="num">{l.detail.receivedQty}</td>
            <td className="num">{l.detail.alreadyInvoicedQty}</td>
            <td className="num">{l.quantity}</td>
            <td className="num">{eur(l.poUnitPriceMinor)}</td>
            <td className="num">{eur(l.unitPriceMinor)}</td>
            <td className={`num ${l.priceVarianceMinor > 0 ? 'bad' : ''}`}>
              {l.priceVarianceMinor === 0
                ? '–'
                : `${l.priceVarianceMinor > 0 ? '+' : ''}${eur(l.priceVarianceMinor)} (${l.detail.priceVariancePct}%)`}
            </td>
            <td>
              <span className={`st ${l.result}`}>{l.result.replace('_', ' ')}</span>
              {(l.detail.reasons ?? []).map((r) => (
                <div key={r} className="muted" style={{ fontSize: 11 }}>
                  {r}
                </div>
              ))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function InvoicesTab({
  user,
  setErr,
  onChanged,
}: {
  user: User | undefined;
  setErr: (m: string) => void;
  onChanged: () => void;
}) {
  const act = useAction(setErr);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [pos, setPos] = useState<PoSummary[]>([]);
  const [selId, setSelId] = useState<string | null>(null);
  const [poId, setPoId] = useState('');
  const [po, setPo] = useState<PoDetail | null>(null);
  const [lines, setLines] = useState<Record<string, { qty: number; price: number }>>({});
  const [number, setNumber] = useState('INV-1001');
  const [reason, setReason] = useState('');
  const uid = user?.id;
  const load = useCallback(async () => {
    const list = await call<Invoice[]>('/v1/invoices');
    setInvoices(list);
    setSelId((cur) => cur ?? list[0]?.id ?? null);
    setPos(
      (await call<PoSummary[]>('/v1/purchase-orders')).filter((p) =>
        ['issued', 'partially_received', 'received'].includes(p.status),
      ),
    );
  }, []);
  useEffect(() => {
    load().catch(() => {});
  }, [load]);
  useEffect(() => {
    if (!poId) {
      setPo(null);
      return;
    }
    call<PoDetail>(`/v1/purchase-orders/${poId}`)
      .then((p) => {
        setPo(p);
        setLines(
          Object.fromEntries(
            p.lines.map((l) => [
              l.id,
              {
                qty: Math.max((l.requiresReceipt ? l.receivedQty : l.quantity) - l.invoicedQty, 0),
                price: l.unitPriceMinor,
              },
            ]),
          ),
        );
      })
      .catch(() => {});
  }, [poId]);
  const sel = invoices.find((i) => i.id === selId) ?? null;
  const submit = () =>
    act(async () => {
      const inv = await call<Invoice>('/v1/invoices', uid, 'POST', {
        poId,
        invoiceNumber: number,
        invoiceDate: new Date().toISOString().slice(0, 10),
        lines: Object.entries(lines)
          .filter(([, v]) => v.qty > 0)
          .map(([poLineId, v]) => ({ poLineId, quantity: v.qty, unitPriceMinor: v.price })),
      });
      setNumber(`INV-${Math.floor(Math.random() * 9000 + 1000)}`);
      await load();
      setSelId(inv.id);
      onChanged();
    });
  const resolve = (decision: 'approve' | 'reject') =>
    act(async () => {
      await call(`/v1/invoices/${sel!.id}/resolve`, uid, 'POST', { decision, reason });
      setReason('');
      await load();
      onChanged();
    });

  return (
    <div className="split">
      <div>
        <div className="card">
          <h2>
            Register supplier invoice{' '}
            <span className="muted" style={{ textTransform: 'none' }}>
              (AP clerk)
            </span>
          </h2>
          <select
            className="wide"
            value={poId}
            onChange={(e) => setPoId(e.target.value)}
            aria-label="purchase order"
          >
            <option value="">Choose an issued purchase order…</option>
            {pos.map((p) => (
              <option key={p.id} value={p.id}>
                PO-{p.number} · {p.supplierName} · {eur(p.totalMinor)}
              </option>
            ))}
          </select>
          {po && (
            <>
              <div className="row">
                <input
                  value={number}
                  onChange={(e) => setNumber(e.target.value)}
                  aria-label="invoice number"
                />
              </div>
              {po.lines.map((l) => (
                <div key={l.id} className="row">
                  <span style={{ width: 130 }}>{l.description}</span>
                  <input
                    className="mini"
                    type="number"
                    aria-label={`qty ${l.lineNo}`}
                    value={lines[l.id]?.qty ?? 0}
                    onChange={(e) =>
                      setLines({
                        ...lines,
                        [l.id]: {
                          qty: Number(e.target.value),
                          price: lines[l.id]?.price ?? l.unitPriceMinor,
                        },
                      })
                    }
                  />
                  <span className="muted">x</span>
                  <input
                    className="mini"
                    type="number"
                    aria-label={`price ${l.lineNo}`}
                    value={lines[l.id]?.price ?? l.unitPriceMinor}
                    onChange={(e) =>
                      setLines({
                        ...lines,
                        [l.id]: { qty: lines[l.id]?.qty ?? 0, price: Number(e.target.value) },
                      })
                    }
                  />
                  <span className="muted" style={{ fontSize: 11 }}>
                    PO {eur(l.unitPriceMinor)} · rec. {l.receivedQty}
                  </span>
                </div>
              ))}
              <button className="act" onClick={submit}>
                Register and match
              </button>
            </>
          )}
        </div>
        <div className="card">
          <h2>Invoices</h2>
          <ul className="list">
            {invoices.map((i) => (
              <li key={i.id} className={i.id === selId ? 'sel' : ''} onClick={() => setSelId(i.id)}>
                <span>
                  <b>{i.invoiceNumber}</b> · {i.supplier.name}
                  <div className="muted" style={{ fontSize: 12 }}>
                    PO-{i.poNumber} · {eur(i.totalMinor)} · {i.matchDecision.replace(/_/g, ' ')}
                  </div>
                </span>
                <span className={`st ${i.status}`}>{i.status}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="card">
        {sel ? (
          <>
            <div className="controls">
              <h2 style={{ margin: 0 }}>
                {sel.invoiceNumber} · 3-way match against PO-{sel.poNumber}
              </h2>
              <span className={`st ${sel.status}`}>{sel.status}</span>
              <span className="spacer" />
              <b>{eur(sel.totalMinor)}</b>
            </div>
            <div className="muted" style={{ fontSize: 12, margin: '4px 0 10px' }}>
              registered by {sel.registeredBy} · decision{' '}
              <b>{sel.matchDecision.replace(/_/g, ' ')}</b>
              {sel.resolvedBy ? ` · resolved by ${sel.resolvedBy}: “${sel.resolutionReason}”` : ''}
            </div>
            <MatchTable inv={sel} />
            {sel.status === 'exception' && (
              <div style={{ marginTop: 12 }}>
                <h2>Exception queue</h2>
                <textarea
                  aria-label="resolution reason"
                  placeholder="Reason (at least 10 characters to approve). The clerk who registered the invoice cannot resolve it."
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
                <div className="row">
                  <button className="act" onClick={() => resolve('approve')}>
                    Approve with override
                  </button>
                  <button className="act danger" onClick={() => resolve('reject')}>
                    Reject invoice
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="empty">Select or register an invoice</div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
function ReportsTab() {
  const [spend, setSpend] = useState<Spend[]>([]);
  const [perf, setPerf] = useState<Perf[]>([]);
  const [tol, setTol] = useState<
    { supplierName: string | null; pricePct: number; priceAbsMinor: number; qtyPct: number }[]
  >([]);
  useEffect(() => {
    call<Spend[]>('/v1/reports/spend')
      .then(setSpend)
      .catch(() => {});
    call<Perf[]>('/v1/reports/supplier-performance')
      .then(setPerf)
      .catch(() => {});
    call<typeof tol>('/v1/tolerance-rules')
      .then(setTol)
      .catch(() => {});
  }, []);
  return (
    <div className="cols">
      <div className="card" data-testid="spend">
        <h2>Spend by supplier (committed vs invoiced)</h2>
        <table>
          <thead>
            <tr>
              <th>Supplier</th>
              <th className="num">Orders</th>
              <th className="num">Committed</th>
              <th className="num">Invoiced</th>
              <th>Share</th>
            </tr>
          </thead>
          <tbody>
            {spend.map((s) => (
              <tr key={s.supplierId}>
                <td>{s.supplierName}</td>
                <td className="num">{s.orders}</td>
                <td className="num">{eur(s.committedMinor)}</td>
                <td className="num">{eur(s.invoicedMinor)}</td>
                <td>
                  <span className="scorebar" style={{ width: `${(s.sharePct ?? 0) * 1.2}px` }} />{' '}
                  {s.sharePct ?? 0}%
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <h2 style={{ marginTop: 14 }}>Match tolerances</h2>
        <table>
          <tbody>
            {tol.map((t, i) => (
              <tr key={i}>
                <td>{t.supplierName ?? 'Global'}</td>
                <td>
                  price ≤ {t.pricePct}% or ≤ {eur(t.priceAbsMinor)} in total
                </td>
                <td>quantity ≤ +{t.qtyPct}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card" data-testid="performance">
        <h2>Supplier track record (SQL view over real orders)</h2>
        <table>
          <thead>
            <tr>
              <th>Supplier</th>
              <th className="num">Delivered</th>
              <th className="num">On time</th>
              <th className="num">Days late</th>
              <th className="num">Invoice exceptions</th>
              <th className="num">Price vs PO</th>
            </tr>
          </thead>
          <tbody>
            {perf.map((p) => (
              <tr key={p.supplierId}>
                <td>{p.name}</td>
                <td className="num">{p.deliveredOrders}</td>
                <td className={`num ${p.onTimeRate != null && p.onTimeRate < 0.8 ? 'bad' : ''}`}>
                  {pct(p.onTimeRate)}
                </td>
                <td className="num">{p.avgDaysLate ?? '–'}</td>
                <td
                  className={`num ${p.exceptionRate != null && p.exceptionRate > 0.3 ? 'bad' : ''}`}
                >
                  {pct(p.exceptionRate)}
                </td>
                <td className="num">
                  {p.avgPriceVariance == null ? '–' : `${(p.avgPriceVariance * 100).toFixed(1)}%`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
          This is what the agent reads as “reliability”: new suppliers have no history and get a
          neutral value.
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
export default function Home() {
  const [tab, setTab] = useState<Tab>('sourcing');
  const [users, setUsers] = useState<User[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [userId, setUserId] = useState('');
  const [err, setErr] = useState('');
  const [focusPo, setFocusPo] = useState<string | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    (async () => {
      await call('/v1/demo/seed', undefined, 'POST').catch(() => {});
      const u = await call<User[]>('/v1/users');
      setUsers(u);
      setSuppliers(await call<Supplier[]>('/v1/suppliers'));
      setUserId((cur) => cur || u.find((x) => x.role === 'buyer')?.id || u[0]?.id || '');
    })().catch((e: Error) => setErr(`API not reachable: ${e.message}`));
  }, []);
  useEffect(() => {
    call<Overview>('/v1/reports/overview')
      .then(setOverview)
      .catch(() => {});
  }, [tick, tab]);
  const user = useMemo(() => users.find((u) => u.id === userId), [users, userId]);
  const goPo = (id: string) => {
    setFocusPo(id);
    setTab('orders');
    bump();
  };
  const tabs: [Tab, string][] = [
    ['sourcing', 'Sourcing & agent'],
    ['orders', 'Purchase orders'],
    ['invoices', 'Invoices & matching'],
    ['reports', 'Reports'],
  ];
  const inFlight = overview ? (overview.poByStatus.pending_approval ?? 0) : 0;

  return (
    <main>
      <header>
        <h1>procurepilot</h1>
        <span className="muted">requisition → RFQ → PO → goods receipt → invoice</span>
        <span className="spacer" />
        {overview && (
          <span className="muted">
            {overview.openRfqs} open RFQ · {inFlight} awaiting approval · {overview.agentDrafts}{' '}
            agent draft(s) · {overview.invoicesByStatus.exception ?? 0} invoice exception(s)
          </span>
        )}
        <label className="muted">
          acting as&nbsp;
          <select
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
            aria-label="acting user"
          >
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {short(u.name)} · {u.role}
                {u.approvalLevel ? ` L${u.approvalLevel}` : ''}
              </option>
            ))}
          </select>
        </label>
      </header>
      <div className="tabs">
        {tabs.map(([id, label]) => (
          <button key={id} className={`tab ${tab === id ? 'on' : ''}`} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {err && (
        <div className="banner" role="alert">
          {err}
        </div>
      )}
      {tab === 'sourcing' && (
        <SourcingTab user={user} users={users} suppliers={suppliers} setErr={setErr} goPo={goPo} />
      )}
      {tab === 'orders' && (
        <OrdersTab user={user} setErr={setErr} focus={focusPo} onChanged={bump} />
      )}
      {tab === 'invoices' && <InvoicesTab user={user} setErr={setErr} onChanged={bump} />}
      {tab === 'reports' && <ReportsTab />}
    </main>
  );
}
