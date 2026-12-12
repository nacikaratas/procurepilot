# ADR 0003: Three-way matching inside one transaction, with row locks and explicit tolerances

Status: accepted

## Context
An invoice is paid only if it agrees with what was ordered (PO) and what actually arrived (goods receipt). Real invoices differ slightly
(rounding, freight, a price list that moved), so a strict equality check would drown the AP team in exceptions, while no check at all
pays for goods that never came. Two further problems: the same goods can be billed twice, and two invoices can arrive at the same moment.

## Decision
* **Pure matching function** (`domain/matching.ts`): per invoice line it compares price against the PO and quantity against what is
  *receivable*: received quantity for goods, ordered quantity for services (`requires_receipt = false` means a two-way match), minus
  what earlier **approved** invoices already billed. The result per line is one of `matched`, `within_tolerance`, `price_variance`,
  `quantity_variance`, `not_received`; the invoice decision is `auto_approved`, `approved_within_tolerance` or `exception` (any severe line).
* **Tolerances are data** (`tolerance_rules`): a price variance is accepted if it is within X % **or** within Y in absolute money for the line
  (a 5 % difference on a 10 EUR line is noise; 2 % on 10,000 EUR is not), and quantity over-billing within Z % of the receivable quantity.
  A supplier-specific rule overrides the single global rule (partial unique index guarantees exactly one global rule). Cheaper than the PO is accepted.
* **One transaction, one lock order**: registering an invoice locks the PO row, then its lines (`FOR UPDATE`), reads the billed quantities
  and inserts the invoice. Twelve simultaneous invoices for the same goods are therefore matched one after another: exactly one is paid, eleven become
  `quantity_variance` exceptions (`test/integration/concurrency.test.ts`). The same trigger-level lock caps goods receipts at ordered + tolerance.
* **Exceptions are a work queue, not an error**: an AP clerk other than the registrar approves with a written reason (and the override counts as billed)
  or rejects (and the rejection does *not* count as billed). Invoices, lines and receipts are append-only; only the exception can be resolved.
* **Duplicate invoices** are stopped by `UNIQUE (supplier_id, invoice_number)`.

## Alternatives considered
* `SERIALIZABLE` + retry (as in ledger-core): correct, but here the contended resource is clearly identifiable (the PO's lines), so a plain lock is simpler and never retries.
* Matching in a batch job overnight: cheaper, but gives suppliers and clerks feedback a day late and lets the double-billing window stay open.
* One tolerance number: too blunt. The OR rule is what ERP packages call "tolerance by percentage or amount".

## Consequences
+ The matching logic is a pure function with table-driven and randomised-invariant tests (3,000 random invoices: never auto-approves more than was received or a price above tolerance).
- Locking the PO serialises invoices of the *same* order only; different orders proceed in parallel.
- Only approved invoices count as billed; an invoice stuck in exception does not reserve quantity (a deliberate choice: it avoids blocking the right invoice behind a wrong one).
