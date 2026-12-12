-- Business rules enforced by PostgreSQL itself. The services check the same rules first (to give good error messages),
-- but nothing here depends on them: a script, a console or a buggy release cannot break these invariants.

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only (% not allowed)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- An agent run is written once at the start ('running') and sealed once at the end; after that it is immutable.
CREATE FUNCTION agent_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.status <> 'running' THEN
        RAISE EXCEPTION 'a finished agent run is immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.status = 'running' OR NEW.rfq_id <> OLD.rfq_id OR NEW.requested_by <> OLD.requested_by OR NEW.provider <> OLD.provider THEN
        RAISE EXCEPTION 'an agent run can only be sealed as completed or failed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER agent_runs_guard BEFORE UPDATE OR DELETE ON agent_runs FOR EACH ROW EXECUTE FUNCTION agent_run_guard();
CREATE TRIGGER receipts_immutable BEFORE UPDATE OR DELETE ON goods_receipts FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER receipt_lines_immutable BEFORE UPDATE OR DELETE ON goods_receipt_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER invoice_lines_immutable BEFORE UPDATE OR DELETE ON invoice_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER dispatches_immutable BEFORE UPDATE OR DELETE ON po_dispatches FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER approval_steps_no_delete BEFORE DELETE ON approval_steps FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER invoices_no_delete BEFORE DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER purchase_orders_no_delete BEFORE DELETE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ---- sourcing --------------------------------------------------------------------------------------------------------
CREATE FUNCTION quote_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM rfqs WHERE id = NEW.rfq_id AND status = 'open') THEN
        RAISE EXCEPTION 'quotes can only be added to an open RFQ' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER quotes_guard BEFORE INSERT ON quotes FOR EACH ROW EXECUTE FUNCTION quote_guard();

CREATE FUNCTION quote_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM quotes q
          JOIN rfqs r ON r.id = q.rfq_id
          JOIN requisition_lines l ON l.requisition_id = r.requisition_id
         WHERE q.id = NEW.quote_id AND l.id = NEW.requisition_line_id AND r.status = 'open') THEN
        RAISE EXCEPTION 'quote line must price a line of this RFQ''s requisition (and the RFQ must be open)'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER quote_lines_guard BEFORE INSERT ON quote_lines FOR EACH ROW EXECUTE FUNCTION quote_line_guard();
CREATE TRIGGER quote_lines_immutable BEFORE UPDATE OR DELETE ON quote_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER quotes_immutable BEFORE UPDATE OR DELETE ON quotes FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ---- purchase orders -------------------------------------------------------------------------------------------------
-- An agent may only ever create DRAFTS.
CREATE FUNCTION po_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status <> 'draft' THEN
        RAISE EXCEPTION 'a purchase order starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER purchase_orders_insert_guard BEFORE INSERT ON purchase_orders FOR EACH ROW EXECUTE FUNCTION po_insert_guard();

-- Lines can change only while the PO is a draft: what was approved is what is ordered.
CREATE FUNCTION po_lines_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid := COALESCE(NEW.po_id, OLD.po_id);
BEGIN
    IF (SELECT status FROM purchase_orders WHERE id = target) <> 'draft' THEN
        RAISE EXCEPTION 'purchase order lines are frozen once the PO leaves draft' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER po_lines_frozen BEFORE INSERT OR UPDATE OR DELETE ON po_lines FOR EACH ROW EXECUTE FUNCTION po_lines_frozen();

-- Header total = sum of lines, checked at commit (the header is inserted before its lines).
CREATE FUNCTION po_total_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; sum_lines bigint; header bigint;
BEGIN
    IF TG_TABLE_NAME = 'purchase_orders' THEN target := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN target := OLD.po_id;
    ELSE target := NEW.po_id; END IF;
    SELECT total_minor INTO header FROM purchase_orders WHERE id = target;
    IF header IS NULL THEN RETURN NULL; END IF;
    SELECT COALESCE(SUM(quantity * unit_price_minor), 0) INTO sum_lines FROM po_lines WHERE po_id = target;
    IF sum_lines <> header THEN
        RAISE EXCEPTION 'purchase order total % does not equal the sum of its lines %', header, sum_lines
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER po_total_matches_lines AFTER INSERT OR UPDATE ON purchase_orders
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION po_total_check();
CREATE CONSTRAINT TRIGGER po_lines_match_total AFTER INSERT OR UPDATE OR DELETE ON po_lines
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION po_total_check();

-- The state machine, and the approval preconditions of every state past "draft".
CREATE FUNCTION po_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE steps int; not_approved int; need int;
BEGIN
    IF OLD.status <> 'draft' AND (NEW.total_minor <> OLD.total_minor OR NEW.supplier_id <> OLD.supplier_id
                                 OR NEW.currency <> OLD.currency OR NEW.requested_by <> OLD.requested_by) THEN
        RAISE EXCEPTION 'an order that left draft cannot change supplier, total or requester' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.status = OLD.status THEN RETURN NEW; END IF;

    IF NOT ((OLD.status, NEW.status) IN (
        ('draft', 'pending_approval'), ('draft', 'cancelled'),
        ('pending_approval', 'approved'), ('pending_approval', 'rejected'), ('pending_approval', 'cancelled'),
        ('approved', 'issued'), ('approved', 'cancelled'),
        ('issued', 'partially_received'), ('issued', 'received'), ('partially_received', 'received'))) THEN
        RAISE EXCEPTION 'illegal purchase order transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;

    SELECT count(*), count(*) FILTER (WHERE status <> 'approved') INTO steps, not_approved
      FROM approval_steps WHERE po_id = NEW.id;
    need := required_levels(NEW.total_minor);

    IF NEW.status = 'pending_approval' AND steps <> need THEN
        RAISE EXCEPTION 'a PO of this size needs an approval chain of % steps, found %', need, steps USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IN ('approved', 'issued', 'partially_received', 'received') AND (steps <> need OR not_approved > 0) THEN
        RAISE EXCEPTION 'every approval step must be approved first' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'rejected' AND NOT EXISTS (SELECT 1 FROM approval_steps WHERE po_id = NEW.id AND status = 'rejected') THEN
        RAISE EXCEPTION 'a PO is rejected only by a rejecting approval step' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER purchase_orders_status_guard BEFORE UPDATE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION po_status_guard();

-- Approval steps: insert while draft; decide in order, with the right tier, never the requester or the buyer, once.
CREATE FUNCTION approval_step_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (SELECT status FROM purchase_orders WHERE id = NEW.po_id) <> 'draft' THEN
        RAISE EXCEPTION 'approval steps are created when a draft is submitted' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> 'pending' OR NEW.required_level <> NEW.step_no THEN
        RAISE EXCEPTION 'step n requires tier n and starts pending' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER approval_steps_insert_guard BEFORE INSERT ON approval_steps FOR EACH ROW EXECUTE FUNCTION approval_step_insert_guard();

CREATE FUNCTION approval_step_decide_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE approver users%ROWTYPE; po purchase_orders%ROWTYPE;
BEGIN
    IF OLD.status <> 'pending' THEN
        RAISE EXCEPTION 'a decided approval step is immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.po_id <> OLD.po_id OR NEW.step_no <> OLD.step_no OR NEW.required_level <> OLD.required_level
       OR NEW.status NOT IN ('approved', 'rejected') OR NEW.approver_id IS NULL THEN
        RAISE EXCEPTION 'a step can only be approved or rejected by a named approver' USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO approver FROM users WHERE id = NEW.approver_id;
    IF approver.role <> 'approver' OR approver.approval_level < OLD.required_level THEN
        RAISE EXCEPTION 'approver lacks authority (tier % required)', OLD.required_level USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO po FROM purchase_orders WHERE id = NEW.po_id;
    IF po.status <> 'pending_approval' THEN
        RAISE EXCEPTION 'the purchase order is not awaiting approval' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.approver_id IN (po.requested_by, po.created_by) THEN
        RAISE EXCEPTION 'segregation of duties: the requester or buyer cannot approve their own order' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM approval_steps WHERE po_id = NEW.po_id AND step_no < OLD.step_no AND status <> 'approved') THEN
        RAISE EXCEPTION 'earlier approval steps must be approved first' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER approval_steps_decide_guard BEFORE UPDATE ON approval_steps FOR EACH ROW EXECUTE FUNCTION approval_step_decide_guard();

-- Nothing reaches a supplier unless the PO is issued, which requires the whole chain to be approved (trigger above).
CREATE FUNCTION dispatch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (SELECT status FROM purchase_orders WHERE id = NEW.po_id) <> 'issued' THEN
        RAISE EXCEPTION 'only an issued purchase order can be sent to the supplier' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER po_dispatches_guard BEFORE INSERT ON po_dispatches FOR EACH ROW EXECUTE FUNCTION dispatch_guard();

-- ---- receiving -------------------------------------------------------------------------------------------------------
-- Locks the PO line, then caps cumulative receipts at ordered * (1 + over_receipt_pct): concurrent receipts serialise here.
CREATE FUNCTION receipt_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE line po_lines%ROWTYPE; receipt_po uuid; po_status text; already int; cap int;
BEGIN
    SELECT * INTO line FROM po_lines WHERE id = NEW.po_line_id FOR UPDATE;
    SELECT po_id INTO receipt_po FROM goods_receipts WHERE id = NEW.receipt_id;
    IF line.po_id <> receipt_po THEN
        RAISE EXCEPTION 'receipt line does not belong to the receipt''s purchase order' USING ERRCODE = 'check_violation';
    END IF;
    SELECT status INTO po_status FROM purchase_orders WHERE id = line.po_id;
    IF po_status NOT IN ('issued', 'partially_received') THEN
        RAISE EXCEPTION 'goods can only be received against an issued order (status: %)', po_status USING ERRCODE = 'check_violation';
    END IF;
    IF NOT line.requires_receipt THEN
        RAISE EXCEPTION 'this line is a service: it is matched in two ways, there is nothing to receive' USING ERRCODE = 'check_violation';
    END IF;
    SELECT COALESCE(SUM(quantity), 0) INTO already FROM goods_receipt_lines WHERE po_line_id = NEW.po_line_id;
    cap := floor(line.quantity * (1 + line.over_receipt_pct / 100));
    IF already + NEW.quantity > cap THEN
        RAISE EXCEPTION 'receiving % would exceed the ordered quantity % (+% %% tolerance): % already received',
            NEW.quantity, line.quantity, line.over_receipt_pct, already USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER receipt_lines_guard BEFORE INSERT ON goods_receipt_lines FOR EACH ROW EXECUTE FUNCTION receipt_line_guard();

CREATE FUNCTION receipt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.received_at > now() + interval '1 minute' THEN
        RAISE EXCEPTION 'goods cannot be received in the future' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER receipts_guard BEFORE INSERT ON goods_receipts FOR EACH ROW EXECUTE FUNCTION receipt_guard();

-- ---- invoicing -------------------------------------------------------------------------------------------------------
CREATE FUNCTION invoice_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE po purchase_orders%ROWTYPE;
BEGIN
    SELECT * INTO po FROM purchase_orders WHERE id = NEW.po_id;
    IF po.status NOT IN ('issued', 'partially_received', 'received') THEN
        RAISE EXCEPTION 'invoices are accepted only for issued orders' USING ERRCODE = 'check_violation';
    END IF;
    IF po.supplier_id <> NEW.supplier_id OR po.currency <> NEW.currency THEN
        RAISE EXCEPTION 'invoice supplier and currency must match the purchase order' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER invoices_insert_guard BEFORE INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_insert_guard();

CREATE FUNCTION invoice_update_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.supplier_id <> OLD.supplier_id OR NEW.po_id <> OLD.po_id OR NEW.invoice_number <> OLD.invoice_number
       OR NEW.total_minor <> OLD.total_minor OR NEW.match_decision <> OLD.match_decision
       OR NEW.registered_by <> OLD.registered_by THEN
        RAISE EXCEPTION 'an invoice never changes; only its exception can be resolved' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NOT (OLD.status = 'exception' AND NEW.status IN ('approved', 'rejected')) AND NEW.status <> OLD.status THEN
        RAISE EXCEPTION 'illegal invoice transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status <> 'exception' AND NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'only an invoice in exception can be resolved' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER invoices_update_guard BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_update_guard();

CREATE FUNCTION invoice_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM invoices i JOIN po_lines pl ON pl.po_id = i.po_id
                    WHERE i.id = NEW.invoice_id AND pl.id = NEW.po_line_id) THEN
        RAISE EXCEPTION 'invoice line must reference a line of the invoice''s purchase order' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER invoice_lines_guard BEFORE INSERT ON invoice_lines FOR EACH ROW EXECUTE FUNCTION invoice_line_guard();

CREATE FUNCTION invoice_total_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; sum_lines bigint; header bigint;
BEGIN
    IF TG_TABLE_NAME = 'invoices' THEN target := NEW.id; ELSE target := NEW.invoice_id; END IF;
    SELECT total_minor INTO header FROM invoices WHERE id = target;
    SELECT COALESCE(SUM(quantity * unit_price_minor), 0) INTO sum_lines FROM invoice_lines WHERE invoice_id = target;
    IF sum_lines <> header THEN
        RAISE EXCEPTION 'invoice total % does not equal the sum of its lines %', header, sum_lines USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER invoice_total_matches_lines AFTER INSERT ON invoices
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION invoice_total_check();
CREATE CONSTRAINT TRIGGER invoice_lines_match_total AFTER INSERT ON invoice_lines
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION invoice_total_check();

-- ---- read models -----------------------------------------------------------------------------------------------------
-- Ordered / received / invoiced per PO line. Only approved invoices count as billed.
CREATE VIEW v_po_line_status AS
SELECT pl.id AS po_line_id, pl.po_id, pl.line_no, pl.description, pl.quantity AS ordered_qty,
       pl.unit_price_minor, pl.requires_receipt, pl.over_receipt_pct,
       COALESCE(r.qty, 0)::int AS received_qty, COALESCE(i.qty, 0)::int AS invoiced_qty
  FROM po_lines pl
  LEFT JOIN LATERAL (SELECT SUM(g.quantity) AS qty FROM goods_receipt_lines g WHERE g.po_line_id = pl.id) r ON true
  LEFT JOIN LATERAL (SELECT SUM(il.quantity) AS qty
                       FROM invoice_lines il JOIN invoices v ON v.id = il.invoice_id
                      WHERE il.po_line_id = pl.id AND v.status = 'approved') i ON true;

-- Supplier track record, computed from what actually happened (used by the sourcing agent and the reports).
CREATE VIEW v_supplier_performance AS
WITH delivered AS (
    SELECT po.supplier_id, po.id AS po_id, po.promised_date, MAX(gr.received_at)::date AS last_receipt
      FROM purchase_orders po JOIN goods_receipts gr ON gr.po_id = po.id
     WHERE po.status = 'received'
     GROUP BY po.supplier_id, po.id, po.promised_date
), delivery AS (
    SELECT supplier_id, count(*) AS delivered_orders,
           count(*) FILTER (WHERE last_receipt <= promised_date) AS on_time_orders,
           avg(GREATEST(last_receipt - promised_date, 0)) AS avg_days_late
      FROM delivered GROUP BY supplier_id
), billing AS (
    SELECT i.supplier_id, count(DISTINCT i.id) AS invoices,
           count(DISTINCT i.id) FILTER (WHERE i.match_decision = 'exception') AS exception_invoices,
           avg((il.unit_price_minor - pl.unit_price_minor)::numeric / pl.unit_price_minor) AS avg_price_variance
      FROM invoices i
      JOIN invoice_lines il ON il.invoice_id = i.id
      JOIN po_lines pl ON pl.id = il.po_line_id
     GROUP BY i.supplier_id
)
SELECT s.id AS supplier_id, s.name,
       COALESCE(d.delivered_orders, 0)::int AS delivered_orders,
       COALESCE(d.on_time_orders, 0)::int AS on_time_orders,
       ROUND(d.on_time_orders::numeric / NULLIF(d.delivered_orders, 0), 4) AS on_time_rate,
       ROUND(d.avg_days_late, 2) AS avg_days_late,
       COALESCE(b.invoices, 0)::int AS invoices,
       COALESCE(b.exception_invoices, 0)::int AS exception_invoices,
       ROUND(b.exception_invoices::numeric / NULLIF(b.invoices, 0), 4) AS exception_rate,
       ROUND(b.avg_price_variance, 4) AS avg_price_variance
  FROM suppliers s
  LEFT JOIN delivery d ON d.supplier_id = s.id
  LEFT JOIN billing b ON b.supplier_id = s.id;
