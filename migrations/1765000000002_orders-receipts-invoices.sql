CREATE TABLE purchase_orders (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    number            bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    rfq_id            uuid REFERENCES rfqs (id),
    supplier_id       uuid NOT NULL REFERENCES suppliers (id),
    requested_by      uuid NOT NULL REFERENCES users (id),  -- the requester the goods are for
    created_by        uuid REFERENCES users (id),           -- NULL when drafted by the agent
    status            text NOT NULL DEFAULT 'draft' CHECK (status IN
        ('draft', 'pending_approval', 'approved', 'rejected', 'issued', 'partially_received', 'received', 'cancelled')),
    currency          char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    total_minor       bigint NOT NULL CHECK (total_minor > 0),
    lead_time_days    int NOT NULL CHECK (lead_time_days >= 0),
    payment_terms_days int NOT NULL CHECK (payment_terms_days >= 0),
    promised_date     date,                                  -- set when the PO is issued
    created_by_agent  boolean NOT NULL DEFAULT false,
    agent_run_id      uuid REFERENCES agent_runs (id),
    rationale         text NOT NULL DEFAULT '',
    scorecard_rank    int CHECK (scorecard_rank >= 1),         -- where this supplier ranked when the draft was made
    created_at        timestamptz NOT NULL DEFAULT now(),
    issued_at         timestamptz,
    CONSTRAINT agent_po_has_run CHECK (NOT created_by_agent OR agent_run_id IS NOT NULL),
    CONSTRAINT human_or_agent CHECK ((created_by IS NULL) = created_by_agent),
    CONSTRAINT issued_has_dates CHECK (status NOT IN ('issued', 'partially_received', 'received')
        OR (issued_at IS NOT NULL AND promised_date IS NOT NULL))
);
CREATE INDEX purchase_orders_supplier ON purchase_orders (supplier_id, status);
-- Only one order per RFQ may be on its way (drafts, rejected and cancelled ones do not count): no double award.
CREATE UNIQUE INDEX one_live_po_per_rfq ON purchase_orders (rfq_id)
    WHERE rfq_id IS NOT NULL AND status IN ('pending_approval', 'approved', 'issued', 'partially_received', 'received');

CREATE TABLE po_lines (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    po_id            uuid NOT NULL REFERENCES purchase_orders (id),
    line_no          int  NOT NULL CHECK (line_no > 0),
    description      text NOT NULL,
    quantity         int  NOT NULL CHECK (quantity > 0),
    unit_price_minor bigint NOT NULL CHECK (unit_price_minor > 0),
    over_receipt_pct numeric(5, 2) NOT NULL DEFAULT 5 CHECK (over_receipt_pct BETWEEN 0 AND 100),
    requires_receipt boolean NOT NULL DEFAULT true,          -- false = services: 2-way match
    UNIQUE (po_id, line_no)
);

-- One row per approval tier. A step can be decided only in order, by a different person each time (see triggers).
CREATE TABLE approval_steps (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    po_id          uuid NOT NULL REFERENCES purchase_orders (id),
    step_no        int  NOT NULL CHECK (step_no BETWEEN 1 AND 4),
    required_level int  NOT NULL CHECK (required_level BETWEEN 1 AND 4),
    status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    approver_id    uuid REFERENCES users (id),
    comment        text NOT NULL DEFAULT '',
    decided_at     timestamptz,
    UNIQUE (po_id, step_no),
    CONSTRAINT decided_has_approver CHECK ((status = 'pending') = (approver_id IS NULL AND decided_at IS NULL))
);
-- Segregation of duties: nobody decides two steps of the same PO.
CREATE UNIQUE INDEX approval_one_step_per_person ON approval_steps (po_id, approver_id) WHERE approver_id IS NOT NULL;

CREATE TABLE po_dispatches (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    po_id     uuid NOT NULL UNIQUE REFERENCES purchase_orders (id),
    to_email  text NOT NULL,
    subject   text NOT NULL,
    body      text NOT NULL,
    queued_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE goods_receipts (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    number      bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    po_id       uuid NOT NULL REFERENCES purchase_orders (id),
    received_by uuid NOT NULL REFERENCES users (id),
    received_at timestamptz NOT NULL DEFAULT now(),
    note        text NOT NULL DEFAULT ''
);
CREATE INDEX goods_receipts_po ON goods_receipts (po_id);

CREATE TABLE goods_receipt_lines (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_id uuid NOT NULL REFERENCES goods_receipts (id),
    po_line_id uuid NOT NULL REFERENCES po_lines (id),
    quantity   int  NOT NULL CHECK (quantity > 0),
    UNIQUE (receipt_id, po_line_id)
);
CREATE INDEX goods_receipt_lines_po_line ON goods_receipt_lines (po_line_id);

-- Tolerance for the 3-way match. A supplier-specific rule overrides the single global rule.
CREATE TABLE tolerance_rules (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    supplier_id     uuid UNIQUE REFERENCES suppliers (id),   -- NULL = global
    price_pct       numeric(6, 3) NOT NULL CHECK (price_pct BETWEEN 0 AND 100),
    price_abs_minor bigint NOT NULL CHECK (price_abs_minor >= 0),
    qty_pct         numeric(6, 3) NOT NULL CHECK (qty_pct BETWEEN 0 AND 100)
);
CREATE UNIQUE INDEX tolerance_one_global ON tolerance_rules ((supplier_id IS NULL)) WHERE supplier_id IS NULL;
INSERT INTO tolerance_rules (supplier_id, price_pct, price_abs_minor, qty_pct) VALUES (NULL, 2, 500, 2);

CREATE TABLE invoices (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    number            bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    supplier_id       uuid NOT NULL REFERENCES suppliers (id),
    po_id             uuid NOT NULL REFERENCES purchase_orders (id),
    invoice_number    text NOT NULL CHECK (length(invoice_number) BETWEEN 1 AND 60),
    invoice_date      date NOT NULL,
    currency          char(3) NOT NULL,
    total_minor       bigint NOT NULL CHECK (total_minor > 0),
    status            text NOT NULL CHECK (status IN ('approved', 'exception', 'rejected')),
    match_decision    text NOT NULL CHECK (match_decision IN ('auto_approved', 'approved_within_tolerance', 'exception')),
    registered_by     uuid NOT NULL REFERENCES users (id),
    registered_at     timestamptz NOT NULL DEFAULT now(),
    resolved_by       uuid REFERENCES users (id),
    resolution_reason text,
    resolved_at       timestamptz,
    -- a supplier invoice number is paid once: duplicate detection by the database
    UNIQUE (supplier_id, invoice_number),
    CONSTRAINT override_needs_reason CHECK (
        NOT (match_decision = 'exception' AND status = 'approved')
        OR (resolved_by IS NOT NULL AND length(coalesce(resolution_reason, '')) >= 10)),
    CONSTRAINT rejected_has_resolver CHECK (status <> 'rejected' OR resolved_by IS NOT NULL),
    CONSTRAINT resolver_not_registrar CHECK (resolved_by IS NULL OR resolved_by <> registered_by),
    CONSTRAINT auto_states CHECK (match_decision = 'exception' OR status = 'approved')
);
CREATE INDEX invoices_po ON invoices (po_id);
-- The AP exception queue is read all day and holds a sliver of all invoices: a partial index stays tiny.
CREATE INDEX invoices_open_exceptions ON invoices (registered_at) WHERE status = 'exception';

CREATE TABLE invoice_lines (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id       uuid NOT NULL REFERENCES invoices (id),
    po_line_id       uuid NOT NULL REFERENCES po_lines (id),
    quantity         int  NOT NULL CHECK (quantity > 0),
    unit_price_minor bigint NOT NULL CHECK (unit_price_minor > 0),
    result           text NOT NULL CHECK (result IN
        ('matched', 'within_tolerance', 'price_variance', 'quantity_variance', 'not_received')),
    price_variance_minor bigint NOT NULL,                   -- (invoice price - PO price) * quantity
    detail           jsonb NOT NULL DEFAULT '{}',
    UNIQUE (invoice_id, po_line_id)
);
CREATE INDEX invoice_lines_po_line ON invoice_lines (po_line_id);
