CREATE TYPE actor_role AS ENUM ('customer','restaurant','rider','admin');
CREATE TYPE order_status AS ENUM ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED');
CREATE TYPE offer_state AS ENUM ('PENDING','EXPIRED','ACCEPTED','COMPLETED','CANCELLED');

CREATE TABLE actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role actor_role NOT NULL,
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  capacity smallint NOT NULL DEFAULT 0,
  CHECK ((role = 'rider' AND capacity BETWEEN 1 AND 10) OR (role <> 'rider' AND capacity = 0)),
  UNIQUE (id, capacity)
);

-- A slot is a physical unit of carrying capacity. The composite FK bounds its number.
CREATE TABLE rider_slots (
  rider_id uuid NOT NULL,
  capacity smallint NOT NULL,
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND capacity),
  PRIMARY KEY (rider_id, slot),
  FOREIGN KEY (rider_id, capacity) REFERENCES actors(id, capacity)
);

CREATE TABLE locations (
  rider_id uuid PRIMARY KEY REFERENCES actors,
  position point NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (position[0] BETWEEN -180 AND 180 AND position[1] BETWEEN -90 AND 90)
) WITH (fillfactor = 80);
CREATE INDEX locations_geo ON locations USING gist (position);

-- Spherical distance in metres. Clamp roundoff at antipodes.
CREATE FUNCTION metres(a point, b point) RETURNS double precision
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT 12742000 * asin(sqrt(least(1.0,
    sin(radians(a[1]-b[1])/2)^2 +
    cos(radians(a[1])) * cos(radians(b[1])) * sin(radians(a[0]-b[0])/2)^2
  )))
$$;

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES actors,
  restaurant_id uuid NOT NULL REFERENCES actors,
  rider_id uuid REFERENCES actors,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  total integer NOT NULL CHECK (total > 0),
  destination point NOT NULL,
  status order_status NOT NULL DEFAULT 'PLACED',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  paid_at timestamptz,
  UNIQUE(customer_id, idempotency_key),
  CHECK (status IN ('PLACED','CANCELLED') OR paid_at IS NOT NULL),
  CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL),
  CHECK (status NOT IN ('PLACED','ACCEPTED') OR rider_id IS NULL)
);
CREATE INDEX active_rider_orders ON orders(rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX open_orders ON orders(updated_at) WHERE status NOT IN ('DELIVERED','CANCELLED');

CREATE TABLE payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES orders,
  amount integer NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE order_history (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders,
  status order_status NOT NULL,
  actor_id uuid NOT NULL REFERENCES actors,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(order_id, status)
);

CREATE TABLE dispatch_jobs (
  order_id uuid PRIMARY KEY REFERENCES orders,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX due_jobs ON dispatch_jobs(due_at);

CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders,
  rider_id uuid NOT NULL,
  slot smallint NOT NULL,
  state offer_state NOT NULL DEFAULT 'PENDING',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 seconds',
  FOREIGN KEY (rider_id, slot) REFERENCES rider_slots(rider_id, slot)
);
CREATE UNIQUE INDEX one_active_offer ON offers(order_id) WHERE state IN ('PENDING','ACCEPTED');
CREATE UNIQUE INDEX one_load_per_slot ON offers(rider_id,slot) WHERE state IN ('PENDING','ACCEPTED');
CREATE INDEX offer_history ON offers(order_id,rider_id,created_at DESC);
CREATE INDEX pending_inbox ON offers(rider_id,expires_at) WHERE state='PENDING';
