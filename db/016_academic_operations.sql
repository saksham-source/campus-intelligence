ALTER TABLE campus.rooms DROP CONSTRAINT rooms_kind_check;
ALTER TABLE campus.rooms ADD CHECK (kind IN ('classroom','lab','hall'));
ALTER TABLE campus.rooms ADD COLUMN equipment text[] NOT NULL DEFAULT '{}',
  ADD COLUMN active boolean NOT NULL DEFAULT true,
  ADD COLUMN bookable boolean NOT NULL DEFAULT true,
  ADD COLUMN location text;
ALTER TABLE campus.rooms ADD UNIQUE (organization_id,campus_id,id);
ALTER TABLE campus.sections ADD UNIQUE (organization_id,campus_id,department_id,id);
ALTER TABLE campus.courses ADD UNIQUE (organization_id,campus_id,department_id,id);
ALTER TABLE campus.courses ADD COLUMN meeting_minutes integer NOT NULL DEFAULT 60 CHECK (meeting_minutes BETWEEN 1 AND 720),
  ADD COLUMN weekly_minutes integer NOT NULL DEFAULT 60 CHECK (weekly_minutes BETWEEN meeting_minutes AND 2400),
  ADD COLUMN room_kind text NOT NULL DEFAULT 'classroom' CHECK (room_kind IN ('classroom','lab','hall')),
  ADD COLUMN equipment text[] NOT NULL DEFAULT '{}';

CREATE TABLE campus.academic_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  name text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK (ends_on >= starts_on),
  input_revision int NOT NULL DEFAULT 1,
  FOREIGN KEY (organization_id,campus_id) REFERENCES campus.campuses (organization_id,id),
  UNIQUE (organization_id,campus_id,name),
  UNIQUE (organization_id,campus_id,id),
  UNIQUE (organization_id,id)
);
CREATE TABLE campus.academic_slots (
  organization_id uuid NOT NULL,
  term_id uuid NOT NULL,
  weekday smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_minute integer NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  end_minute integer NOT NULL CHECK (end_minute > start_minute AND end_minute <= 1440),
  PRIMARY KEY (organization_id,term_id,weekday,start_minute),
  FOREIGN KEY (organization_id,term_id) REFERENCES campus.academic_terms (organization_id,id)
);
CREATE TABLE campus.teacher_workloads (
  organization_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  active boolean NOT NULL DEFAULT true,
  weekly_limit_minutes int NOT NULL CHECK (weekly_limit_minutes BETWEEN 60 AND 2400),
  duties_minutes int NOT NULL DEFAULT 0 CHECK (duties_minutes BETWEEN 0 AND 1200),
  PRIMARY KEY (organization_id,teacher_id),
  FOREIGN KEY (organization_id,teacher_id) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,campus_id) REFERENCES campus.campuses (organization_id,id)
);
CREATE TABLE campus.teacher_qualifications (
  organization_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  course_id uuid NOT NULL,
  approved_by uuid NOT NULL,
  PRIMARY KEY (organization_id,teacher_id,course_id),
  FOREIGN KEY (organization_id,teacher_id) REFERENCES campus.teacher_workloads (organization_id,teacher_id),
  FOREIGN KEY (organization_id,approved_by) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id,course_id)
    REFERENCES campus.courses (organization_id,campus_id,department_id,id)
);
CREATE TABLE campus.teacher_time_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  term_id uuid NOT NULL,
  weekday smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_minute int NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  end_minute int NOT NULL CHECK (end_minute > start_minute AND end_minute <= 1440),
  absence_category text CHECK (absence_category IN ('leave','teaching','administrative','other')),
  preference_weight smallint CHECK (preference_weight BETWEEN 1 AND 5),
  CHECK ((absence_category IS NULL) <> (preference_weight IS NULL)),
  FOREIGN KEY (organization_id,teacher_id) REFERENCES campus.teacher_workloads (organization_id,teacher_id),
  FOREIGN KEY (organization_id,term_id) REFERENCES campus.academic_terms (organization_id,id),
  UNIQUE NULLS NOT DISTINCT (organization_id,teacher_id,term_id,weekday,start_minute,end_minute,absence_category,preference_weight)
);
CREATE TABLE campus.academic_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  term_id uuid NOT NULL,
  section_id uuid NOT NULL,
  name text NOT NULL,
  FOREIGN KEY (organization_id,campus_id,term_id) REFERENCES campus.academic_terms (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id,section_id)
    REFERENCES campus.sections (organization_id,campus_id,department_id,id),
  UNIQUE (organization_id,term_id,section_id,name),
  UNIQUE (organization_id,term_id,section_id,id)
);
CREATE TABLE campus.academic_group_members (
  organization_id uuid NOT NULL,
  term_id uuid NOT NULL,
  section_id uuid NOT NULL,
  group_id uuid NOT NULL,
  student_id uuid NOT NULL,
  PRIMARY KEY (organization_id,term_id,section_id,student_id),
  FOREIGN KEY (organization_id,term_id,section_id,group_id)
    REFERENCES campus.academic_groups (organization_id,term_id,section_id,id),
  FOREIGN KEY (organization_id,student_id) REFERENCES campus.students (organization_id,id)
);
-- Imported/seeded rosters supplement the admissions roster. Both use student identities.
CREATE TABLE campus.academic_roster_members (
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  section_id uuid NOT NULL,
  student_id uuid NOT NULL,
  PRIMARY KEY (organization_id,section_id,student_id),
  FOREIGN KEY (organization_id,campus_id,department_id,section_id)
    REFERENCES campus.sections (organization_id,campus_id,department_id,id),
  FOREIGN KEY (organization_id,student_id) REFERENCES campus.students (organization_id,id)
);
CREATE VIEW campus.academic_roster WITH (security_invoker=true) AS
SELECT organization_id,section_id,student_id FROM campus.section_enrollments
UNION
SELECT organization_id,section_id,student_id FROM campus.academic_roster_members;

CREATE TABLE campus.academic_offerings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  term_id uuid NOT NULL,
  section_id uuid NOT NULL,
  group_id uuid,
  course_id uuid NOT NULL,
  parent_id uuid,
  enabled boolean NOT NULL DEFAULT true,
  FOREIGN KEY (organization_id,campus_id,term_id) REFERENCES campus.academic_terms (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id,section_id)
    REFERENCES campus.sections (organization_id,campus_id,department_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id,course_id)
    REFERENCES campus.courses (organization_id,campus_id,department_id,id),
  FOREIGN KEY (organization_id,term_id,section_id,group_id)
    REFERENCES campus.academic_groups (organization_id,term_id,section_id,id),
  FOREIGN KEY (organization_id,term_id,section_id,course_id,parent_id)
    REFERENCES campus.academic_offerings (organization_id,term_id,section_id,course_id,id),
  CHECK (parent_id IS NULL OR group_id IS NOT NULL),
  UNIQUE NULLS NOT DISTINCT (organization_id,term_id,section_id,course_id,group_id),
  UNIQUE (organization_id,term_id,section_id,course_id,id),
  UNIQUE (organization_id,id)
);
CREATE TABLE campus.academic_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  UNIQUE (organization_id,offering_id),
  FOREIGN KEY (organization_id,offering_id) REFERENCES campus.academic_offerings (organization_id,id),
  FOREIGN KEY (organization_id,teacher_id) REFERENCES campus.teacher_workloads (organization_id,teacher_id),
  FOREIGN KEY (organization_id,approved_by) REFERENCES campus.users (organization_id,id)
);
CREATE TABLE campus.workload_policy_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  teacher_id uuid,
  limit_minutes int CHECK (limit_minutes BETWEEN 60 AND 2400),
  lab_hour_percent int CHECK (lab_hour_percent BETWEEN 1 AND 500),
  effective_on date NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 5 AND 500),
  requested_by uuid NOT NULL,
  approved_by uuid,
  approved_at timestamptz,
  CHECK ((teacher_id IS NOT NULL AND limit_minutes IS NOT NULL AND lab_hour_percent IS NULL) OR
    (teacher_id IS NULL AND lab_hour_percent IS NOT NULL AND limit_minutes IS NULL)),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL) AND approved_by IS DISTINCT FROM requested_by),
  FOREIGN KEY (organization_id,campus_id) REFERENCES campus.campuses (organization_id,id),
  FOREIGN KEY (organization_id,teacher_id) REFERENCES campus.teacher_workloads (organization_id,teacher_id),
  FOREIGN KEY (organization_id,requested_by) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,approved_by) REFERENCES campus.users (organization_id,id)
);
CREATE UNIQUE INDEX workload_effective_policy ON campus.workload_policy_changes
  (organization_id,campus_id,teacher_id,effective_on) NULLS NOT DISTINCT WHERE approved_at IS NOT NULL;

CREATE TABLE campus.workload_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK (ends_on >= starts_on),
  approved_minutes int NOT NULL CHECK (approved_minutes BETWEEN 60 AND 4800),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 5 AND 500),
  requested_by uuid NOT NULL,
  reviewed_by uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
  CHECK ((reviewed_by IS NULL) = (status='pending')),
  FOREIGN KEY (organization_id,offering_id) REFERENCES campus.academic_offerings (organization_id,id),
  FOREIGN KEY (organization_id,teacher_id) REFERENCES campus.teacher_workloads (organization_id,teacher_id),
  FOREIGN KEY (organization_id,requested_by) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,reviewed_by) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX workload_active_exceptions ON campus.workload_exceptions (organization_id,teacher_id,ends_on) WHERE status='approved';

CREATE TABLE campus.timetable_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  term_id uuid NOT NULL,
  number int NOT NULL CHECK (number > 0),
  version int NOT NULL DEFAULT 1,
  status text NOT NULL CHECK (status IN ('draft','submitted','approved','published','superseded')),
  meetings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(meetings)='array'),
  unplaced jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(unplaced)='array'),
  base_id uuid,
  source_job uuid,
  requester_id uuid,
  approver_id uuid,
  published_at timestamptz,
  published_view jsonb,
  checked_input_revision int,
  FOREIGN KEY (organization_id,campus_id,term_id) REFERENCES campus.academic_terms (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,campus_id,department_id) REFERENCES campus.departments (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,term_id,department_id,base_id) REFERENCES campus.timetable_versions (organization_id,term_id,department_id,id),
  FOREIGN KEY (organization_id,requester_id) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,approver_id) REFERENCES campus.users (organization_id,id),
  UNIQUE (organization_id,term_id,department_id,id),
  UNIQUE (organization_id,term_id,department_id,number),
  UNIQUE (organization_id,source_job),
  UNIQUE (organization_id,id)
);
CREATE UNIQUE INDEX timetable_current_publication ON campus.timetable_versions
  (organization_id,term_id,department_id) WHERE status='published';
CREATE TABLE campus.timetable_occupied_slots (
  organization_id uuid NOT NULL,
  timetable_id uuid NOT NULL,
  weekday smallint NOT NULL,
  start_minute int NOT NULL,
  resource_kind text NOT NULL CHECK (resource_kind IN ('teacher','room','section','group')),
  resource_id uuid NOT NULL,
  PRIMARY KEY (organization_id,timetable_id,weekday,start_minute,resource_kind,resource_id),
  FOREIGN KEY (organization_id,timetable_id) REFERENCES campus.timetable_versions (organization_id,id)
);
CREATE TABLE campus.timetable_findings (
  organization_id uuid NOT NULL,
  timetable_id uuid NOT NULL,
  finding_id text NOT NULL,
  finding jsonb NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  PRIMARY KEY (organization_id,timetable_id,finding_id),
  FOREIGN KEY (organization_id,timetable_id) REFERENCES campus.timetable_versions (organization_id,id)
);
CREATE TABLE campus.timetable_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  timetable_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','stopping','stopped','complete','partial','failed')),
  progress int NOT NULL DEFAULT 0,
  total int NOT NULL CHECK (total >= 0),
  input jsonb NOT NULL,
  options jsonb NOT NULL,
  result jsonb,
  FOREIGN KEY (organization_id,timetable_id) REFERENCES campus.timetable_versions (organization_id,id)
);
CREATE TABLE campus.timetable_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  timetable_id uuid NOT NULL,
  meeting_id text NOT NULL,
  occurs_on date NOT NULL,
  replacement_teacher_id uuid,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 5 AND 500),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id,timetable_id) REFERENCES campus.timetable_versions (organization_id,id),
  FOREIGN KEY (organization_id,replacement_teacher_id) REFERENCES campus.teacher_workloads (organization_id,teacher_id),
  FOREIGN KEY (organization_id,recorded_by) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX timetable_actual_changes ON campus.timetable_changes
  (organization_id,timetable_id,occurs_on,meeting_id,recorded_at DESC);
CREATE TABLE campus.teacher_review_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  department_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('data_error','change')),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 5 AND 500),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id,teacher_id) REFERENCES campus.teacher_workloads (organization_id,teacher_id),
  FOREIGN KEY (organization_id,campus_id,department_id) REFERENCES campus.departments (organization_id,campus_id,id)
);
CREATE TABLE campus.timetable_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  timetable_id uuid NOT NULL,
  student_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('enrollment','publication')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id,timetable_id,student_id),
  FOREIGN KEY (organization_id,timetable_id) REFERENCES campus.timetable_versions (organization_id,id),
  FOREIGN KEY (organization_id,student_id) REFERENCES campus.students (organization_id,id)
);
CREATE TABLE campus.timetable_enrollment_receipts (
  organization_id uuid NOT NULL,
  source_event_id uuid NOT NULL,
  PRIMARY KEY (organization_id,source_event_id)
);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['academic_terms','academic_slots','teacher_workloads','teacher_qualifications',
    'teacher_time_rules','academic_groups','academic_group_members','academic_roster_members','academic_offerings',
    'academic_assignments','workload_policy_changes','workload_exceptions','timetable_versions','timetable_occupied_slots',
    'timetable_findings','timetable_runs','timetable_changes','teacher_review_requests','timetable_notices','timetable_enrollment_receipts']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id()) WITH CHECK (organization_id=campus.organization_id())',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON campus.%I TO campus_runtime',table_name);
  END LOOP;
END $$;
GRANT SELECT ON campus.academic_roster TO campus_runtime;
GRANT UPDATE ON campus.academic_terms,campus.teacher_workloads,campus.academic_offerings,campus.academic_assignments,
  campus.workload_policy_changes,campus.workload_exceptions,campus.timetable_versions,campus.timetable_findings,
  campus.timetable_runs,campus.teacher_review_requests TO campus_runtime;
GRANT DELETE ON campus.teacher_time_rules,campus.teacher_qualifications,campus.academic_group_members TO campus_runtime;

ALTER TABLE campus.outbox DROP CONSTRAINT outbox_office_check;
ALTER TABLE campus.outbox ADD CHECK (office IN ('system','admissions','accounts','timetable'));
