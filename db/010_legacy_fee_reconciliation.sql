ALTER TABLE campus.fee_records ADD UNIQUE (organization_id,id,application_id);

CREATE TABLE campus.legacy_fee_reconciliations (
  organization_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  application_id uuid NOT NULL,
  reconciled_by uuid NOT NULL,
  reconciled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 5 AND 500),
  credit_paise bigint NOT NULL CHECK (credit_paise>=0),
  PRIMARY KEY (organization_id,receipt_id),
  UNIQUE (organization_id,receipt_id,plan_id),
  FOREIGN KEY (organization_id,receipt_id,application_id) REFERENCES campus.fee_records (organization_id,id,application_id),
  FOREIGN KEY (organization_id,plan_id,application_id) REFERENCES campus.fee_plans (organization_id,id,application_id),
  FOREIGN KEY (organization_id,reconciled_by) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX legacy_reconciliations_plan ON campus.legacy_fee_reconciliations (organization_id,plan_id);

CREATE TABLE campus.legacy_fee_allocations (
  organization_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  instalment_number smallint NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise>0),
  PRIMARY KEY (organization_id,receipt_id,instalment_number),
  FOREIGN KEY (organization_id,receipt_id,plan_id)
    REFERENCES campus.legacy_fee_reconciliations (organization_id,receipt_id,plan_id),
  FOREIGN KEY (organization_id,plan_id,instalment_number) REFERENCES campus.fee_demands (organization_id,plan_id,number)
);
CREATE INDEX legacy_fee_allocations_demand ON campus.legacy_fee_allocations (organization_id,plan_id,instalment_number);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['legacy_fee_reconciliations','legacy_fee_allocations']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id())
      WITH CHECK (organization_id=campus.organization_id())',t);
    EXECUTE format('GRANT SELECT,INSERT ON campus.%I TO campus_runtime',t);
  END LOOP;
END $$;

CREATE OR REPLACE VIEW campus.fee_demand_balances WITH (security_invoker=true) AS
SELECT d.*, (coalesce(net.paid,0)+coalesce(legacy.paid,0))::bigint AS paid_paise,
  d.amount_paise-(coalesce(net.paid,0)+coalesce(legacy.paid,0))::bigint AS balance_paise
FROM campus.fee_demands d
LEFT JOIN LATERAL (
  SELECT sum(a.amount_paise) AS paid
  FROM campus.fee_allocations a LEFT JOIN campus.fee_reversals r
    ON (r.organization_id,r.payment_id)=(a.organization_id,a.payment_id)
  WHERE (a.organization_id,a.plan_id,a.instalment_number)=(d.organization_id,d.plan_id,d.number)
    AND r.payment_id IS NULL
) net ON true
LEFT JOIN LATERAL (
  SELECT sum(a.amount_paise) AS paid FROM campus.legacy_fee_allocations a
  WHERE (a.organization_id,a.plan_id,a.instalment_number)=(d.organization_id,d.plan_id,d.number)
) legacy ON true;

CREATE FUNCTION campus.protect_reconciled_legacy_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF (to_jsonb(OLD) - ARRAY['private_notes','anonymized_at','updated_at','updated_by','version','closed_on'])
    IS DISTINCT FROM
    (to_jsonb(NEW) - ARRAY['private_notes','anonymized_at','updated_at','updated_by','version','closed_on'])
    AND EXISTS (SELECT FROM campus.legacy_fee_reconciliations r WHERE r.organization_id=OLD.organization_id AND r.receipt_id=OLD.id) THEN
    RAISE EXCEPTION 'Reconciled legacy receipts are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER protect_reconciled_legacy_receipt BEFORE UPDATE ON campus.fee_records
  FOR EACH ROW EXECUTE FUNCTION campus.protect_reconciled_legacy_receipt();
