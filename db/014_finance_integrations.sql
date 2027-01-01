ALTER TABLE campus.fee_payments DROP CONSTRAINT fee_payments_method_check;
ALTER TABLE campus.fee_payments ADD CHECK (method IN ('bank_transfer','cash','card','credit','gateway'));

CREATE TABLE campus.gateway_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  instalment_number smallint NOT NULL,
  requested_by uuid NOT NULL,
  reference text NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 30000000000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '30 minutes'),
  event_received_at timestamptz,
  job_id uuid,
  payment_id uuid,
  UNIQUE (organization_id,id),
  UNIQUE (organization_id,reference),
  UNIQUE (organization_id,payment_id),
  FOREIGN KEY (organization_id,job_id) REFERENCES campus.jobs (organization_id,id),
  FOREIGN KEY (organization_id,plan_id,instalment_number) REFERENCES campus.fee_demands (organization_id,plan_id,number),
  FOREIGN KEY (organization_id,requested_by) REFERENCES campus.users (organization_id,id),
  FOREIGN KEY (organization_id,payment_id,plan_id) REFERENCES campus.fee_payments (organization_id,id,plan_id)
);
CREATE INDEX gateway_open_instalment ON campus.gateway_orders (organization_id,plan_id,instalment_number,created_at DESC);

-- The local provider keeps its authoritative amount and settlement state separately.
CREATE TABLE campus.sandbox_provider_orders (
  organization_id uuid NOT NULL,
  order_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 30000000000),
  currency text NOT NULL CHECK (currency='INR'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','captured','failed')),
  captured_at timestamptz,
  PRIMARY KEY (organization_id,order_id),
  FOREIGN KEY (organization_id,order_id) REFERENCES campus.gateway_orders (organization_id,id),
  CHECK ((status='captured')=(captured_at IS NOT NULL))
);
CREATE TABLE campus.gateway_events (
  organization_id uuid NOT NULL,
  event_id text NOT NULL,
  order_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 30000000000),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,event_id),
  FOREIGN KEY (organization_id,order_id) REFERENCES campus.gateway_orders (organization_id,id)
);
CREATE TABLE campus.gateway_refunds (
  organization_id uuid NOT NULL,
  adjustment_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  order_id uuid NOT NULL,
  job_id uuid NOT NULL,
  PRIMARY KEY (organization_id,adjustment_id),
  FOREIGN KEY (organization_id,adjustment_id,plan_id) REFERENCES campus.payment_adjustments (organization_id,id,plan_id),
  FOREIGN KEY (organization_id,job_id) REFERENCES campus.jobs (organization_id,id),
  FOREIGN KEY (organization_id,order_id) REFERENCES campus.gateway_orders (organization_id,id)
);
CREATE TABLE campus.sandbox_provider_refunds (
  organization_id uuid NOT NULL,
  adjustment_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise>0),
  reference text NOT NULL,
  refunded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,adjustment_id),
  UNIQUE (organization_id,reference),
  FOREIGN KEY (organization_id,adjustment_id) REFERENCES campus.gateway_refunds (organization_id,adjustment_id)
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['gateway_orders','sandbox_provider_orders','gateway_events','gateway_refunds','sandbox_provider_refunds']
  LOOP
    EXECUTE format('ALTER TABLE campus.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE campus.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant ON campus.%I USING (organization_id=campus.organization_id())',t);
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON campus.gateway_orders,campus.sandbox_provider_orders TO campus_runtime;
GRANT SELECT,INSERT ON campus.gateway_events,campus.gateway_refunds,campus.sandbox_provider_refunds TO campus_runtime;
