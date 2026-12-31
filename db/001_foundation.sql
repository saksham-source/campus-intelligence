CREATE SCHEMA campus;

CREATE FUNCTION campus.organization_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
RETURN nullif(current_setting('campus.organization_id', true), '')::uuid;

-- Minimal directory for sign-in and for the worker to open one tenant at a time.
CREATE TABLE campus.tenant_directory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  system_actor_id uuid NOT NULL
);

CREATE TABLE campus.organizations (
  id uuid PRIMARY KEY REFERENCES campus.tenant_directory,
  organization_id uuid GENERATED ALWAYS AS (id) STORED UNIQUE,
  name text NOT NULL,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed'))
);

CREATE TABLE campus.campuses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES campus.organizations,
  name text NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, name)
);

CREATE TABLE campus.departments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  name text NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, campus_id, id),
  UNIQUE (organization_id, campus_id, name),
  FOREIGN KEY (organization_id, campus_id) REFERENCES campus.campuses (organization_id, id)
);

CREATE TABLE campus.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES campus.organizations,
  email text NOT NULL CHECK (email = lower(email)),
  name text NOT NULL,
  password_hash text,
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','disabled','system')),
  department_id uuid,
  auth_epoch integer NOT NULL DEFAULT 1 CHECK (auth_epoch > 0),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, email),
  FOREIGN KEY (organization_id, department_id) REFERENCES campus.departments (organization_id, id),
  CHECK (status <> 'active' OR password_hash IS NOT NULL)
);

CREATE TABLE campus.role_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN (
    'system_admin','admissions','admissions_head','registrar','accounts','finance_head',
    'department_head','timetable_coordinator','teacher','campus_admin','placement','applicant','student','guardian')),
  campus_id uuid,
  department_id uuid,
  ends_at timestamptz,
  FOREIGN KEY (organization_id, user_id) REFERENCES campus.users (organization_id, id),
  FOREIGN KEY (organization_id, campus_id) REFERENCES campus.campuses (organization_id, id),
  FOREIGN KEY (organization_id, campus_id, department_id) REFERENCES campus.departments (organization_id, campus_id, id),
  UNIQUE NULLS NOT DISTINCT (organization_id, user_id, role, campus_id, department_id),
  CHECK (department_id IS NULL OR campus_id IS NOT NULL),
  CHECK (
    (role IN ('system_admin','applicant','student','guardian') AND campus_id IS NULL) OR
    (role IN ('registrar','admissions_head','finance_head')) OR
    (role IN ('admissions','accounts','department_head','timetable_coordinator','teacher','campus_admin','placement') AND campus_id IS NOT NULL)
  ),
  CHECK (role <> 'department_head' OR department_id IS NOT NULL)
);

ALTER TABLE campus.tenant_directory
  ADD FOREIGN KEY (id, system_actor_id) REFERENCES campus.users (organization_id, id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE campus.sessions (
  token_hash bytea PRIMARY KEY,
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  auth_epoch integer NOT NULL,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (organization_id, user_id) REFERENCES campus.users (organization_id, id)
);
CREATE INDEX sessions_expiry ON campus.sessions (organization_id, expires_at);

CREATE TABLE campus.invitations (
  token_hash bytea PRIMARY KEY,
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  auth_epoch integer NOT NULL,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (organization_id, user_id) REFERENCES campus.users (organization_id, id),
  UNIQUE (organization_id, user_id)
);

-- Security bookkeeping has its own immutable identity or clock-based keys.
CREATE TABLE campus.login_attempts (
  organization_id uuid NOT NULL REFERENCES campus.organizations,
  identity_hash bytea NOT NULL,
  failures timestamptz[] NOT NULL DEFAULT '{}',
  locked_until timestamptz,
  touched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, identity_hash)
);
CREATE TABLE campus.request_limits (
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  bucket text NOT NULL CHECK (bucket IN ('api','ai')),
  hits timestamptz[] NOT NULL,
  touched_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id, user_id, bucket),
  FOREIGN KEY (organization_id, user_id) REFERENCES campus.users (organization_id, id)
);
CREATE INDEX request_limits_cleanup ON campus.request_limits (organization_id, touched_at);
CREATE TABLE campus.public_rate_limits (
  identity_hash bytea PRIMARY KEY,
  hits timestamptz[] NOT NULL,
  touched_at timestamptz NOT NULL
);
CREATE INDEX public_limits_cleanup ON campus.public_rate_limits (touched_at);

-- Shared workflow exercised by synthetic office records. Module-specific fields and
-- transitions belong in their own tables/services when those modules are added.
CREATE TABLE campus.office_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  office text NOT NULL CHECK (office IN ('admissions','accounts')),
  owner_id uuid NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','approved','deleted')),
  identity_digits jsonb,
  guardian_phone jsonb,
  bank_reference jsonb,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, campus_id, department_id) REFERENCES campus.departments (organization_id, campus_id, id),
  FOREIGN KEY (organization_id, owner_id) REFERENCES campus.users (organization_id, id),
  CHECK (office = 'admissions' OR (identity_digits IS NULL AND guardian_phone IS NULL)),
  CHECK (office = 'accounts' OR bank_reference IS NULL)
);
CREATE INDEX records_scope ON campus.office_records (organization_id, office, campus_id, department_id, id);

CREATE TABLE campus.approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  record_id uuid NOT NULL,
  record_version integer NOT NULL CHECK (record_version > 0),
  requester_id uuid NOT NULL,
  approver_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('initial','correction')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  correction_title text,
  correction_fields jsonb NOT NULL DEFAULT '{}',
  request_reason text,
  decision_reason text,
  decided_at timestamptz,
  FOREIGN KEY (organization_id, record_id) REFERENCES campus.office_records (organization_id, id),
  FOREIGN KEY (organization_id, requester_id) REFERENCES campus.users (organization_id, id),
  FOREIGN KEY (organization_id, approver_id) REFERENCES campus.users (organization_id, id),
  CHECK (requester_id <> approver_id),
  CHECK ((kind = 'correction') = (correction_title IS NOT NULL AND request_reason IS NOT NULL)),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (status <> 'rejected' OR decision_reason IS NOT NULL)
);
CREATE UNIQUE INDEX approvals_one_pending ON campus.approvals (organization_id, record_id) WHERE status = 'pending';
CREATE INDEX approvals_inbox ON campus.approvals (organization_id, approver_id, status, id);

CREATE TABLE campus.private_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  record_id uuid NOT NULL,
  object_key text NOT NULL UNIQUE CHECK (object_key ~ '^[0-9a-f]{32}/[0-9a-f]{64}$'),
  content_type text NOT NULL CHECK (content_type IN ('application/pdf','image/jpeg','image/png')),
  sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','failed','deleted')),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, record_id) REFERENCES campus.office_records (organization_id, id)
);
CREATE INDEX files_record ON campus.private_files (organization_id, record_id, id);
CREATE TABLE campus.file_staging (
  organization_id uuid NOT NULL,
  file_id uuid NOT NULL,
  encrypted_bytes bytea NOT NULL,
  PRIMARY KEY (organization_id, file_id),
  FOREIGN KEY (organization_id, file_id) REFERENCES campus.private_files (organization_id, id)
);

CREATE TABLE campus.audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES campus.organizations,
  actor_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  action text NOT NULL,
  object_type text NOT NULL,
  object_id uuid,
  request_id uuid NOT NULL,
  changes jsonb NOT NULL DEFAULT '{}',
  purpose text,
  FOREIGN KEY (organization_id, actor_id) REFERENCES campus.users (organization_id, id)
);
CREATE INDEX audit_time ON campus.audit_events (organization_id, occurred_at DESC, id);
CREATE INDEX audit_object ON campus.audit_events (organization_id, object_type, object_id, occurred_at DESC);

CREATE TABLE campus.outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES campus.organizations,
  producer_key text NOT NULL,
  event_type text NOT NULL,
  office text NOT NULL CHECK (office IN ('system','admissions','accounts')),
  campus_id uuid,
  department_id uuid,
  actor_id uuid NOT NULL,
  object_id uuid NOT NULL,
  request_id uuid NOT NULL,
  dispatched_at timestamptz,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, producer_key),
  FOREIGN KEY (organization_id, actor_id) REFERENCES campus.users (organization_id, id),
  FOREIGN KEY (organization_id, campus_id) REFERENCES campus.campuses (organization_id, id),
  FOREIGN KEY (organization_id, campus_id, department_id) REFERENCES campus.departments (organization_id, campus_id, id),
  CHECK ((office = 'system') = (campus_id IS NULL AND department_id IS NULL)),
  CHECK (office = 'system' OR (campus_id IS NOT NULL AND department_id IS NOT NULL))
);
CREATE INDEX outbox_pending ON campus.outbox (organization_id, id) WHERE dispatched_at IS NULL;

CREATE TABLE campus.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  event_id uuid NOT NULL,
  integration text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','retry','succeeded','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_retries integer NOT NULL DEFAULT 2 CHECK (max_retries >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  lease_token uuid,
  last_error text,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, event_id),
  FOREIGN KEY (organization_id, event_id) REFERENCES campus.outbox (organization_id, id),
  CHECK ((status = 'running') = (lease_until IS NOT NULL AND lease_token IS NOT NULL))
);
CREATE INDEX jobs_ready ON campus.jobs (organization_id, available_at, id) WHERE status IN ('queued','retry');
CREATE INDEX jobs_leased ON campus.jobs (organization_id, lease_until, id) WHERE status = 'running';

CREATE TABLE campus.office_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  job_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  recovery text NOT NULL,
  UNIQUE (organization_id, job_id),
  FOREIGN KEY (organization_id, job_id) REFERENCES campus.jobs (organization_id, id)
);

CREATE TABLE campus.worker_health (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  last_seen timestamptz NOT NULL
);

CREATE TABLE campus.idempotency_results (
  organization_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  key text NOT NULL,
  body_hash bytea NOT NULL,
  response jsonb,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id, actor_id, action, key),
  FOREIGN KEY (organization_id, actor_id) REFERENCES campus.users (organization_id, id)
);
CREATE INDEX idempotency_expiry ON campus.idempotency_results (organization_id, expires_at);

-- Common business metadata and composite actor references, including bootstrap actors.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'organizations','campuses','departments','users','role_grants','office_records','approvals',
    'private_files','outbox','jobs','office_alerts'
  ] LOOP
    EXECUTE format('ALTER TABLE campus.%I
      ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      ADD COLUMN created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      ADD COLUMN updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      ADD COLUMN created_by uuid NOT NULL,
      ADD COLUMN updated_by uuid NOT NULL,
      ADD FOREIGN KEY (organization_id, created_by) REFERENCES campus.users (organization_id, id) DEFERRABLE INITIALLY DEFERRED,
      ADD FOREIGN KEY (organization_id, updated_by) REFERENCES campus.users (organization_id, id) DEFERRABLE INITIALLY DEFERRED', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'organizations','campuses','departments','users','role_grants','sessions','invitations','login_attempts',
    'request_limits','office_records','approvals','private_files','file_staging','audit_events','outbox','jobs',
    'office_alerts','idempotency_results'
  ] LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I
      USING (organization_id = campus.organization_id()) WITH CHECK (organization_id = campus.organization_id())', t);
  END LOOP;
END $$;

REVOKE ALL ON SCHEMA campus FROM PUBLIC;
REVOKE ALL ON FUNCTION campus.organization_id() FROM PUBLIC;
GRANT USAGE ON SCHEMA campus TO campus_runtime;
GRANT EXECUTE ON FUNCTION campus.organization_id() TO campus_runtime;
GRANT SELECT ON campus.tenant_directory, campus.organizations, campus.campuses, campus.departments TO campus_runtime;
GRANT SELECT, INSERT, UPDATE ON campus.users, campus.office_records, campus.approvals,
  campus.private_files, campus.outbox, campus.jobs, campus.office_alerts, campus.worker_health TO campus_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON campus.role_grants TO campus_runtime;
GRANT SELECT, INSERT, DELETE ON campus.sessions, campus.invitations, campus.file_staging TO campus_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON campus.login_attempts, campus.request_limits, campus.idempotency_results, campus.public_rate_limits TO campus_runtime;
GRANT SELECT, INSERT ON campus.audit_events TO campus_runtime;
