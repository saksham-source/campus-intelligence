CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA campus;

CREATE TABLE campus.campus_operations_settings (
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  cleaning_minutes int NOT NULL DEFAULT 15 CHECK (cleaning_minutes BETWEEN 0 AND 120),
  direct_capacity int NOT NULL DEFAULT 60 CHECK (direct_capacity BETWEEN 1 AND 1000),
  emergency_contact text NOT NULL DEFAULT '',
  working_start int NOT NULL DEFAULT 540,
  working_end int NOT NULL DEFAULT 1020,
  targets jsonb NOT NULL DEFAULT '{"critical":[15,240],"high":[60,480],"normal":[240,1440],"low":[480,4800]}',
  critical_terms text[] NOT NULL DEFAULT ARRAY['spark','smoke','gas','water near wiring'],
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (organization_id,campus_id),
  FOREIGN KEY (organization_id,campus_id) REFERENCES campus.campuses (organization_id,id),
  CHECK (working_start >= 0 AND working_end <= 1440 AND working_end > working_start),
  CHECK (jsonb_typeof(targets)='object')
);
CREATE TABLE campus.room_bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  room_id uuid NOT NULL,
  requester_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  buffer_minutes int NOT NULL CHECK (buffer_minutes BETWEEN 0 AND 120),
  blocked_until timestamptz NOT NULL,
  attendees int NOT NULL CHECK (attendees > 0),
  equipment text[] NOT NULL DEFAULT '{}',
  purpose text NOT NULL CHECK (char_length(purpose) BETWEEN 5 AND 200),
  status text NOT NULL CHECK (status IN ('pending','confirmed','at_risk','cancelled','declined')),
  risk_cause text,
  replacement jsonb,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id,campus_id,room_id) REFERENCES campus.rooms (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,requester_id) REFERENCES campus.users (organization_id,id),
  CHECK (ends_at>starts_at AND ends_at<=starts_at+interval '12 hours'),
  CHECK (blocked_until=ends_at+make_interval(mins=>buffer_minutes)),
  CHECK ((status='at_risk')=(risk_cause IS NOT NULL)),
  CHECK (replacement IS NULL OR status='at_risk'),
  UNIQUE (organization_id,id),
  EXCLUDE USING gist (organization_id WITH =,room_id WITH =,tstzrange(starts_at,blocked_until,'[)') WITH &&)
    WHERE (status IN ('pending','confirmed'))
);
CREATE INDEX room_bookings_campus_time ON campus.room_bookings (organization_id,campus_id,starts_at);
CREATE TABLE campus.room_booking_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL,
  booking_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id,booking_id) REFERENCES campus.room_bookings (organization_id,id),
  FOREIGN KEY (organization_id,actor_id) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX booking_event_history ON campus.room_booking_events (organization_id,booking_id,id);

CREATE TABLE campus.service_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  room_id uuid NOT NULL,
  requester_id uuid NOT NULL,
  technician_id uuid,
  category text NOT NULL CHECK (category IN ('electrical','water','equipment','furniture','cleaning','other')),
  description text NOT NULL CHECK (char_length(description) BETWEEN 10 AND 2000),
  priority text NOT NULL CHECK (priority IN ('critical','high','normal','low')),
  status text NOT NULL CHECK (status IN ('received','assigned','waiting','in_progress','resolved','closed','reopened')),
  response_due_at timestamptz NOT NULL,
  resolution_due_at timestamptz NOT NULL,
  first_response_at timestamptz,
  resolved_at timestamptz,
  escalated_at timestamptz,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id,campus_id,room_id) REFERENCES campus.rooms (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,requester_id) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,technician_id) REFERENCES campus.users (organization_id,id),
  UNIQUE (organization_id,id)
);
CREATE INDEX service_request_duplicates ON campus.service_requests (organization_id,room_id,category,status);
CREATE INDEX service_request_overdue ON campus.service_requests (organization_id,resolution_due_at)
  WHERE status NOT IN ('resolved','closed') AND escalated_at IS NULL;
CREATE TABLE campus.service_request_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  note text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id,request_id) REFERENCES campus.service_requests (organization_id,id),
  FOREIGN KEY (organization_id,actor_id) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX service_request_history ON campus.service_request_events (organization_id,request_id,id);
CREATE TABLE campus.service_request_followers (
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  user_id uuid NOT NULL,
  PRIMARY KEY (organization_id,request_id,user_id),
  FOREIGN KEY (organization_id,request_id) REFERENCES campus.service_requests (organization_id,id),
  FOREIGN KEY (organization_id,user_id) REFERENCES campus.users (organization_id,id)
);

ALTER TABLE campus.private_files DROP CONSTRAINT private_files_check;
ALTER TABLE campus.private_files ADD COLUMN service_request_id uuid,
  ADD FOREIGN KEY (organization_id,service_request_id) REFERENCES campus.service_requests (organization_id,id),
  ADD CHECK (num_nonnulls(record_id,application_id,service_request_id)=1);
CREATE UNIQUE INDEX service_request_one_photo ON campus.private_files (organization_id,service_request_id)
  WHERE service_request_id IS NOT NULL AND status<>'deleted';
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['campus_operations_settings','room_bookings','room_booking_events','service_requests',
    'service_request_events','service_request_followers']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id()) WITH CHECK (organization_id=campus.organization_id())',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON campus.%I TO campus_runtime',table_name);
  END LOOP;
END $$;
GRANT UPDATE ON campus.campus_operations_settings,campus.room_bookings,campus.service_requests TO campus_runtime;
