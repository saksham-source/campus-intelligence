ALTER TABLE campus.approvals DROP CONSTRAINT approvals_status_check;
ALTER TABLE campus.approvals ADD CHECK (status IN ('pending','approved','rejected','withdrawn'));
