CREATE TABLE campus.bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,campus_id,name),
  FOREIGN KEY (organization_id,campus_id) REFERENCES campus.campuses (organization_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id)
    REFERENCES campus.departments (organization_id,campus_id,id)
);

CREATE TABLE campus.bank_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  account_id uuid NOT NULL,
  submitted_by uuid NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  validated_on date NOT NULL,
  opening_paise bigint NOT NULL,
  closing_paise bigint NOT NULL,
  credit_paise bigint NOT NULL CHECK (credit_paise>=0),
  debit_paise bigint NOT NULL CHECK (debit_paise>=0),
  row_count integer NOT NULL CHECK (row_count>0),
  credit_count integer NOT NULL CHECK (credit_count BETWEEN 0 AND row_count),
  new_count integer NOT NULL DEFAULT 0,
  duplicate_count integer NOT NULL DEFAULT 0,
  matched_count integer NOT NULL DEFAULT 0,
  queued_count integer NOT NULL DEFAULT 0,
  job_id uuid,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,id,account_id),
  CHECK (opening_paise+credit_paise-debit_paise=closing_paise),
  CHECK (new_count=matched_count+queued_count),
  CHECK (completed_at IS NULL OR new_count+duplicate_count=credit_count),
  FOREIGN KEY (organization_id,account_id) REFERENCES campus.bank_accounts (organization_id,id),
  FOREIGN KEY (organization_id,submitted_by) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,job_id) REFERENCES campus.jobs (organization_id,id)
);
CREATE INDEX bank_imports_recent ON campus.bank_imports (organization_id,account_id,submitted_at DESC,id DESC);

CREATE TABLE campus.bank_import_staging (
  organization_id uuid NOT NULL,
  import_id uuid NOT NULL,
  encrypted_csv jsonb NOT NULL,
  PRIMARY KEY (organization_id,import_id),
  FOREIGN KEY (organization_id,import_id) REFERENCES campus.bank_imports (organization_id,id)
);

CREATE TABLE campus.bank_payments (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  account_id uuid NOT NULL,
  original_import_id uuid NOT NULL,
  reference_key bytea NOT NULL CHECK (octet_length(reference_key)=32),
  source_secret jsonb NOT NULL,
  value_date date NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 30000000000),
  state text NOT NULL DEFAULT 'imported' CHECK (state IN
    ('imported','in_queue','waiting_for_guardian','matched','not_a_fee','receipted','reversed')),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,id,account_id),
  UNIQUE (organization_id,account_id,reference_key),
  FOREIGN KEY (organization_id,original_import_id,account_id)
    REFERENCES campus.bank_imports (organization_id,id,account_id)
);
CREATE INDEX bank_payments_queue ON campus.bank_payments (organization_id,account_id,state,created_at DESC,id DESC);

CREATE TABLE campus.bank_import_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  account_id uuid NOT NULL,
  import_id uuid NOT NULL,
  row_number integer NOT NULL CHECK (row_number>=2),
  payment_id uuid NOT NULL,
  duplicate boolean NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id,import_id,row_number),
  FOREIGN KEY (organization_id,import_id,account_id) REFERENCES campus.bank_imports (organization_id,id,account_id),
  FOREIGN KEY (organization_id,payment_id,account_id) REFERENCES campus.bank_payments (organization_id,id,account_id)
);
CREATE INDEX bank_import_lines_payment ON campus.bank_import_lines (organization_id,payment_id,recorded_at,id);

CREATE TABLE campus.bank_payment_events (
  organization_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>=1),
  actor_id uuid NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind IN ('accounts','finance','system_rule')),
  from_state text,
  to_state text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  evidence jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (organization_id,payment_id,version),
  CHECK (CASE WHEN from_state IS NULL THEN to_state='imported' ELSE
    (from_state,to_state) IN (('imported','matched'),('imported','in_queue'),
      ('in_queue','waiting_for_guardian'),('waiting_for_guardian','in_queue'),
      ('in_queue','matched'),('in_queue','not_a_fee'),('matched','receipted'),
      ('receipted','reversed'),('reversed','in_queue')) END),
  FOREIGN KEY (organization_id,payment_id) REFERENCES campus.bank_payments (organization_id,id),
  FOREIGN KEY (organization_id,actor_id) REFERENCES campus.users (organization_id,id)
);

ALTER TABLE campus.fee_payments ADD UNIQUE (organization_id,id);

CREATE TABLE campus.bank_ledger_postings (
  organization_id uuid NOT NULL,
  bank_payment_id uuid NOT NULL,
  fee_payment_id uuid NOT NULL,
  decision_version integer NOT NULL,
  PRIMARY KEY (organization_id,fee_payment_id),
  FOREIGN KEY (organization_id,bank_payment_id,decision_version)
    REFERENCES campus.bank_payment_events (organization_id,payment_id,version),
  FOREIGN KEY (organization_id,fee_payment_id) REFERENCES campus.fee_payments (organization_id,id)
);
CREATE INDEX bank_ledger_postings_source ON campus.bank_ledger_postings (organization_id,bank_payment_id);

CREATE TABLE campus.fee_guardian_contacts (
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  authorized_by uuid NOT NULL,
  authorized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1,
  contact_secret jsonb,
  PRIMARY KEY (organization_id,application_id),
  FOREIGN KEY (organization_id,application_id) REFERENCES campus.applications (organization_id,id),
  FOREIGN KEY (organization_id,authorized_by) REFERENCES campus.users (organization_id,id)
);

CREATE TABLE campus.bank_guardian_followups (
  organization_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  decision_version integer NOT NULL,
  plan_id uuid NOT NULL,
  assigned_to uuid NOT NULL,
  due_at timestamptz NOT NULL,
  contact_version integer,
  completed_at timestamptz,
  outcome text CHECK (outcome IN ('verified','unavailable','unauthorized','mismatch')),
  PRIMARY KEY (organization_id,payment_id,decision_version),
  CHECK ((completed_at IS NULL)=(outcome IS NULL)),
  FOREIGN KEY (organization_id,payment_id,decision_version)
    REFERENCES campus.bank_payment_events (organization_id,payment_id,version),
  FOREIGN KEY (organization_id,plan_id) REFERENCES campus.fee_plans (organization_id,id),
  FOREIGN KEY (organization_id,assigned_to) REFERENCES campus.users (organization_id,id)
);

-- The Phase 2 sandbox records a verified order's reference digest against its plan.
CREATE TABLE campus.sandbox_fee_gateway_references (
  organization_id uuid NOT NULL,
  reference_key bytea NOT NULL CHECK (octet_length(reference_key)=32),
  plan_id uuid NOT NULL,
  PRIMARY KEY (organization_id,reference_key),
  FOREIGN KEY (organization_id,plan_id) REFERENCES campus.fee_plans (organization_id,id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_accounts','bank_imports','bank_import_staging','bank_payments',
    'bank_import_lines','bank_payment_events','bank_ledger_postings','fee_guardian_contacts','bank_guardian_followups',
    'sandbox_fee_gateway_references']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id())
      WITH CHECK (organization_id=campus.organization_id())',t);
    EXECUTE format('GRANT SELECT ON campus.%I TO campus_runtime',t);
  END LOOP;
END $$;

GRANT INSERT ON campus.bank_imports,campus.bank_import_staging,campus.bank_payments,campus.bank_import_lines,
  campus.bank_payment_events,campus.bank_ledger_postings,campus.fee_guardian_contacts,campus.bank_guardian_followups TO campus_runtime;
GRANT UPDATE (job_id,completed_at,new_count,duplicate_count,matched_count,queued_count) ON campus.bank_imports TO campus_runtime;
GRANT UPDATE (state,version) ON campus.bank_payments TO campus_runtime;
GRANT UPDATE (authorized_by,authorized_at,contact_secret,version) ON campus.fee_guardian_contacts TO campus_runtime;
GRANT UPDATE (completed_at,outcome) ON campus.bank_guardian_followups TO campus_runtime;
GRANT DELETE ON campus.bank_import_staging TO campus_runtime;

ALTER TABLE campus.outbox DROP CONSTRAINT outbox_check1,
  ADD CHECK (office='system' OR (campus_id IS NOT NULL AND
    (department_id IS NOT NULL OR (office='accounts' AND event_type='bank_statement'))));
