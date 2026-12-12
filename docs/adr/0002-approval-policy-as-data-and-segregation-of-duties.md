# ADR 0002: The approval chain is data, and segregation of duties is enforced in the database

Status: accepted

## Context
Approval limits change (a new CFO, a new threshold) and auditors ask two questions: "who could approve this?" and "could the same
person have both requested and approved it?". Both answers should not depend on reading application code.

## Decision
* **Policy as a table**: `approval_policy(up_to_minor, levels)` seeded with 1,000 / 10,000 / 50,000 / unbounded EUR giving 1 to 4 tiers.
  The SQL function `required_levels(total)` is used by the trigger; `domain/approval-policy.ts` mirrors it for the service, and the
  tests check both at every boundary (99,999 -> 1; 100,000 -> 2; 999,999 -> 2; 1,000,000 -> 3; ...). The boundary belongs to the higher tier.
* **A PO cannot enter `pending_approval` without exactly the chain its total requires**, cannot become `approved` or `issued` unless every
  step is approved, and cannot change supplier, total or requester after it leaves draft (BEFORE UPDATE trigger).
* **Steps are decided in order, with the right tier, once, by someone who is not on the order**: a step trigger refuses an approver below
  the step's tier, a decision while an earlier step is pending, the requester or the buyer of the order, and a decided step is immutable.
  A partial unique index `(po_id, approver_id) WHERE approver_id IS NOT NULL` means nobody decides two steps of one order.
  A higher tier may cover a lower step, but never twice.
* The same idea applies after the PO: the clerk who registers an invoice cannot resolve its exception (`CHECK resolved_by <> registered_by`),
  and an override needs a written reason of at least 10 characters (`CHECK`).
* **The service checks first** (`whyCannotDecide`) so users get a precise message ("step 3 needs an approver of tier 3 or higher"); the
  database is the authority. Concurrency is handled by locking the PO row (`SELECT ... FOR UPDATE`) and by `UPDATE ... WHERE status = 'pending'`.

## Alternatives considered
* Thresholds in code or env: invisible to auditors, changes need a deploy, and a second service could disagree.
* Parallel approvals: faster, but the sequence gives each approver the context of the earlier decisions; parallel tiers can be added by relaxing one trigger clause.
* Real authentication: out of scope for a one-day project. The acting user comes from `X-User-Id`; authorization (roles, tiers, SoD) is real. See tenant-forge for JWT + refresh rotation.

## Consequences
+ A script, a console session or a buggy release cannot skip an approval: `test/integration/integrity.test.ts` tries, with raw SQL.
+ Changing the policy is an `INSERT`/`UPDATE` in one table, with an audit trail of who changed it when row-level history is added.
- Two implementations of the same rule (SQL and TypeScript) must be kept in sync; the boundary tests exist to catch drift.
