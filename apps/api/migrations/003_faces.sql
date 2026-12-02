CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE faces (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id  uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  media_id  uuid NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  embedding vector(512) NOT NULL,       -- L2-normalised ArcFace
  x int NOT NULL, y int NOT NULL, w int NOT NULL, h int NOT NULL,
  score     real NOT NULL,
  start_ms  int,                        -- video appearances only
  end_ms    int
);
-- Searches always filter on event_id; exact scan over one event is fast at this size (no ANN index in V1).
CREATE INDEX faces_event_idx ON faces (event_id);
CREATE INDEX faces_media_idx ON faces (media_id);
