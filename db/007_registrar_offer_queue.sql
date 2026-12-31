ALTER TABLE campus.applications ADD COLUMN offer_approver_id uuid,
  ADD FOREIGN KEY (organization_id,offer_approver_id) REFERENCES campus.users (organization_id,id),
  ADD CHECK (offer_approver_id IS NULL OR offer_approver_id IS DISTINCT FROM recommended_by);
CREATE INDEX admission_offer_inbox ON campus.applications (organization_id,offer_approver_id,id)
  WHERE status IN ('eligible','not_eligible') AND offer_approver_id IS NOT NULL;
