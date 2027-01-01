CREATE TABLE campus.academic_term_rooms (
  organization_id uuid NOT NULL,
  campus_id uuid NOT NULL,
  term_id uuid NOT NULL,
  room_id uuid NOT NULL,
  PRIMARY KEY (organization_id,term_id,room_id),
  FOREIGN KEY (organization_id,campus_id,term_id) REFERENCES campus.academic_terms (organization_id,campus_id,id),
  FOREIGN KEY (organization_id,campus_id,room_id) REFERENCES campus.rooms (organization_id,campus_id,id)
);
ALTER TABLE campus.academic_term_rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE campus.academic_term_rooms FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON campus.academic_term_rooms USING (organization_id=campus.organization_id())
  WITH CHECK (organization_id=campus.organization_id());
GRANT SELECT ON campus.academic_term_rooms TO campus_runtime;
