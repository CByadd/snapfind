CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  name          text NOT NULL,
  role          text NOT NULL CHECK (role IN ('SUPER_ADMIN','PHOTOGRAPHER')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  slug           text NOT NULL UNIQUE,
  description    text NOT NULL DEFAULT '',
  owner_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status         text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PROCESSING','READY','ARCHIVED')),
  search_enabled boolean NOT NULL DEFAULT false,
  search_count   int NOT NULL DEFAULT 0,
  retention_days int CHECK (retention_days > 0), -- NULL = keep forever
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz
);
CREATE INDEX events_owner_idx ON events(owner_id);
