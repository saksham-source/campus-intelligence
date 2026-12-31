CREATE TABLE campus.programmes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  FOREIGN KEY (organization_id,campus_id,department_id) REFERENCES campus.departments (organization_id,campus_id,id),
  UNIQUE (organization_id,campus_id,code),
  UNIQUE (organization_id,campus_id,department_id,id),
  UNIQUE (organization_id,id)
);

CREATE TABLE campus.intakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  programme_id uuid NOT NULL,
  name text NOT NULL,
  starts_on date NOT NULL,
  opens_on date NOT NULL,
  closes_on date NOT NULL,
  public_open boolean NOT NULL DEFAULT false,
  checklist text[] NOT NULL,
  CHECK (opens_on <= closes_on AND closes_on <= starts_on),
  CHECK (cardinality(checklist)>0 AND array_position(checklist,NULL) IS NULL AND
    checklist <@ ARRAY['mark_sheet','photo','identity','transfer_certificate']),
  FOREIGN KEY (organization_id,campus_id,department_id,programme_id)
    REFERENCES campus.programmes (organization_id,campus_id,department_id,id),
  UNIQUE (organization_id,programme_id,starts_on),
  UNIQUE (organization_id,campus_id,department_id,programme_id,id),
  UNIQUE (organization_id,id)
);

CREATE TABLE campus.sections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  programme_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  name text NOT NULL,
  capacity int NOT NULL CHECK (capacity > 0),
  FOREIGN KEY (organization_id,campus_id,department_id,programme_id,intake_id)
    REFERENCES campus.intakes (organization_id,campus_id,department_id,programme_id,id),
  UNIQUE (organization_id,intake_id,name)
);

CREATE TABLE campus.rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('classroom','lab')),
  capacity int NOT NULL CHECK (capacity > 0),
  FOREIGN KEY (organization_id,campus_id) REFERENCES campus.campuses (organization_id,id),
  UNIQUE (organization_id,campus_id,name)
);

CREATE TABLE campus.courses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  programme_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  FOREIGN KEY (organization_id,campus_id,department_id,programme_id)
    REFERENCES campus.programmes (organization_id,campus_id,department_id,id),
  UNIQUE (organization_id,programme_id,code)
);

CREATE TABLE campus.rule_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES campus.organizations,
  programme_id uuid,
  kind text NOT NULL CHECK (kind IN ('eligibility','category','reservation','fee','rejected_application','student','fee_record')),
  effective_on date NOT NULL,
  source text NOT NULL,
  terms jsonb NOT NULL,
  approved_by uuid,
  approved_at timestamptz,
  approval_reference text,
  demo_only boolean NOT NULL DEFAULT false,
  FOREIGN KEY (organization_id,programme_id) REFERENCES campus.programmes (organization_id,id),
  FOREIGN KEY (organization_id,approved_by) REFERENCES campus.users (organization_id,id),
  CHECK ((kind IN ('rejected_application','student','fee_record')) = (programme_id IS NULL)),
  CHECK ((approved_by IS NULL AND approved_at IS NULL AND approval_reference IS NULL) OR
    (approved_by IS NOT NULL AND approved_at IS NOT NULL AND approval_reference IS NOT NULL)),
  UNIQUE NULLS NOT DISTINCT (organization_id,programme_id,kind,effective_on),
  UNIQUE (organization_id,id)
);

CREATE TABLE campus.applicant_mobiles (
  organization_id uuid NOT NULL,
  mobile_key bytea NOT NULL,
  user_id uuid NOT NULL,
  demo_only boolean NOT NULL DEFAULT true,
  PRIMARY KEY (organization_id,mobile_key),
  UNIQUE (organization_id,user_id),
  FOREIGN KEY (organization_id,user_id) REFERENCES campus.users (organization_id,id)
);
CREATE TABLE campus.mobile_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  mobile_key bytea NOT NULL,
  browser_key bytea NOT NULL,
  code_key bytea NOT NULL,
  attempts int NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL,
  UNIQUE (organization_id,mobile_key),
  FOREIGN KEY (organization_id,mobile_key) REFERENCES campus.applicant_mobiles (organization_id,mobile_key)
);
ALTER TABLE campus.sessions ADD COLUMN verified_mobile_key bytea;

CREATE TABLE campus.enquiries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  programme_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('public','call','walk_in')),
  full_name text,
  name_key bytea,
  mobile_key bytea,
  mobile_secret jsonb,
  birth_date date,
  next_contact date NOT NULL,
  merged_into uuid,
  merge_reason text,
  anonymized_at timestamptz,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,intake_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id,programme_id,intake_id)
    REFERENCES campus.intakes (organization_id,campus_id,department_id,programme_id,id),
  FOREIGN KEY (organization_id,owner_id) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,intake_id,merged_into) REFERENCES campus.enquiries (organization_id,intake_id,id),
  CHECK (id<>merged_into)
);
CREATE INDEX enquiries_mobile ON campus.enquiries (organization_id,mobile_key) WHERE merged_into IS NULL;
CREATE INDEX enquiries_name ON campus.enquiries (organization_id,name_key,birth_date) WHERE merged_into IS NULL;

CREATE SEQUENCE campus.application_number;
CREATE TABLE campus.applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  programme_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  application_no text NOT NULL DEFAULT ('APP-'||nextval('campus.application_number')),
  owner_id uuid,
  assigned_to uuid,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','in_review','rejected','merged')),
  full_name text,
  name_key bytea,
  birth_date date,
  mobile_key bytea,
  mobile_secret jsonb,
  address jsonb,
  result numeric(5,2) CHECK (result BETWEEN 0 AND 100),
  category text,
  contact_secret jsonb,
  checklist text[] NOT NULL,
  rule_snapshot jsonb,
  rejection_reason text,
  rejected_at timestamptz,
  merged_into uuid,
  merge_reason text,
  anonymized_at timestamptz,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,intake_id,id),
  UNIQUE (organization_id,campus_id,department_id,id),
  UNIQUE (organization_id,application_no),
  FOREIGN KEY (organization_id,campus_id,department_id,programme_id,intake_id)
    REFERENCES campus.intakes (organization_id,campus_id,department_id,programme_id,id),
  FOREIGN KEY (organization_id,owner_id) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,assigned_to) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,intake_id,merged_into) REFERENCES campus.applications (organization_id,intake_id,id),
  CHECK ((status='merged') = (merged_into IS NOT NULL) AND id IS DISTINCT FROM merged_into),
  CHECK ((status='rejected') = (rejected_at IS NOT NULL))
);
CREATE UNIQUE INDEX application_duplicate ON campus.applications
  (organization_id,programme_id,intake_id,mobile_key,birth_date)
  WHERE merged_into IS NULL AND mobile_key IS NOT NULL AND birth_date IS NOT NULL;
CREATE UNIQUE INDEX application_empty_draft ON campus.applications (organization_id,intake_id,owner_id)
  WHERE status='draft' AND birth_date IS NULL AND owner_id IS NOT NULL AND merged_into IS NULL;
CREATE INDEX applications_scope ON campus.applications (organization_id,campus_id,department_id,id);
CREATE INDEX applications_name ON campus.applications (organization_id,intake_id,name_key,birth_date) WHERE merged_into IS NULL;
CREATE INDEX applications_owner ON campus.applications (organization_id,owner_id,id);

CREATE TABLE campus.enquiry_applications (
  organization_id uuid NOT NULL,
  intake_id uuid NOT NULL,
  enquiry_id uuid NOT NULL,
  application_id uuid NOT NULL,
  PRIMARY KEY (organization_id,enquiry_id),
  FOREIGN KEY (organization_id,intake_id,enquiry_id) REFERENCES campus.enquiries (organization_id,intake_id,id),
  FOREIGN KEY (organization_id,intake_id,application_id) REFERENCES campus.applications (organization_id,intake_id,id)
);
CREATE INDEX enquiry_links_by_application ON campus.enquiry_applications (organization_id,application_id);

ALTER TABLE campus.private_files
  ALTER COLUMN record_id DROP NOT NULL,
  ADD COLUMN application_id uuid,
  ADD FOREIGN KEY (organization_id,application_id) REFERENCES campus.applications (organization_id,id),
  ADD CHECK (num_nonnulls(record_id,application_id)=1),
  ADD UNIQUE (organization_id,application_id,id);
CREATE INDEX private_files_by_application ON campus.private_files (organization_id,application_id) WHERE application_id IS NOT NULL;

CREATE TABLE campus.application_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  file_id uuid NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('mark_sheet','photo','identity','transfer_certificate')),
  decision text CHECK (decision IN ('verified','returned')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  return_reason text,
  verified_fields jsonb,
  identity_digits jsonb,
  replaced_at timestamptz,
  unavailable_at timestamptz,
  FOREIGN KEY (organization_id,application_id,file_id) REFERENCES campus.private_files (organization_id,application_id,id),
  FOREIGN KEY (organization_id,reviewed_by) REFERENCES campus.users (organization_id,id),
  CHECK ((decision IS NULL AND reviewed_by IS NULL AND reviewed_at IS NULL) OR
    (decision IS NOT NULL AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)),
  CHECK ((return_reason IS NOT NULL) = coalesce(decision='returned',false)),
  CHECK (kind='identity' OR identity_digits IS NULL)
);
CREATE UNIQUE INDEX document_current ON campus.application_documents (organization_id,application_id,kind) WHERE replaced_at IS NULL;

CREATE TABLE campus.students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES campus.organizations,
  user_id uuid,
  student_no text NOT NULL,
  identity_profile jsonb,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,user_id),
  UNIQUE (organization_id,student_no),
  FOREIGN KEY (organization_id,user_id) REFERENCES campus.users (organization_id,id)
);

CREATE TABLE campus.student_campus_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  student_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  left_on date,
  private_notes jsonb,
  anonymized_at timestamptz,
  UNIQUE (organization_id,student_id,campus_id,department_id),
  UNIQUE (organization_id,campus_id,department_id,id),
  FOREIGN KEY (organization_id,student_id) REFERENCES campus.students (organization_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id) REFERENCES campus.departments (organization_id,campus_id,id)
);

CREATE TABLE campus.fee_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  student_campus_record_id uuid,
  application_id uuid,
  receipt_no text NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
  closed_on date,
  private_notes jsonb,
  anonymized_at timestamptz,
  UNIQUE (organization_id,receipt_no),
  FOREIGN KEY (organization_id,campus_id,department_id,student_campus_record_id)
    REFERENCES campus.student_campus_records (organization_id,campus_id,department_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id,application_id)
    REFERENCES campus.applications (organization_id,campus_id,department_id,id)
);

CREATE TABLE campus.deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('rejected_application','student','fee_record')),
  object_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  deadline date NOT NULL,
  purpose text NOT NULL,
  retention_reason text NOT NULL,
  retained text[] NOT NULL,
  execution_started_at timestamptz,
  completed_at timestamptz,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,kind,object_id),
  FOREIGN KEY (organization_id,campus_id,department_id) REFERENCES campus.departments (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,rule_id) REFERENCES campus.rule_versions (organization_id,id)
);

CREATE TABLE campus.deletion_request_files (
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  file_id uuid NOT NULL,
  job_id uuid NOT NULL,
  PRIMARY KEY (organization_id,request_id,file_id),
  UNIQUE (organization_id,job_id),
  FOREIGN KEY (organization_id,request_id) REFERENCES campus.deletion_requests (organization_id,id),
  FOREIGN KEY (organization_id,file_id) REFERENCES campus.private_files (organization_id,id),
  FOREIGN KEY (organization_id,job_id) REFERENCES campus.jobs (organization_id,id)
);

ALTER TABLE campus.private_files ALTER COLUMN sha256 DROP NOT NULL,
  ADD CHECK (status='deleted' OR sha256 IS NOT NULL);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['programmes','intakes','sections','rooms','courses','rule_versions','enquiries',
    'applications','application_documents','students','student_campus_records','fee_records','deletion_requests']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I
      ADD COLUMN version int NOT NULL DEFAULT 1 CHECK (version > 0),
      ADD COLUMN created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      ADD COLUMN updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      ADD COLUMN created_by uuid NOT NULL,
      ADD COLUMN updated_by uuid NOT NULL,
      ADD FOREIGN KEY (organization_id,created_by) REFERENCES campus.users (organization_id,id),
      ADD FOREIGN KEY (organization_id,updated_by) REFERENCES campus.users (organization_id,id)', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['programmes','intakes','sections','rooms','courses','rule_versions','applicant_mobiles',
    'mobile_challenges','enquiries','applications','enquiry_applications','application_documents','students',
    'student_campus_records','fee_records','deletion_requests','deletion_request_files']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id())
      WITH CHECK (organization_id=campus.organization_id())',t);
  END LOOP;
END $$;

CREATE INDEX document_history ON campus.application_documents (organization_id,application_id,created_at);
CREATE INDEX mobile_challenge_expiry ON campus.mobile_challenges (organization_id,expires_at);

GRANT USAGE ON SEQUENCE campus.application_number TO campus_runtime;
GRANT INSERT ON campus.campuses,campus.departments TO campus_runtime;
GRANT SELECT,INSERT,UPDATE ON campus.programmes,campus.intakes,campus.sections,campus.rooms,campus.courses,
  campus.rule_versions,campus.mobile_challenges,campus.enquiries,campus.applications,campus.enquiry_applications,
  campus.application_documents,campus.students,campus.student_campus_records,campus.fee_records,campus.deletion_requests TO campus_runtime;
GRANT SELECT ON campus.applicant_mobiles TO campus_runtime;
GRANT DELETE ON campus.mobile_challenges TO campus_runtime;

GRANT SELECT,INSERT ON campus.deletion_request_files TO campus_runtime;
