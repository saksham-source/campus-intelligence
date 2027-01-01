ALTER TABLE campus.outbox ADD COLUMN payload jsonb NOT NULL DEFAULT '{}';
CREATE INDEX outbox_enrollment_lookup ON campus.outbox (organization_id,object_id,created_at DESC,id DESC)
  WHERE event_type='first_instalment_paid';

ALTER TABLE campus.fee_payments DROP CONSTRAINT fee_payments_method_check,
  ADD CHECK (method IN ('bank_transfer','cash','card','credit'));
ALTER TABLE campus.fee_credits DROP CONSTRAINT fee_credits_organization_id_payment_id_plan_id_fkey,
  ADD FOREIGN KEY (organization_id,payment_id) REFERENCES campus.fee_payments (organization_id,id),
  ADD FOREIGN KEY (organization_id,plan_id) REFERENCES campus.fee_plans (organization_id,id),
  ADD UNIQUE (organization_id,payment_id,plan_id),
  ADD COLUMN verified_by uuid,
  ADD COLUMN verification_note text,
  ADD FOREIGN KEY (organization_id,verified_by) REFERENCES campus.users (organization_id,id),
  ADD CHECK ((verified_by IS NULL AND verification_note IS NULL)
    OR (verified_by IS NOT NULL AND verification_note IS NOT NULL AND char_length(verification_note) BETWEEN 5 AND 300));
CREATE INDEX fee_credits_plan ON campus.fee_credits (organization_id,plan_id);

CREATE TABLE campus.fee_credit_applications (
  organization_id uuid NOT NULL,
  source_payment_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  PRIMARY KEY (organization_id,payment_id),
  CHECK (source_payment_id<>payment_id),
  FOREIGN KEY (organization_id,source_payment_id,plan_id) REFERENCES campus.fee_credits (organization_id,payment_id,plan_id),
  FOREIGN KEY (organization_id,payment_id,plan_id) REFERENCES campus.fee_payments (organization_id,id,plan_id)
);
CREATE INDEX fee_credit_applications_source ON campus.fee_credit_applications (organization_id,source_payment_id);

ALTER TABLE campus.fee_records ADD UNIQUE (organization_id,id);
CREATE TABLE campus.fee_receipt_parts (
  organization_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  PRIMARY KEY (organization_id,payment_id),
  FOREIGN KEY (organization_id,receipt_id) REFERENCES campus.fee_records (organization_id,id),
  FOREIGN KEY (organization_id,payment_id) REFERENCES campus.fee_payments (organization_id,id)
);
CREATE INDEX fee_receipt_parts_receipt ON campus.fee_receipt_parts (organization_id,receipt_id);
CREATE VIEW campus.fee_receipt_payments WITH (security_invoker=true) AS
  SELECT organization_id,id AS receipt_id,payment_id FROM campus.fee_records WHERE payment_id IS NOT NULL
  UNION ALL SELECT organization_id,receipt_id,payment_id FROM campus.fee_receipt_parts;

CREATE TABLE campus.fee_guardian_access (
  organization_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  authorized_by uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,plan_id,guardian_id),
  CHECK (guardian_id<>authorized_by),
  FOREIGN KEY (organization_id,plan_id) REFERENCES campus.fee_plans (organization_id,id),
  FOREIGN KEY (organization_id,guardian_id) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,authorized_by) REFERENCES campus.users (organization_id,id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fee_credit_applications','fee_receipt_parts','fee_guardian_access']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_scope ON campus.%I USING (organization_id=campus.organization_id())
      WITH CHECK (organization_id=campus.organization_id())',t);
    EXECUTE format('GRANT SELECT,INSERT ON campus.%I TO campus_runtime',t);
  END LOOP;
END $$;
GRANT DELETE ON campus.fee_guardian_access TO campus_runtime;
GRANT SELECT ON campus.fee_receipt_payments TO campus_runtime;

CREATE VIEW campus.fee_credit_balances WITH (security_invoker=true) AS
SELECT c.*, source.received_on, source_reversal.reversed_at,
  CASE WHEN source_reversal.payment_id IS NULL THEN c.amount_paise-coalesce(used.amount,0)::bigint ELSE 0 END AS balance_paise
FROM campus.fee_credits c
JOIN campus.fee_payments source ON (source.organization_id,source.id)=(c.organization_id,c.payment_id)
LEFT JOIN campus.fee_reversals source_reversal ON (source_reversal.organization_id,source_reversal.payment_id)=(c.organization_id,c.payment_id)
LEFT JOIN LATERAL (
  SELECT sum(p.amount_paise) AS amount FROM campus.fee_credit_applications a
  JOIN campus.fee_payments p ON (p.organization_id,p.id)=(a.organization_id,a.payment_id)
  LEFT JOIN campus.fee_reversals r ON (r.organization_id,r.payment_id)=(a.organization_id,a.payment_id)
  WHERE (a.organization_id,a.source_payment_id)=(c.organization_id,c.payment_id) AND r.payment_id IS NULL
) used ON true;
GRANT SELECT ON campus.fee_credit_balances TO campus_runtime;

-- Row locks without granting mutation privileges on immutable ledger entries.
CREATE FUNCTION campus.lock_fee_ledger(payment uuid, plan_ids uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE tenant uuid := campus.organization_id();
BEGIN
  PERFORM id FROM campus.fee_payments WHERE organization_id=tenant AND id=payment FOR UPDATE NOWAIT;
  PERFORM payment_id FROM campus.fee_credits WHERE organization_id=tenant AND payment_id=payment FOR UPDATE NOWAIT;
  PERFORM number FROM campus.fee_demands WHERE organization_id=tenant AND plan_id=ANY(plan_ids)
    ORDER BY plan_id,number FOR UPDATE NOWAIT;
END
$$;
REVOKE ALL ON FUNCTION campus.lock_fee_ledger(uuid,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION campus.lock_fee_ledger(uuid,uuid[]) TO campus_runtime;

ALTER TABLE campus.approvals ALTER COLUMN record_id DROP NOT NULL,
  DROP CONSTRAINT approvals_kind_check,
  ADD UNIQUE (organization_id,id),
  ADD COLUMN fee_payment_id uuid,
  ADD COLUMN bank_payment_id uuid,
  ADD COLUMN return_to_queue boolean,
  ADD FOREIGN KEY (organization_id,fee_payment_id) REFERENCES campus.fee_payments (organization_id,id),
  ADD FOREIGN KEY (organization_id,bank_payment_id) REFERENCES campus.bank_payments (organization_id,id),
  ADD CHECK (
    (kind IN ('initial','correction') AND record_id IS NOT NULL AND fee_payment_id IS NULL AND bank_payment_id IS NULL AND return_to_queue IS NULL)
    OR (kind='payment_reversal' AND record_id IS NULL AND request_reason IS NOT NULL AND (
      (fee_payment_id IS NOT NULL AND bank_payment_id IS NULL AND return_to_queue IS NULL)
      OR (fee_payment_id IS NULL AND bank_payment_id IS NOT NULL AND return_to_queue IS NOT NULL)
    ))
  );
CREATE UNIQUE INDEX fee_reversal_pending ON campus.approvals (organization_id,fee_payment_id)
  WHERE kind='payment_reversal' AND status='pending';
CREATE UNIQUE INDEX bank_reversal_pending ON campus.approvals (organization_id,bank_payment_id)
  WHERE kind='payment_reversal' AND status='pending';

CREATE FUNCTION campus.protect_payment_approval() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.kind='payment_reversal' AND (NEW.status<>'pending' OR NEW.created_by IS DISTINCT FROM NEW.requester_id) THEN
      RAISE EXCEPTION 'Payment correction must begin as a request' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.kind='payment_reversal' OR NEW.kind='payment_reversal' THEN
    IF OLD.kind<>'payment_reversal' OR OLD.status<>'pending' OR NEW.status='pending'
      OR (to_jsonb(OLD)-ARRAY['status','decision_reason','decided_at','updated_at','updated_by','version'])
        IS DISTINCT FROM
        (to_jsonb(NEW)-ARRAY['status','decision_reason','decided_at','updated_at','updated_by','version'])
      OR NEW.updated_by IS DISTINCT FROM (CASE WHEN NEW.status='withdrawn' THEN OLD.requester_id ELSE OLD.approver_id END)
    THEN
      RAISE EXCEPTION 'Invalid payment correction decision' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER protect_payment_approval BEFORE INSERT OR UPDATE ON campus.approvals
  FOR EACH ROW EXECUTE FUNCTION campus.protect_payment_approval();

ALTER TABLE campus.fee_reversals ADD COLUMN approval_id uuid,
  ADD FOREIGN KEY (organization_id,approval_id) REFERENCES campus.approvals (organization_id,id),
  ADD CHECK (approval_id IS NOT NULL) NOT VALID; -- Historical reversals predate named approvals.

CREATE FUNCTION campus.require_approved_fee_reversal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM campus.approvals approval
    LEFT JOIN campus.fee_credit_applications applied
      ON (applied.organization_id,applied.payment_id)=(NEW.organization_id,NEW.payment_id)
    LEFT JOIN campus.bank_ledger_postings bank
      ON (bank.organization_id,bank.fee_payment_id)=(NEW.organization_id,coalesce(applied.source_payment_id,NEW.payment_id))
    WHERE (approval.organization_id,approval.id)=(NEW.organization_id,NEW.approval_id)
      AND approval.kind='payment_reversal' AND approval.status='approved' AND approval.approver_id=NEW.reversed_by
      AND (approval.fee_payment_id IN (NEW.payment_id,applied.source_payment_id) OR (approval.bank_payment_id=bank.bank_payment_id AND bank.decision_version=approval.record_version-1))
  ) THEN
    RAISE EXCEPTION 'Payment reversal requires an independent approval' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER require_approved_fee_reversal BEFORE INSERT ON campus.fee_reversals
  FOR EACH ROW EXECUTE FUNCTION campus.require_approved_fee_reversal();
