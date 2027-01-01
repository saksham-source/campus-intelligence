CREATE TABLE campus.payment_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  payment_id uuid,
  instalment_number smallint,
  kind text NOT NULL CHECK (kind IN ('refund','waiver')),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 30000000000),
  requester_id uuid NOT NULL,
  approver_id uuid NOT NULL,
  request_reason text NOT NULL CHECK (char_length(request_reason) BETWEEN 5 AND 500),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','executed')),
  decision_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at timestamptz,
  executed_at timestamptz,
  settlement_reference text,
  version integer NOT NULL DEFAULT 1,
  UNIQUE (organization_id,id,plan_id),
  CHECK (requester_id<>approver_id),
  CHECK ((kind='waiver')=(instalment_number IS NOT NULL)),
  CHECK ((kind='waiver')=(payment_id IS NULL)),
  CHECK ((status='pending')=(decided_at IS NULL)),
  CHECK ((status='executed')=(executed_at IS NOT NULL)),
  CHECK ((kind='refund' AND status='executed')=(settlement_reference IS NOT NULL)),
  FOREIGN KEY (organization_id,plan_id) REFERENCES campus.fee_plans (organization_id,id),
  FOREIGN KEY (organization_id,payment_id,plan_id) REFERENCES campus.fee_payments (organization_id,id,plan_id),
  FOREIGN KEY (organization_id,plan_id,instalment_number) REFERENCES campus.fee_demands (organization_id,plan_id,number),
  FOREIGN KEY (organization_id,requester_id) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,approver_id) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX payment_adjustments_inbox ON campus.payment_adjustments (organization_id,approver_id,id) WHERE status='pending';
CREATE INDEX payment_adjustments_plan ON campus.payment_adjustments (organization_id,plan_id,created_at DESC);
CREATE INDEX payment_adjustments_payment ON campus.payment_adjustments (organization_id,payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX payment_adjustments_settlement ON campus.payment_adjustments (organization_id,lower(settlement_reference))
  WHERE settlement_reference IS NOT NULL;

CREATE TABLE campus.fee_refund_entries (
  organization_id uuid NOT NULL,
  adjustment_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  instalment_number smallint,
  amount_paise bigint NOT NULL CHECK (amount_paise>0),
  UNIQUE NULLS NOT DISTINCT (organization_id,adjustment_id,instalment_number),
  FOREIGN KEY (organization_id,adjustment_id,plan_id) REFERENCES campus.payment_adjustments (organization_id,id,plan_id),
  FOREIGN KEY (organization_id,plan_id,instalment_number) REFERENCES campus.fee_demands (organization_id,plan_id,number)
);
CREATE INDEX fee_refund_entries_demand ON campus.fee_refund_entries (organization_id,plan_id,instalment_number);

CREATE TABLE campus.accounting_journal_counters (
  organization_id uuid PRIMARY KEY REFERENCES campus.organizations (id),
  last_number bigint NOT NULL CHECK (last_number>0)
);

CREATE TABLE campus.accounting_journal_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  journal_number bigint NOT NULL CHECK (journal_number>0),
  campus_id uuid NOT NULL,
  department_id uuid,
  from_date date NOT NULL,
  to_date date NOT NULL CHECK (to_date>=from_date),
  exported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  exported_by uuid NOT NULL,
  csv text NOT NULL,
  UNIQUE (organization_id,journal_number),
  FOREIGN KEY (organization_id,campus_id) REFERENCES campus.campuses (organization_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id) REFERENCES campus.departments (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,exported_by) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX accounting_journal_exports_recent ON campus.accounting_journal_exports (organization_id,exported_at DESC,id DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_adjustments','fee_refund_entries','accounting_journal_exports','accounting_journal_counters']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id())
      WITH CHECK (organization_id=campus.organization_id())',t);
    EXECUTE format('GRANT SELECT,INSERT ON campus.%I TO campus_runtime',t);
  END LOOP;
END $$;

GRANT UPDATE (last_number) ON campus.accounting_journal_counters TO campus_runtime;
GRANT UPDATE (status,decision_reason,decided_at,executed_at,settlement_reference,version) ON campus.payment_adjustments TO campus_runtime;

CREATE OR REPLACE VIEW campus.fee_demand_balances WITH (security_invoker=true) AS
SELECT d.*, (coalesce(net.paid,0)+coalesce(legacy.paid,0)-coalesce(refunds.paid,0))::bigint AS paid_paise,
  (d.amount_paise-coalesce(net.paid,0)-coalesce(legacy.paid,0)+coalesce(refunds.paid,0)-coalesce(waivers.total,0))::bigint AS balance_paise,
  coalesce(waivers.total,0)::bigint AS waived_paise
FROM campus.fee_demands d
LEFT JOIN LATERAL (
  SELECT sum(a.amount_paise) AS paid FROM campus.fee_allocations a
  LEFT JOIN campus.fee_reversals r ON (r.organization_id,r.payment_id)=(a.organization_id,a.payment_id)
  WHERE (a.organization_id,a.plan_id,a.instalment_number)=(d.organization_id,d.plan_id,d.number)
    AND r.payment_id IS NULL
) net ON true
LEFT JOIN LATERAL (
  SELECT sum(a.amount_paise) AS paid FROM campus.legacy_fee_allocations a
  WHERE (a.organization_id,a.plan_id,a.instalment_number)=(d.organization_id,d.plan_id,d.number)
) legacy ON true
LEFT JOIN LATERAL (
  SELECT sum(r.amount_paise) AS paid FROM campus.fee_refund_entries r
  WHERE (r.organization_id,r.plan_id,r.instalment_number)=(d.organization_id,d.plan_id,d.number)
) refunds ON true
LEFT JOIN LATERAL (
  SELECT sum(w.amount_paise) AS total FROM campus.payment_adjustments w
  WHERE (w.organization_id,w.plan_id,w.instalment_number)=(d.organization_id,d.plan_id,d.number)
    AND w.kind='waiver' AND w.status='executed'
) waivers ON true;

-- An approved refund reserves available credit until settlement. An executed refund
-- permanently debits only the portion actually returned from credit.
CREATE OR REPLACE VIEW campus.fee_credit_balances WITH (security_invoker=true) AS
SELECT c.*,source.received_on,source_reversal.reversed_at,
  CASE WHEN source_reversal.payment_id IS NULL THEN greatest(c.amount_paise-coalesce(used.amount,0)
    -coalesce(refunded.amount,0)-coalesce(reserved.amount,0),0)::bigint ELSE 0 END AS balance_paise
FROM campus.fee_credits c
JOIN campus.fee_payments source ON (source.organization_id,source.id)=(c.organization_id,c.payment_id)
LEFT JOIN campus.fee_reversals source_reversal ON (source_reversal.organization_id,source_reversal.payment_id)=(c.organization_id,c.payment_id)
LEFT JOIN LATERAL (
  SELECT sum(p.amount_paise) AS amount FROM campus.fee_credit_applications a
  JOIN campus.fee_payments p ON (p.organization_id,p.id)=(a.organization_id,a.payment_id)
  LEFT JOIN campus.fee_reversals r ON (r.organization_id,r.payment_id)=(a.organization_id,a.payment_id)
  WHERE (a.organization_id,a.source_payment_id)=(c.organization_id,c.payment_id) AND r.payment_id IS NULL
) used ON true
LEFT JOIN LATERAL (
  SELECT sum(r.amount_paise) AS amount FROM campus.fee_refund_entries r
  JOIN campus.payment_adjustments j ON j.id=r.adjustment_id
  WHERE j.payment_id=c.payment_id AND r.plan_id=c.plan_id AND r.instalment_number IS NULL
) refunded ON true
LEFT JOIN LATERAL (
  SELECT sum(j.amount_paise) AS amount FROM campus.payment_adjustments j
  WHERE j.payment_id=c.payment_id AND j.plan_id=c.plan_id AND j.kind='refund' AND j.status='approved'
) reserved ON true;
