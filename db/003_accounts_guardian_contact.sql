ALTER TABLE campus.office_records
  DROP CONSTRAINT office_records_check,
  ADD CONSTRAINT office_records_admissions_identity
    CHECK (office = 'admissions' OR identity_digits IS NULL);
