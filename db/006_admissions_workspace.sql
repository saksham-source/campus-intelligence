CREATE FUNCTION campus.admissions_stage(status text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN status='draft' THEN 'new'
    WHEN status IN ('submitted','in_review') THEN 'documents'
    WHEN status IN ('eligible','not_eligible') THEN 'review'
    WHEN status IN ('offered','accepted') THEN 'offered'
    WHEN status='enrolled' THEN 'enrolled'
    ELSE 'closed'
  END
$$;

ALTER TABLE campus.applications ADD COLUMN stage_entered_at timestamptz,
  ADD COLUMN stage text GENERATED ALWAYS AS (campus.admissions_stage(status)) STORED;

CREATE TABLE campus.admissions_stage_events (
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  stage text NOT NULL CHECK (stage IN ('new','documents','review','offered','enrolled','closed')),
  entered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,application_id,stage),
  FOREIGN KEY (organization_id,application_id) REFERENCES campus.applications (organization_id,id)
);
CREATE INDEX admissions_work_queue ON campus.applications (organization_id,stage,stage_entered_at,id);
ALTER TABLE campus.admissions_stage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE campus.admissions_stage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON campus.admissions_stage_events
  USING (organization_id=campus.organization_id()) WITH CHECK (organization_id=campus.organization_id());
GRANT SELECT,INSERT ON campus.admissions_stage_events TO campus_runtime;

CREATE FUNCTION campus.record_admissions_stage() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_WHEN='BEFORE' THEN
    IF TG_OP='INSERT' THEN
      NEW.stage_entered_at := coalesce(NEW.stage_entered_at,NEW.created_at);
    ELSIF campus.admissions_stage(OLD.status) IS DISTINCT FROM campus.admissions_stage(NEW.status) THEN
      NEW.stage_entered_at := clock_timestamp();
    END IF;
    RETURN NEW;
  END IF;
  INSERT INTO campus.admissions_stage_events (organization_id,application_id,stage,entered_at)
  VALUES (NEW.organization_id,NEW.id,NEW.stage,coalesce(NEW.stage_entered_at,NEW.updated_at))
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

CREATE TRIGGER admissions_stage_entered BEFORE INSERT OR UPDATE OF status ON campus.applications
  FOR EACH ROW EXECUTE FUNCTION campus.record_admissions_stage();
CREATE TRIGGER admissions_stage_evidence AFTER INSERT OR UPDATE OF status ON campus.applications
  FOR EACH ROW EXECUTE FUNCTION campus.record_admissions_stage();

-- Earlier stages can be recovered only where the current state proves they were reached.
DO $$
DECLARE tenant uuid;
BEGIN
  FOR tenant IN SELECT id FROM campus.tenant_directory LOOP
    PERFORM set_config('campus.organization_id',tenant::text,true);
    UPDATE campus.applications SET stage_entered_at=CASE WHEN status='draft' THEN created_at ELSE updated_at END;
    INSERT INTO campus.admissions_stage_events (organization_id,application_id,stage,entered_at)
    SELECT a.organization_id,a.id,s.stage,CASE WHEN s.stage='new' THEN a.created_at ELSE a.stage_entered_at END
      FROM campus.applications a CROSS JOIN LATERAL unnest(CASE a.stage
        WHEN 'new' THEN ARRAY['new']
        WHEN 'documents' THEN ARRAY['new','documents']
        WHEN 'review' THEN ARRAY['new','documents','review']
        WHEN 'offered' THEN ARRAY['new','documents','review','offered']
        WHEN 'enrolled' THEN ARRAY['new','documents','review','offered','enrolled']
        ELSE ARRAY['new','closed'] END) s(stage);
  END LOOP;
  PERFORM set_config('campus.organization_id','',true);
END $$;
ALTER TABLE campus.applications ALTER COLUMN stage_entered_at SET NOT NULL;

CREATE TABLE campus.ai_daily_usage (
  organization_id uuid NOT NULL REFERENCES campus.organizations(id),
  used_on date NOT NULL,
  reserved_paise bigint NOT NULL CHECK (reserved_paise>=0),
  PRIMARY KEY (organization_id,used_on)
);

ALTER TABLE campus.application_documents ADD UNIQUE (organization_id,id);

CREATE TABLE campus.ai_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  request_id uuid NOT NULL,
  task text NOT NULL CHECK (task='read_document'),
  model text NOT NULL,
  prompt_version text NOT NULL,
  approval_ref text NOT NULL,
  latency_ms int NOT NULL CHECK (latency_ms>=0),
  input_tokens int,
  output_tokens int,
  cost_paise int,
  validation text NOT NULL CHECK (validation IN ('valid','invalid','unavailable','budget')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id,id),
  FOREIGN KEY (organization_id,document_id) REFERENCES campus.application_documents(organization_id,id),
  FOREIGN KEY (organization_id,actor_id) REFERENCES campus.users(organization_id,id)
);
ALTER TABLE campus.application_documents ADD COLUMN suggestion_call_id uuid,
  ADD FOREIGN KEY (organization_id,suggestion_call_id) REFERENCES campus.ai_calls(organization_id,id);

CREATE TABLE campus.official_document_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  document_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  provider text NOT NULL,
  approval_ref text NOT NULL,
  demo boolean NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('match','mismatch','inconclusive','unavailable')),
  evidence_ref text,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id,id),
  FOREIGN KEY (organization_id,document_id) REFERENCES campus.application_documents(organization_id,id),
  FOREIGN KEY (organization_id,actor_id) REFERENCES campus.users(organization_id,id)
);
CREATE INDEX official_checks_document ON campus.official_document_checks (organization_id,document_id,checked_at DESC);
CREATE TABLE campus.official_check_reviews (
  organization_id uuid NOT NULL,
  check_id uuid NOT NULL,
  reviewer_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('acknowledged','manual_review')),
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,check_id),
  FOREIGN KEY (organization_id,check_id) REFERENCES campus.official_document_checks(organization_id,id),
  FOREIGN KEY (organization_id,reviewer_id) REFERENCES campus.users(organization_id,id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_daily_usage','ai_calls','official_document_checks','official_check_reviews'] LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id())
      WITH CHECK (organization_id=campus.organization_id())',t);
    EXECUTE format('GRANT SELECT,INSERT ON campus.%I TO campus_runtime',t);
  END LOOP;
END $$;
GRANT UPDATE ON campus.ai_daily_usage TO campus_runtime;
