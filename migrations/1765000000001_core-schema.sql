-- procurepilot: procure-to-pay schema. Money is BIGINT minor units (cents), quantities are integers.

CREATE TABLE users (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name           text NOT NULL,
    email          text NOT NULL UNIQUE,
    role           text NOT NULL CHECK (role IN ('requester', 'buyer', 'approver', 'receiver', 'ap_clerk')),
    approval_level int  NOT NULL DEFAULT 0 CHECK (approval_level BETWEEN 0 AND 4),
    CONSTRAINT approver_has_level CHECK ((role = 'approver') = (approval_level > 0))
);

CREATE TABLE suppliers (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name               text NOT NULL UNIQUE,
    tax_id             text NOT NULL UNIQUE,
    email              text NOT NULL,
    payment_terms_days int  NOT NULL DEFAULT 30 CHECK (payment_terms_days BETWEEN 0 AND 180),
    active             boolean NOT NULL DEFAULT true,
    created_at         timestamptz NOT NULL DEFAULT now()
);

-- Amount-based approval chain, kept as data so the policy is visible, auditable and enforced by the database.
-- up_to_minor NULL = unbounded. A PO of total T needs `levels` sequential approvals of tiers 1..levels.
CREATE TABLE approval_policy (
    id          serial PRIMARY KEY,
    up_to_minor bigint UNIQUE CHECK (up_to_minor > 0),
    levels      int NOT NULL CHECK (levels BETWEEN 1 AND 4)
);
INSERT INTO approval_policy (up_to_minor, levels) VALUES (100000, 1), (1000000, 2), (5000000, 3), (NULL, 4);

CREATE FUNCTION required_levels(total_minor bigint) RETURNS int LANGUAGE sql STABLE AS $$
    SELECT levels FROM approval_policy
     WHERE up_to_minor IS NULL OR total_minor < up_to_minor
     ORDER BY up_to_minor NULLS LAST LIMIT 1
$$;

CREATE TABLE requisitions (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    number        bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    requested_by  uuid NOT NULL REFERENCES users (id),
    department    text NOT NULL CHECK (length(department) BETWEEN 1 AND 80),
    justification text NOT NULL CHECK (length(justification) BETWEEN 5 AND 1000),
    status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sourcing', 'ordered', 'cancelled')),
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE requisition_lines (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    requisition_id      uuid NOT NULL REFERENCES requisitions (id),
    line_no             int  NOT NULL CHECK (line_no > 0),
    description         text NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
    quantity            int  NOT NULL CHECK (quantity > 0),
    est_unit_price_minor bigint NOT NULL CHECK (est_unit_price_minor >= 0),
    UNIQUE (requisition_id, line_no)
);

CREATE TABLE rfqs (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    number         bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    requisition_id uuid NOT NULL UNIQUE REFERENCES requisitions (id), -- one open sourcing event per requisition
    status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'awarded', 'cancelled')),
    currency       char(3) NOT NULL DEFAULT 'EUR' CHECK (currency ~ '^[A-Z]{3}$'),
    due_date       date NOT NULL,
    created_by     uuid NOT NULL REFERENCES users (id),
    created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rfq_suppliers (
    rfq_id      uuid NOT NULL REFERENCES rfqs (id),
    supplier_id uuid NOT NULL REFERENCES suppliers (id),
    PRIMARY KEY (rfq_id, supplier_id)
);

CREATE TABLE quotes (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    rfq_id             uuid NOT NULL,
    supplier_id        uuid NOT NULL,
    lead_time_days     int  NOT NULL CHECK (lead_time_days BETWEEN 0 AND 365),
    payment_terms_days int  NOT NULL CHECK (payment_terms_days BETWEEN 0 AND 180),
    valid_until        date NOT NULL,
    notes              text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000), -- supplier-controlled free text: untrusted
    submitted_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (rfq_id, supplier_id),
    FOREIGN KEY (rfq_id, supplier_id) REFERENCES rfq_suppliers (rfq_id, supplier_id) -- only invited suppliers can quote
);

CREATE TABLE quote_lines (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    quote_id            uuid NOT NULL REFERENCES quotes (id),
    requisition_line_id uuid NOT NULL REFERENCES requisition_lines (id),
    unit_price_minor    bigint NOT NULL CHECK (unit_price_minor > 0),
    UNIQUE (quote_id, requisition_line_id)
);

CREATE TABLE agent_runs (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    rfq_id         uuid NOT NULL REFERENCES rfqs (id),
    requested_by   uuid NOT NULL REFERENCES users (id),
    provider       text NOT NULL,
    status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
    steps          jsonb NOT NULL DEFAULT '[]',   -- every tool call, argument, result and refusal
    recommendation jsonb,
    error          text,
    created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'agent', 'system')),
    actor_id   uuid,
    action     text NOT NULL,
    entity     text NOT NULL,
    entity_id  uuid NOT NULL,
    data       jsonb NOT NULL DEFAULT '{}',
    at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_entity ON audit_log (entity, entity_id, id);
