ALTER TABLE campus.academic_slots ADD CONSTRAINT academic_slots_no_overlap
  EXCLUDE USING gist (
    organization_id WITH =,
    term_id WITH =,
    weekday WITH =,
    int4range(start_minute,end_minute,'[)') WITH &&
  );

CREATE INDEX timetable_active_meeting_resources ON campus.timetable_versions
  USING gin (meetings jsonb_path_ops)
  WHERE status IN ('published','draft','submitted','approved');
