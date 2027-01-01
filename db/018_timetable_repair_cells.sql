CREATE TABLE campus.timetable_repair_cells (
  organization_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  room_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  weekday int NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_minute int NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  PRIMARY KEY (organization_id,offering_id),
  FOREIGN KEY (organization_id,offering_id) REFERENCES campus.academic_offerings (organization_id,id),
  FOREIGN KEY (organization_id,campus_id,room_id) REFERENCES campus.rooms (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,teacher_id) REFERENCES campus.teacher_workloads (organization_id,teacher_id)
);
ALTER TABLE campus.timetable_repair_cells ENABLE ROW LEVEL SECURITY;
ALTER TABLE campus.timetable_repair_cells FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON campus.timetable_repair_cells USING (organization_id=campus.organization_id())
  WITH CHECK (organization_id=campus.organization_id());
GRANT SELECT ON campus.timetable_repair_cells TO campus_runtime;
