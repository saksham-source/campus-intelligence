ALTER TABLE campus.intakes ADD COLUMN documents_due_on date,
  ADD CHECK (documents_due_on >= closes_on);

ALTER TABLE campus.applications DROP CONSTRAINT applications_status_check,
  ADD CHECK (status IN ('draft','submitted','in_review','eligible','not_eligible','offered',
    'accepted','enrolled','rejected','withdrawn','expired','merged')),
  ADD COLUMN recommended_by uuid,
  ADD COLUMN eligibility_result jsonb,
  ADD COLUMN information_request text,
  ADD COLUMN closure_reason text,
  ADD COLUMN closure_deadline timestamptz,
  ADD FOREIGN KEY (organization_id,recommended_by) REFERENCES campus.users (organization_id,id),
  ADD CHECK ((recommended_by IS NULL) = (eligibility_result IS NULL)),
  ADD CHECK ((status IN ('expired','withdrawn')) = (closure_reason IS NOT NULL)),
  ADD CHECK ((status='expired') = (closure_deadline IS NOT NULL));

ALTER TABLE campus.sections ADD UNIQUE (organization_id,intake_id,id);

CREATE TABLE campus.admission_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  application_id uuid NOT NULL,
  section_id uuid NOT NULL,
  reply_by timestamptz NOT NULL,
  reason text NOT NULL,
  decided_by uuid NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id,application_id),
  UNIQUE (organization_id,intake_id,application_id,section_id),
  FOREIGN KEY (organization_id,intake_id,application_id) REFERENCES campus.applications (organization_id,intake_id,id),
  FOREIGN KEY (organization_id,intake_id,section_id) REFERENCES campus.sections (organization_id,intake_id,id),
  FOREIGN KEY (organization_id,decided_by) REFERENCES campus.users (organization_id,id),
  CHECK (reply_by > decided_at)
);

CREATE TABLE campus.seat_holds (
  organization_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  application_id uuid NOT NULL,
  section_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','used','expired','released')),
  closed_at timestamptz,
  PRIMARY KEY (organization_id,application_id),
  FOREIGN KEY (organization_id,intake_id,application_id,section_id)
    REFERENCES campus.admission_offers (organization_id,intake_id,application_id,section_id),
  CHECK ((closed_at IS NULL) = (status='active'))
);
CREATE INDEX seat_holds_capacity ON campus.seat_holds (organization_id,section_id,expires_at) WHERE status='active';
CREATE INDEX seat_holds_expiry ON campus.seat_holds (organization_id,expires_at,application_id) WHERE status='active';

CREATE TABLE campus.fee_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  fee_structure_id uuid NOT NULL,
  terms jsonb NOT NULL,
  collectible_at timestamptz,
  closed_at timestamptz,
  UNIQUE (organization_id,application_id),
  FOREIGN KEY (organization_id,application_id) REFERENCES campus.admission_offers (organization_id,application_id),
  FOREIGN KEY (organization_id,fee_structure_id) REFERENCES campus.rule_versions (organization_id,id)
);

CREATE TABLE campus.section_enrollments (
  organization_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  section_id uuid NOT NULL,
  student_id uuid NOT NULL,
  application_id uuid,
  enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,intake_id,student_id),
  UNIQUE (organization_id,application_id),
  FOREIGN KEY (organization_id,intake_id,section_id) REFERENCES campus.sections (organization_id,intake_id,id),
  FOREIGN KEY (organization_id,intake_id,application_id,section_id)
    REFERENCES campus.admission_offers (organization_id,intake_id,application_id,section_id),
  FOREIGN KEY (organization_id,student_id) REFERENCES campus.students (organization_id,id)
);
CREATE INDEX section_enrollments_capacity ON campus.section_enrollments (organization_id,section_id);

CREATE TABLE campus.admissions_waitlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  application_id uuid NOT NULL,
  section_id uuid NOT NULL,
  decided_by uuid NOT NULL,
  reason text NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  FOREIGN KEY (organization_id,intake_id,application_id) REFERENCES campus.applications (organization_id,intake_id,id),
  FOREIGN KEY (organization_id,intake_id,section_id) REFERENCES campus.sections (organization_id,intake_id,id),
  FOREIGN KEY (organization_id,decided_by) REFERENCES campus.users (organization_id,id)
);
CREATE UNIQUE INDEX admissions_waitlist_active ON campus.admissions_waitlist (organization_id,application_id) WHERE closed_at IS NULL;
CREATE INDEX admissions_waitlist_order ON campus.admissions_waitlist (organization_id,section_id,joined_at,id) WHERE closed_at IS NULL;

CREATE TABLE campus.admission_finance_reviews (
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('withdrawn_with_payment','expired_with_payment','late_payment','enrollment_conflict')),
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,application_id,reason),
  FOREIGN KEY (organization_id,application_id) REFERENCES campus.applications (organization_id,id)
);

CREATE INDEX applications_expiry ON campus.applications (organization_id,status,intake_id,id)
  WHERE status IN ('draft','submitted','in_review');

CREATE VIEW campus.admission_checklist WITH (security_invoker=true) AS
SELECT a.organization_id,a.id AS application_id,k.kind,d.id AS document_id,d.verified_fields,
  CASE WHEN d.id IS NULL THEN 'missing'
       WHEN d.unavailable_at IS NOT NULL THEN 'unavailable'
       WHEN f.status <> 'ready' THEN f.status
       ELSE coalesce(d.decision,'uploaded') END AS status
FROM campus.applications a
CROSS JOIN LATERAL unnest(a.checklist) AS k(kind)
LEFT JOIN campus.application_documents d ON d.organization_id=a.organization_id AND d.application_id=a.id
  AND d.kind=k.kind AND d.replaced_at IS NULL
LEFT JOIN campus.private_files f ON f.organization_id=d.organization_id AND f.id=d.file_id;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['admission_offers','seat_holds','fee_plans','section_enrollments','admissions_waitlist','admission_finance_reviews']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id())
      WITH CHECK (organization_id=campus.organization_id())',t);
  END LOOP;
END $$;

GRANT SELECT ON campus.admission_checklist TO campus_runtime;
GRANT SELECT,INSERT ON campus.admission_offers,campus.section_enrollments,campus.admission_finance_reviews TO campus_runtime;
GRANT SELECT,INSERT ON campus.seat_holds,campus.fee_plans,campus.admissions_waitlist TO campus_runtime;
GRANT UPDATE (status,closed_at) ON campus.seat_holds TO campus_runtime;
GRANT UPDATE (collectible_at,closed_at) ON campus.fee_plans TO campus_runtime;
GRANT UPDATE (closed_at) ON campus.admissions_waitlist TO campus_runtime;
