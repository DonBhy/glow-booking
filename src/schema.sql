-- Glow Booking v1 schema. Safe to run many times.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS salons (
  id serial PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  timezone text NOT NULL DEFAULT 'Africa/Nairobi',
  address text NOT NULL DEFAULT '',
  contact_phone text NOT NULL DEFAULT '',
  owner_name text NOT NULL DEFAULT '',
  owner_whatsapp text NOT NULL DEFAULT '',
  wa_phone_number_id text UNIQUE,
  wa_access_token text,
  slot_minutes int NOT NULL DEFAULT 30 CHECK (slot_minutes BETWEEN 5 AND 240),
  booking_days_ahead int NOT NULL DEFAULT 60 CHECK (booking_days_ahead BETWEEN 1 AND 180),
  gap_minutes int NOT NULL DEFAULT 15 CHECK (gap_minutes BETWEEN 0 AND 120), -- cleaning and preparation time after every appointment
  min_notice_minutes int NOT NULL DEFAULT 60,
  change_notice_minutes int NOT NULL DEFAULT 720,
  reminder1_minutes int NOT NULL DEFAULT 1440,
  reminder2_minutes int NOT NULL DEFAULT 120,
  morning_report_time time NOT NULL DEFAULT '07:30',
  evening_report_time time NOT NULL DEFAULT '20:00',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_users (
  id serial PRIMARY KEY,
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token text PRIMARY KEY,
  admin_user_id int NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS services (
  id serial PRIMARY KEY,
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  duration_minutes int NOT NULL CHECK (duration_minutes BETWEEN 5 AND 720),
  price_kes int,
  short_name text NOT NULL DEFAULT '',      -- name used in WhatsApp lists (24 letters at most)
  per_person boolean NOT NULL DEFAULT false, -- price and time are for each person in a group
  active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS artists (
  id serial PRIMARY KEY,
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  name text NOT NULL,
  role text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS artist_services (
  artist_id int NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  service_id int NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  PRIMARY KEY (artist_id, service_id)
);

-- artist_id NULL = the salon's own opening hours. An artist with no rows of
-- her own follows the salon's hours. weekday: 0 = Sunday ... 6 = Saturday.
CREATE TABLE IF NOT EXISTS working_hours (
  id serial PRIMARY KEY,
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  artist_id int REFERENCES artists(id) ON DELETE CASCADE,
  weekday smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  opens time NOT NULL,
  closes time NOT NULL,
  break_start time,   -- no bookings between break_start and break_end
  break_end time,
  CHECK (closes > opens),
  CHECK ((break_start IS NULL AND break_end IS NULL)
      OR (break_start >= opens AND break_end > break_start AND break_end <= closes))
);
CREATE UNIQUE INDEX IF NOT EXISTS working_hours_one_per_day
  ON working_hours (salon_id, COALESCE(artist_id, 0), weekday);

-- artist_id NULL = the whole salon is closed that day.
CREATE TABLE IF NOT EXISTS closed_dates (
  id serial PRIMARY KEY,
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  artist_id int REFERENCES artists(id) ON DELETE CASCADE,
  day date NOT NULL,
  reason text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS clients (
  id serial PRIMARY KEY,
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  wa_id text NOT NULL,
  name text NOT NULL DEFAULT '',
  profile_name text NOT NULL DEFAULT '',
  last_inbound_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (salon_id, wa_id)
);

CREATE TABLE IF NOT EXISTS appointments (
  id serial PRIMARY KEY,
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  ref text NOT NULL UNIQUE,
  client_id int NOT NULL REFERENCES clients(id),
  service_id int NOT NULL REFERENCES services(id),
  artist_id int NOT NULL REFERENCES artists(id),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'confirmed'
    CONSTRAINT appointments_status_check CHECK (status IN ('confirmed', 'rescheduled', 'completed', 'no_show', 'cancelled')),
  -- The artist is kept free until this moment: the end of the appointment plus
  -- the salon's cleaning and preparation time. Filled in by the database itself.
  busy_until timestamptz,
  reminder_sent boolean NOT NULL DEFAULT false,
  any_artist boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'whatsapp',
  people int NOT NULL DEFAULT 1 CHECK (people BETWEEN 1 AND 20),
  client_confirmed_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS appointments_salon_time ON appointments (salon_id, starts_at);
CREATE INDEX IF NOT EXISTS appointments_client ON appointments (client_id, starts_at);

CREATE TABLE IF NOT EXISTS reminders (
  id serial PRIMARY KEY,
  appointment_id int NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('r1', 'r2')),
  due_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  sent_at timestamptz,
  UNIQUE (appointment_id, kind)
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders (status, due_at);

CREATE TABLE IF NOT EXISTS conversations (
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  wa_id text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (salon_id, wa_id)
);

-- Every WhatsApp message id we have handled, so repeats are ignored.
CREATE TABLE IF NOT EXISTS inbound_messages (
  wa_message_id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS message_log (
  id serial PRIMARY KEY,
  salon_id int REFERENCES salons(id) ON DELETE CASCADE,
  wa_id text,
  kind text,
  message_type text,
  wa_message_id text,
  ok boolean NOT NULL,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS report_runs (
  id serial PRIMARY KEY,
  salon_id int NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('morning', 'evening')),
  report_date date NOT NULL,
  status text NOT NULL DEFAULT 'sending',
  attempts int NOT NULL DEFAULT 1,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (salon_id, kind, report_date)
);

-- Added after the first release. Safe to run again on an existing database.
ALTER TABLE services ADD COLUMN IF NOT EXISTS short_name text NOT NULL DEFAULT '';
ALTER TABLE services ADD COLUMN IF NOT EXISTS per_person boolean NOT NULL DEFAULT false;
ALTER TABLE artists ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT '';
ALTER TABLE working_hours ADD COLUMN IF NOT EXISTS break_start time;
ALTER TABLE working_hours ADD COLUMN IF NOT EXISTS break_end time;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS people int NOT NULL DEFAULT 1;

-- ---------------------------------------------------------------------------
-- Booking rules (version 1.2)
-- ---------------------------------------------------------------------------
ALTER TABLE salons ADD COLUMN IF NOT EXISTS gap_minutes int NOT NULL DEFAULT 15 CHECK (gap_minutes BETWEEN 0 AND 120);
ALTER TABLE salons ALTER COLUMN booking_days_ahead SET DEFAULT 60;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS busy_until timestamptz;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS reminder_sent boolean NOT NULL DEFAULT false;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS times_moved int NOT NULL DEFAULT 0;

-- Booking references count up one by one: GB-1001, GB-1002, GB-1003 ...
CREATE TABLE IF NOT EXISTS counters (name text PRIMARY KEY, value bigint NOT NULL);
INSERT INTO counters (name, value) VALUES ('booking_ref', 1000) ON CONFLICT (name) DO NOTHING;

-- The database itself adds the cleaning and preparation time to every appointment.
CREATE OR REPLACE FUNCTION glow_set_busy_until() RETURNS trigger AS $glow$
BEGIN
  NEW.busy_until := NEW.ends_at
    + make_interval(mins => COALESCE((SELECT gap_minutes FROM salons WHERE id = NEW.salon_id), 0));
  RETURN NEW;
END;
$glow$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS appointments_busy_until ON appointments;
CREATE TRIGGER appointments_busy_until BEFORE INSERT OR UPDATE OF starts_at, ends_at, salon_id ON appointments
  FOR EACH ROW EXECUTE FUNCTION glow_set_busy_until();
UPDATE appointments SET busy_until = ends_at WHERE busy_until IS NULL;

-- The hard guarantee against double bookings: the database itself refuses two
-- live appointments for the same makeup artist that overlap in time, and it
-- counts the cleaning and preparation time as part of the appointment.
DO $glow$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname IN ('no_double_booking_with_gap', 'no_double_booking_live')) THEN
    ALTER TABLE appointments DROP CONSTRAINT IF EXISTS no_double_booking;
    ALTER TABLE appointments ALTER COLUMN busy_until SET NOT NULL;
    ALTER TABLE appointments ADD CONSTRAINT no_double_booking_with_gap EXCLUDE USING gist (
      artist_id WITH =,
      tstzrange(starts_at, busy_until, '[)') WITH &&
    ) WHERE (status <> 'cancelled');
    ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_status_check;
    ALTER TABLE appointments ADD CONSTRAINT appointments_status_check
      CHECK (status IN ('confirmed', 'rescheduled', 'completed', 'no_show', 'cancelled'));
    -- Salons set up before this version move from the old 30-day limit to 60 days.
    UPDATE salons SET booking_days_ahead = 60 WHERE booking_days_ahead = 30;
  END IF;
END;
$glow$;

-- ---------------------------------------------------------------------------
-- Rescheduling and cancelling (version 1.3)
-- ---------------------------------------------------------------------------
-- A rescheduled booking is closed and kept as a record with the status
-- Rescheduled. The new appointment is a new row with a new booking reference,
-- and remembers which booking it replaced.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS rescheduled_from int REFERENCES appointments(id);
ALTER TABLE salons ALTER COLUMN change_notice_minutes SET DEFAULT 720;
DO $glow$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'no_double_booking_live') THEN
    -- In version 1.2 a moved appointment kept its row and was marked Rescheduled
    -- while still live. Those are live bookings, so they go back to Confirmed.
    UPDATE appointments SET status = 'confirmed' WHERE status = 'rescheduled';
    ALTER TABLE appointments DROP CONSTRAINT IF EXISTS no_double_booking_with_gap;
    -- Cancelled and rescheduled bookings give their time back straight away.
    ALTER TABLE appointments ADD CONSTRAINT no_double_booking_live EXCLUDE USING gist (
      artist_id WITH =,
      tstzrange(starts_at, busy_until, '[)') WITH &&
    ) WHERE (status NOT IN ('cancelled', 'rescheduled'));
    -- Clients may cancel or reschedule up to 12 hours before (it was 2 hours).
    UPDATE salons SET change_notice_minutes = 720 WHERE change_notice_minutes = 120;
  END IF;
END;
$glow$;

-- ---------------------------------------------------------------------------
-- Reminders (version 1.4): 24 hours before, and on the morning of the
-- appointment at 8:00 AM salon time. Empty morning time = that reminder is off.
-- ---------------------------------------------------------------------------
DO $glow$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'salons' AND column_name = 'morning_reminder_time') THEN
    ALTER TABLE salons ADD COLUMN morning_reminder_time time DEFAULT '08:00';
    UPDATE salons SET reminder1_minutes = 1440 WHERE reminder1_minutes <> 0;
    -- Second reminders already waiting move from "2 hours before" to 8:00 AM on the day.
    UPDATE reminders r
       SET due_at = (((a.starts_at AT TIME ZONE s.timezone)::date + s.morning_reminder_time) AT TIME ZONE s.timezone)
      FROM appointments a JOIN salons s ON s.id = a.salon_id
     WHERE a.id = r.appointment_id AND r.kind = 'r2' AND r.status = 'pending';
  END IF;
END;
$glow$;

-- ---------------------------------------------------------------------------
-- Morning report (version 1.5): the price of each appointment is saved when it
-- is booked, so "expected revenue" does not change if a service price changes later.
-- ---------------------------------------------------------------------------
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS price_kes int;
UPDATE appointments a
   SET price_kes = s.price_kes * CASE WHEN s.per_person THEN a.people ELSE 1 END
  FROM services s
 WHERE s.id = a.service_id AND a.price_kes IS NULL AND s.price_kes IS NOT NULL;

-- One row per booking, with every saved detail in plain words.
CREATE OR REPLACE VIEW booking_records AS
SELECT a.ref AS booking_reference,
       a.salon_id,
       c.wa_id AS client_whatsapp,
       c.name AS client_name,
       s.name AS service,
       ar.name AS makeup_artist,
       (a.starts_at AT TIME ZONE sl.timezone)::date AS appointment_date,
       to_char(a.starts_at AT TIME ZONE sl.timezone, 'HH24:MI') AS start_time,
       to_char(a.ends_at AT TIME ZONE sl.timezone, 'HH24:MI') AS end_time,
       CASE a.status WHEN 'confirmed' THEN 'Confirmed' WHEN 'cancelled' THEN 'Cancelled'
                     WHEN 'rescheduled' THEN 'Rescheduled' WHEN 'completed' THEN 'Completed'
                     ELSE 'No-show' END AS status,
       CASE WHEN a.reminder_sent THEN 'Yes' ELSE 'No' END AS reminder_sent,
       a.created_at,
       a.updated_at,
       a.people,
       a.id AS appointment_id,
       (SELECT o.ref FROM appointments o WHERE o.id = a.rescheduled_from) AS rescheduled_from,
       (SELECT n.ref FROM appointments n WHERE n.rescheduled_from = a.id LIMIT 1) AS rescheduled_to
  FROM appointments a
  JOIN salons sl ON sl.id = a.salon_id
  JOIN clients c ON c.id = a.client_id
  JOIN services s ON s.id = a.service_id
  JOIN artists ar ON ar.id = a.artist_id;

-- Many salons: each salon has its own WhatsApp booking number, used by no other salon.
ALTER TABLE salons ADD COLUMN IF NOT EXISTS booking_whatsapp text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS salons_booking_whatsapp_once ON salons (booking_whatsapp) WHERE booking_whatsapp <> '';

-- Logins to the onboarding page (the Glow Booking team, not salon owners).
CREATE TABLE IF NOT EXISTS platform_sessions (
  token text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

-- A last line of defence between salons: the database itself refuses an
-- appointment whose client, service or makeup artist belongs to another salon,
-- and refuses to link a makeup artist to another salon's service.
CREATE OR REPLACE FUNCTION glow_same_salon_appointment() RETURNS trigger AS $glow$
BEGIN
  IF (SELECT salon_id FROM services WHERE id = NEW.service_id) IS DISTINCT FROM NEW.salon_id
     OR (SELECT salon_id FROM artists WHERE id = NEW.artist_id) IS DISTINCT FROM NEW.salon_id
     OR (SELECT salon_id FROM clients WHERE id = NEW.client_id) IS DISTINCT FROM NEW.salon_id THEN
    RAISE EXCEPTION 'An appointment must stay inside one salon' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$glow$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS appointments_same_salon ON appointments;
CREATE TRIGGER appointments_same_salon BEFORE INSERT OR UPDATE OF salon_id, service_id, artist_id, client_id ON appointments
  FOR EACH ROW EXECUTE FUNCTION glow_same_salon_appointment();

CREATE OR REPLACE FUNCTION glow_same_salon_artist_service() RETURNS trigger AS $glow$
BEGIN
  IF (SELECT salon_id FROM services WHERE id = NEW.service_id) IS DISTINCT FROM (SELECT salon_id FROM artists WHERE id = NEW.artist_id) THEN
    RAISE EXCEPTION 'A makeup artist can only do her own salon''s services' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$glow$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS artist_services_same_salon ON artist_services;
CREATE TRIGGER artist_services_same_salon BEFORE INSERT OR UPDATE ON artist_services
  FOR EACH ROW EXECUTE FUNCTION glow_same_salon_artist_service();
