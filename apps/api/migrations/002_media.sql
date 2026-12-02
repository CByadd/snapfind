ALTER TABLE events ADD COLUMN upload_token_hash text;

CREATE TABLE media (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('photo','video')),
  content_hash text NOT NULL,            -- SHA-256 of the source file
  width        int,
  height       int,
  bytes        bigint NOT NULL,
  duration_ms  int,
  face_count   int NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, content_hash)
);
CREATE INDEX media_event_idx ON media (event_id, created_at, id);
