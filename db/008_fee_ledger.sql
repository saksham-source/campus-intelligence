ALTER TABLE campus.fee_plans
  ADD UNIQUE (organization_id,id),
  ADD UNIQUE (organization_id,id,application_id),
  ADD COLUMN ledger_version integer NOT NULL DEFAULT 1 CHECK (ledger_version > 0);
GRANT UPDATE (ledger_version) ON campus.fee_plans TO campus_runtime;

CREATE TABLE campus.fee_demands (
  organization_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  number smallint NOT NULL CHECK (number BETWEEN 1 AND 12),
  due_on date NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 0 AND 30000000000),
  deposit_paise bigint NOT NULL CHECK (deposit_paise BETWEEN 0 AND amount_paise),
  PRIMARY KEY (organization_id,plan_id,number),
  FOREIGN KEY (organization_id,plan_id) REFERENCES campus.fee_plans (organization_id,id)
);

-- Attribute the refundable deposit across the scheduled instalments. Cumulative
-- rounding preserves every paise of the deposit, even when demands were rounded.
CREATE FUNCTION campus.fee_demand_schedule(terms jsonb)
RETURNS TABLE (number smallint,due_on date,amount_paise bigint,deposit_paise bigint)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  WITH schedule AS (
    SELECT i.*, sum(i.amount_paise) OVER (ORDER BY i.number) AS cumulative
    FROM jsonb_to_recordset(terms->'instalments') AS i(number smallint,due_on date,amount_paise bigint)
  ), deposit AS (
    SELECT *, div(cumulative * (terms->>'deposit_paise')::bigint,
      nullif((terms->>'payable_paise')::bigint,0))::bigint AS cumulative_deposit
    FROM schedule
  )
  SELECT number,due_on,amount_paise,cumulative_deposit-lag(cumulative_deposit,1,0::bigint) OVER (ORDER BY number)
  FROM deposit
$$;

CREATE FUNCTION campus.add_fee_demands() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO campus.fee_demands (organization_id,plan_id,number,due_on,amount_paise,deposit_paise)
  SELECT NEW.organization_id,NEW.id,d.* FROM campus.fee_demand_schedule(NEW.terms) d;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION campus.add_fee_demands() FROM PUBLIC;
CREATE TRIGGER fee_plan_demands AFTER INSERT ON campus.fee_plans
  FOR EACH ROW EXECUTE FUNCTION campus.add_fee_demands();

DO $$
DECLARE tenant uuid;
BEGIN
  FOR tenant IN SELECT id FROM campus.tenant_directory LOOP
    PERFORM set_config('campus.organization_id',tenant::text,true);
    INSERT INTO campus.fee_demands (organization_id,plan_id,number,due_on,amount_paise,deposit_paise)
    SELECT p.organization_id,p.id,d.* FROM campus.fee_plans p
    CROSS JOIN LATERAL campus.fee_demand_schedule(p.terms) d WHERE p.organization_id=tenant;
  END LOOP;
  PERFORM set_config('campus.organization_id','',true);
END
$$;

CREATE TABLE campus.fee_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  application_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 30000000000),
  received_on date NOT NULL,
  method text NOT NULL CHECK (method IN ('bank_transfer','cash','card')),
  reference_digest bytea NOT NULL CHECK (octet_length(reference_digest)=32),
  verification_note text NOT NULL CHECK (char_length(verification_note) BETWEEN 5 AND 300),
  request_key text NOT NULL,
  request_digest bytea NOT NULL CHECK (octet_length(request_digest)=32),
  posted_by uuid NOT NULL,
  UNIQUE (organization_id,id,plan_id),
  UNIQUE (organization_id,id,application_id),
  UNIQUE (organization_id,id,posted_by),
  UNIQUE (organization_id,method,reference_digest),
  UNIQUE (organization_id,posted_by,request_key),
  FOREIGN KEY (organization_id,plan_id,application_id)
    REFERENCES campus.fee_plans (organization_id,id,application_id),
  FOREIGN KEY (organization_id,posted_by) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX fee_payments_plan ON campus.fee_payments (organization_id,plan_id);

ALTER TABLE campus.fee_records
  ADD COLUMN payment_id uuid,
  ADD COLUMN issued_on date,
  ADD CHECK ((payment_id IS NULL) = (issued_on IS NULL)),
  ADD CHECK (payment_id IS NULL OR application_id IS NOT NULL),
  ADD UNIQUE (organization_id,payment_id),
  ADD FOREIGN KEY (organization_id,payment_id,application_id)
    REFERENCES campus.fee_payments (organization_id,id,application_id);

CREATE FUNCTION campus.protect_fee_receipt() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.payment_id IS NOT NULL AND
    (to_jsonb(OLD) - ARRAY['private_notes','anonymized_at','updated_at','updated_by','version','closed_on'])
    IS DISTINCT FROM
    (to_jsonb(NEW) - ARRAY['private_notes','anonymized_at','updated_at','updated_by','version','closed_on']) THEN
    RAISE EXCEPTION 'Posted fee receipts are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER protect_fee_receipt BEFORE UPDATE ON campus.fee_records
  FOR EACH ROW EXECUTE FUNCTION campus.protect_fee_receipt();

CREATE INDEX fee_records_legacy_application ON campus.fee_records (organization_id,application_id)
  WHERE payment_id IS NULL AND amount_paise>0;

CREATE TABLE campus.fee_allocations (
  organization_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  instalment_number smallint NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 30000000000),
  PRIMARY KEY (organization_id,payment_id,instalment_number),
  FOREIGN KEY (organization_id,payment_id,plan_id)
    REFERENCES campus.fee_payments (organization_id,id,plan_id),
  FOREIGN KEY (organization_id,plan_id,instalment_number)
    REFERENCES campus.fee_demands (organization_id,plan_id,number)
);
CREATE INDEX fee_allocations_demand ON campus.fee_allocations (organization_id,plan_id,instalment_number);

CREATE TABLE campus.fee_credits (
  organization_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 30000000000),
  PRIMARY KEY (organization_id,payment_id),
  FOREIGN KEY (organization_id,payment_id,plan_id)
    REFERENCES campus.fee_payments (organization_id,id,plan_id)
);

CREATE TABLE campus.fee_reversals (
  organization_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  posted_by uuid NOT NULL,
  reversed_by uuid NOT NULL,
  reversed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 5 AND 500),
  PRIMARY KEY (organization_id,payment_id),
  CHECK (posted_by <> reversed_by),
  FOREIGN KEY (organization_id,payment_id,posted_by)
    REFERENCES campus.fee_payments (organization_id,id,posted_by),
  FOREIGN KEY (organization_id,reversed_by) REFERENCES campus.users (organization_id,id)
);

CREATE TABLE campus.fee_receipt_counters (
  organization_id uuid NOT NULL REFERENCES campus.organizations (id),
  year integer NOT NULL,
  last_number integer NOT NULL CHECK (last_number > 0),
  PRIMARY KEY (organization_id,year)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fee_demands','fee_payments','fee_allocations','fee_credits','fee_reversals','fee_receipt_counters']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id())
      WITH CHECK (organization_id=campus.organization_id())',t);
  END LOOP;
END $$;

CREATE VIEW campus.fee_demand_balances WITH (security_invoker=true) AS
SELECT d.*, coalesce(net.paid,0)::bigint AS paid_paise,
  d.amount_paise-coalesce(net.paid,0)::bigint AS balance_paise
FROM campus.fee_demands d
LEFT JOIN LATERAL (
  SELECT sum(a.amount_paise) AS paid
  FROM campus.fee_allocations a LEFT JOIN campus.fee_reversals r
    ON (r.organization_id,r.payment_id)=(a.organization_id,a.payment_id)
  WHERE (a.organization_id,a.plan_id,a.instalment_number)=(d.organization_id,d.plan_id,d.number)
    AND r.payment_id IS NULL
) net ON true;

GRANT SELECT ON campus.fee_demands,campus.fee_demand_balances TO campus_runtime;
GRANT SELECT,INSERT ON campus.fee_payments,campus.fee_allocations,campus.fee_credits,campus.fee_reversals,campus.fee_receipt_counters TO campus_runtime;
GRANT UPDATE (last_number) ON campus.fee_receipt_counters TO campus_runtime;

ALTER TABLE campus.admission_finance_reviews DROP CONSTRAINT admission_finance_reviews_reason_check,
  ADD CHECK (reason IN ('withdrawn_with_payment','expired_with_payment','late_payment','enrollment_conflict','payment_reversed'));
