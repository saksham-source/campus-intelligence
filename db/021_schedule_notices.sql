CREATE TABLE campus.schedule_guardian_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  student_id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  verified_at timestamptz,
  verified_by uuid,
  suspended_at timestamptz,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,student_id,guardian_id),
  CHECK ((verified_at IS NULL) = (verified_by IS NULL)),
  FOREIGN KEY (organization_id,student_id) REFERENCES campus.students (organization_id,id),
  FOREIGN KEY (organization_id,guardian_id) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,verified_by) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX schedule_guardian_account ON campus.schedule_guardian_links (organization_id,guardian_id);

-- Each row is a decision for the timetable topic and the authenticated portal channel.
CREATE TABLE campus.schedule_guardian_consents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL,
  link_id uuid NOT NULL,
  granted boolean NOT NULL,
  privacy_version text NOT NULL,
  actor_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id,link_id,id),
  FOREIGN KEY (organization_id,link_id) REFERENCES campus.schedule_guardian_links (organization_id,id),
  FOREIGN KEY (organization_id,actor_id) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX schedule_guardian_current ON campus.schedule_guardian_consents (organization_id,link_id,id DESC);

CREATE TABLE campus.schedule_notice_batches (
  organization_id uuid NOT NULL,
  source_event_id uuid NOT NULL,
  timetable_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('enrollment','publication')),
  teacher_ids uuid[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (organization_id,source_event_id),
  UNIQUE (organization_id,source_event_id,timetable_id),
  FOREIGN KEY (organization_id,source_event_id) REFERENCES campus.outbox (organization_id,id),
  FOREIGN KEY (organization_id,timetable_id) REFERENCES campus.timetable_versions (organization_id,id)
);
CREATE INDEX schedule_batches_teacher ON campus.schedule_notice_batches USING gin (teacher_ids);

CREATE TABLE campus.schedule_notice_previews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  source_event_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  template_version text NOT NULL,
  recipients jsonb NOT NULL CHECK (jsonb_typeof(recipients)='array'),
  UNIQUE (organization_id,id,source_event_id),
  FOREIGN KEY (organization_id,source_event_id) REFERENCES campus.schedule_notice_batches (organization_id,source_event_id),
  FOREIGN KEY (organization_id,created_by) REFERENCES campus.users (organization_id,id)
);

CREATE TABLE campus.schedule_notice_sends (
  organization_id uuid NOT NULL,
  source_event_id uuid NOT NULL,
  preview_id uuid NOT NULL,
  delivery_event_id uuid NOT NULL,
  PRIMARY KEY (organization_id,source_event_id),
  UNIQUE (organization_id,delivery_event_id),
  FOREIGN KEY (organization_id,preview_id,source_event_id)
    REFERENCES campus.schedule_notice_previews (organization_id,id,source_event_id),
  FOREIGN KEY (organization_id,delivery_event_id) REFERENCES campus.outbox (organization_id,id)
);

CREATE TABLE campus.schedule_guardian_deliveries (
  organization_id uuid NOT NULL,
  source_event_id uuid NOT NULL,
  timetable_id uuid NOT NULL,
  link_id uuid NOT NULL,
  consent_id bigint NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('delivered','skipped_consent','skipped_schedule')),
  template_version text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,source_event_id,link_id),
  FOREIGN KEY (organization_id,source_event_id,timetable_id)
    REFERENCES campus.schedule_notice_batches (organization_id,source_event_id,timetable_id),
  FOREIGN KEY (organization_id,link_id,consent_id) REFERENCES campus.schedule_guardian_consents (organization_id,link_id,id)
);
CREATE UNIQUE INDEX schedule_guardian_one_delivery ON campus.schedule_guardian_deliveries
  (organization_id,timetable_id,link_id) WHERE outcome='delivered';
CREATE INDEX schedule_guardian_inbox ON campus.schedule_guardian_deliveries
  (organization_id,link_id,recorded_at DESC) WHERE outcome='delivered';

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['schedule_guardian_links','schedule_guardian_consents','schedule_notice_batches',
    'schedule_notice_previews','schedule_notice_sends','schedule_guardian_deliveries']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id()) WITH CHECK (organization_id=campus.organization_id())',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON campus.%I TO campus_runtime',table_name);
  END LOOP;
END $$;
GRANT UPDATE (verified_at,verified_by,suspended_at) ON campus.schedule_guardian_links TO campus_runtime;
GRANT USAGE ON SEQUENCE campus.schedule_guardian_consents_id_seq TO campus_runtime;

-- Before this migration the two source event handlers did not prepare guardian batches.
DO $$
DECLARE tenant uuid;
BEGIN
  FOR tenant IN SELECT id FROM campus.tenant_directory LOOP
    PERFORM set_config('campus.organization_id',tenant::text,true);
    INSERT INTO campus.schedule_notice_batches (organization_id,source_event_id,timetable_id,kind,teacher_ids)
    SELECT o.organization_id,o.id,v.id,CASE o.event_type WHEN 'timetable_published' THEN 'publication' ELSE 'enrollment' END,
      ARRAY(SELECT jsonb_array_elements_text(coalesce(o.payload->'affected_teacher_ids','[]'::jsonb))::uuid)
    FROM campus.outbox o JOIN campus.timetable_versions v ON (v.organization_id,v.id)=(o.organization_id,o.object_id)
    WHERE o.organization_id=tenant AND o.event_type IN ('timetable_published','timetable_notice_ready') AND v.status='published';
  END LOOP;
  PERFORM set_config('campus.organization_id','',true);
END $$;
