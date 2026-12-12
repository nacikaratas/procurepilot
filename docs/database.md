# Database design

PostgreSQL 16, plain SQL migrations (`migrations/`, applied with node-pg-migrate), queries written as SQL through Kysely. Money is `BIGINT`
minor units (cents), quantities are integers; there is no floating point anywhere near an amount. The schema carries the business rules, so
no code path (a script, a console session, a buggy release) can break them.

## ER diagram

```mermaid
erDiagram
    users ||--o{ requisitions : requests
    requisitions ||--|{ requisition_lines : has
    requisitions ||--o| rfqs : "sourced by"
    rfqs ||--|{ rfq_suppliers : invites
    suppliers ||--o{ rfq_suppliers : "invited to"
    rfq_suppliers ||--o| quotes : "may answer with"
    quotes ||--|{ quote_lines : prices
    rfqs ||--o{ agent_runs : "analysed by"
    rfqs ||--o{ purchase_orders : "awarded as"
    agent_runs ||--o{ purchase_orders : drafted
    suppliers ||--o{ purchase_orders : receives
    purchase_orders ||--|{ po_lines : has
    purchase_orders ||--o{ approval_steps : "needs (1 to 4)"
    purchase_orders ||--o| po_dispatches : "queued to supplier"
    purchase_orders ||--o{ goods_receipts : receives
    goods_receipts ||--|{ goods_receipt_lines : has
    po_lines ||--o{ goods_receipt_lines : "received as"
    purchase_orders ||--o{ invoices : "billed by"
    invoices ||--|{ invoice_lines : has
    po_lines ||--o{ invoice_lines : "billed as"
    suppliers ||--o{ tolerance_rules : "may override"

    purchase_orders {
        uuid id PK
        text status "draft..received"
        bigint total_minor "= sum of lines (deferred check)"
        bool created_by_agent
        int scorecard_rank
    }
    approval_steps {
        uuid po_id
        int step_no "1..4, tier = step"
        text status
        uuid approver_id "unique per PO"
    }
    invoices {
        text invoice_number "unique per supplier"
        text status "approved | exception | rejected"
        text match_decision
    }
    invoice_lines {
        text result "matched .. not_received"
        bigint price_variance_minor
    }
    approval_policy {
        bigint up_to_minor
        int levels
    }
```

`approval_policy` and `tolerance_rules` are configuration tables; `audit_log` (append-only, `actor_kind` user / agent / system) records who did what, including every agent action.

## Invariants enforced by the database

| Rule | Mechanism |
|---|---|
| A PO starts as a draft, and moves only along draft → pending → approved → issued → (partially) received (or rejected / cancelled) | `BEFORE UPDATE` trigger with the transition table |
| `pending_approval` needs *exactly* the chain the total requires; `approved` / `issued` / received need every step approved | same trigger, using `required_levels(total)` over the `approval_policy` table |
| An order that left draft cannot change supplier, total or requester; its lines are frozen | trigger on `purchase_orders`, trigger on `po_lines` |
| Header total = sum of line totals | `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED`, checked at commit (the header is inserted before its lines) |
| Approval steps are decided in order, by an approver of the step's tier, never by the requester or buyer of the order | `BEFORE UPDATE` trigger on `approval_steps` |
| Nobody decides two steps of one order | partial unique index `(po_id, approver_id) WHERE approver_id IS NOT NULL` |
| Decided steps, receipts, invoices (apart from resolving an exception), quotes, agent runs once sealed, dispatches and the audit log are immutable | `forbid_change()` and dedicated guard triggers (SQLSTATE `restrict_violation`, mapped to 409) |
| A message to a supplier exists only for an issued order | `BEFORE INSERT` trigger on `po_dispatches` |
| Cumulative goods received ≤ ordered × (1 + tolerance); no receipt for services, other orders' lines, or the future | `BEFORE INSERT` trigger on `goods_receipt_lines` that first takes `SELECT ... FOR UPDATE` on the PO line (serialises concurrent receipts) |
| An invoice's supplier and currency match its PO; lines belong to that PO; header total = sum of lines | triggers (`invoice_insert_guard`, `invoice_line_guard`, deferred `invoice_total_check`) |
| An invoice number is paid once per supplier | `UNIQUE (supplier_id, invoice_number)` |
| Overriding an exception needs a reason (≥ 10 chars) and someone other than the registrar | `CHECK override_needs_reason`, `CHECK resolver_not_registrar` |
| Only invited suppliers can quote, once, on an open RFQ, for lines of that RFQ's requisition | composite FK to `rfq_suppliers`, `UNIQUE (rfq_id, supplier_id)`, quote triggers |
| One order per RFQ in flight (no double award) | partial unique index `one_live_po_per_rfq ... WHERE status IN ('pending_approval', ...)` |
| Exactly one global tolerance rule | unique partial index on `((supplier_id IS NULL)) WHERE supplier_id IS NULL` |
| An approver has a tier, nobody else does | `CHECK ((role = 'approver') = (approval_level > 0))` |

Every row above has a test in `test/integration/integrity.test.ts` that tries to violate it with raw SQL; races are covered in `test/integration/concurrency.test.ts`.

## Read models

* `v_po_line_status`: per PO line, ordered / received / invoiced quantities (only **approved** invoices count as billed). Two `LEFT JOIN LATERAL` aggregates.
* `v_supplier_performance`: on-time delivery rate, average days late, invoice exception rate and average price variance per supplier, computed with CTEs and `FILTER` aggregates from what actually happened. The sourcing agent reads it as "reliability".
* `KyselyRepo.spendBySupplier`: committed vs invoiced spend with the **share of total** as a window function (`SUM(...) OVER ()`).

## Indexes and EXPLAIN ANALYZE evidence

Produced by `npx tsx scripts/explain-report.ts` on 100,000 orders (300,000 PO lines, receipt lines and invoice lines; 1 % of the invoices in exception), after `VACUUM ANALYZE`.
Full output: [`explain-queries.txt`](explain-queries.txt). Buffer counts are the reliable column; timings on a laptop are noisy.

**Ordered / received / invoiced for one order** (`v_po_line_status`; two `LATERAL` lookups per line), indexes `goods_receipt_lines_po_line` and `invoice_lines_po_line`:

```
without the indexes   Seq Scan on goods_receipt_lines (x3 loops)  +  Seq Scan on invoice_lines (x3)      Buffers: ~22,150     113.9 ms
with the indexes      Index Scan using goods_receipt_lines_po_line  +  Index Scan using invoice_lines_po_line   Buffers: 42      0.30 ms
```

Without them each of the order's three lines scans 300,000 rows twice (`Rows Removed by Filter: 299999`). The PO screen, the 3-way match and
the receipt check all read this view, so it is the hottest read in the system. (The first execution also pays for cold cache and hint-bit writes; the buffer ratio, about 500 to 1, is the honest comparison.)

**The AP exception queue** (`WHERE status = 'exception' ORDER BY registered_at LIMIT 50`), partial index `invoices_open_exceptions (registered_at) WHERE status = 'exception'`:

```
without   Seq Scan on invoices (99,000 rows removed) + top-N sort    Buffers: 2,147    10.5 ms
with      Index Scan using invoices_open_exceptions (no sort node)   Buffers: 3       0.098 ms
```

The partial index is **16 kB**, a full index on the same table is 4,264 kB (the table is 17 MB): it indexes only the 1 % of rows the queue ever asks for, and it never grows with the paid invoices.

## Things deliberately left out

* Partitioning of `audit_log` (see tenant-forge for the monthly-partition pattern) until volume justifies it.
* Row-level security: this service is single-tenant; tenant-forge shows the multi-tenant version.
* Tax, multi-currency and credit notes. A credit note would be a new, negative-quantity document type that reduces "billed", never an edit.
