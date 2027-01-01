CREATE TABLE campus.legacy_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  source_digest bytea NOT NULL,
  as_of date NOT NULL,
  expected_rows integer NOT NULL CHECK (expected_rows BETWEEN 1 AND 2000),
  expected_balance_paise bigint NOT NULL CHECK (expected_balance_paise>=0),
  actual_rows integer,
  actual_balance_paise bigint,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','invalid','imported')),
  errors jsonb NOT NULL DEFAULT '[]',
  staged_rows jsonb,
  job_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  imported_at timestamptz,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,intake_id,source_digest),
  FOREIGN KEY (organization_id,requested_by) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id) REFERENCES campus.departments (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,intake_id) REFERENCES campus.intakes (organization_id,id),
  FOREIGN KEY (organization_id,job_id) REFERENCES campus.jobs (organization_id,id),
  CHECK ((status='imported')=(imported_at IS NOT NULL))
);
CREATE INDEX legacy_imports_scope ON campus.legacy_imports (organization_id,campus_id,department_id,id);

CREATE TABLE campus.legacy_opening_balances (
  organization_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  student_id uuid NOT NULL,
  import_id uuid NOT NULL,
  source_row integer NOT NULL CHECK (source_row>=2),
  opening_paise bigint NOT NULL CHECK (opening_paise BETWEEN 0 AND 30000000000),
  PRIMARY KEY (organization_id,intake_id,student_id),
  UNIQUE (organization_id,import_id,source_row),
  FOREIGN KEY (organization_id,intake_id,student_id) REFERENCES campus.section_enrollments (organization_id,intake_id,student_id),
  FOREIGN KEY (organization_id,import_id) REFERENCES campus.legacy_imports (organization_id,id)
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['legacy_imports','legacy_opening_balances']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant ON campus.%I USING (organization_id=campus.organization_id())',t);
  END LOOP;
END $$;
GRANT SELECT,INSERT ON campus.legacy_imports,campus.legacy_opening_balances TO campus_runtime;
GRANT UPDATE (actual_rows,actual_balance_paise,status,errors,staged_rows,job_id,imported_at) ON campus.legacy_imports TO campus_runtime;
