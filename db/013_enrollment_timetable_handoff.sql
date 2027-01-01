CREATE TABLE campus.enrollment_timetable_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  application_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('clear','conflict')),
  finding text NOT NULL CHECK (char_length(finding) BETWEEN 5 AND 500),
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id,application_id) REFERENCES campus.applications (organization_id,id),
  FOREIGN KEY (organization_id,recorded_by) REFERENCES campus.users (organization_id,id)
);
CREATE INDEX enrollment_timetable_findings_recent ON campus.enrollment_timetable_findings
  (organization_id,application_id,recorded_at DESC,id DESC);
ALTER TABLE campus.enrollment_timetable_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE campus.enrollment_timetable_findings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON campus.enrollment_timetable_findings USING (organization_id=campus.organization_id())
  WITH CHECK (organization_id=campus.organization_id());
GRANT SELECT,INSERT ON campus.enrollment_timetable_findings TO campus_runtime;
