# SnapFind — Implementation Plan

Event photo & video face search. Photographer processes an event on a laptop once; students scan a QR, take a selfie, and get every photo and video moment they appear in. After processing, the laptop can be switched off.

---

## Status (all 10 phases built and tested locally; nothing deployed yet)

| Phase | State |
|---|---|
| 1 Auth, events | ✅ done, tested |
| 2 Media upload & serving | ✅ done, tested |
| 3 Face package + service | ✅ done; benchmarked on the laptop only (`docs/benchmarks.md`) |
| 4 pgvector search | ✅ done, tested; **`MATCH_THRESHOLD` is not calibrated** — needs real labelled photos (`face/eval.py`) |
| 5 Local processor | ✅ done; crash/resume, duplicate and corrupt-file handling verified end to end |
| 6 Student search | ✅ done; API tested with a faked face service and end to end with the real one; page checked in a browser with a mocked response (not a real camera) |
| 7 Security & retention | ✅ done, tested (rate limits, weak-secret refusal, retention incl. Drive purge) |
| 8 Performance | ⚠️ measured on the laptop only (~2.5 searches/s per face worker, back-pressure works); **must be re-run on the Oracle ARM box** |
| 9 Deploy | ⚠️ files + runbook written (`deploy/`, `docs/deploy.md`); **never run on a real server**, Drive backup and restore drill untested |
| 10 Video | ✅ done; transcode → tracking → moments with thumbnails verified end to end on a generated clip |

Deviations from the plan below: **no Docker anywhere** (systemd + native Postgres/pgvector/Caddy on the VPS; PGlite-with-pgvector as the dev/test database, so local tests don't need a Postgres install); Python venv and model live on `E:` on the dev laptop because `X:` is nearly full; `GET /status` is split into `/events/:id/status` and `/backup-status`.

## 1. Goals & constraints

- ~500 students per event, in bursts (~100/min ≈ 1.7 searches/sec).
- Free / near-free infrastructure. Limited personal storage.
- Laptop (Samsung Galaxy Book 4, i5-1335U, 16 GB) is **only** a preprocessing machine. Production must not depend on it.
- Laptop internet is slow (~3 Mbps up) → minimise upload bytes, upload each file once.
- Selfies are never stored. Raw embeddings never leave the server. Every face query is scoped by `event_id`.
- All secrets in environment variables. No Redis/Qdrant/K8s unless a benchmark proves the need.

## 2. Architecture

```
BEFORE EVENT — laptop (then OFF)
  reads photos/videos in place (SD card / external drive, no copies)
  ├─ face detection + embedding (full resolution)
  ├─ photo → 2048px JPEG + 400px thumbnail
  ├─ video → ≤1080p H.264 (+faststart), sampled at 1 fps, faces tracked into "appearances"
  └─ uploads each item ONCE to the VPS (per-event upload token)
                        │
                        ▼
ORACLE ALWAYS FREE VPS (ARM64, always on, $0)
  Caddy (auto HTTPS)
   ├─ /media/*  → static files from /data/media (200 GB free block storage)
   ├─ /api/*    → Node API (Fastify)
   └─ /*        → React SPA
  face-svc   Python, embeds student selfies (same code as laptop)
  Postgres + pgvector   app data + face embeddings
  backup     rclone → Google Drive (hourly media, nightly encrypted DB dump)
                        │
                 Cloudflare DNS
                        │
DURING EVENT — 500 students
  QR → /e/:slug → selfie (resized in browser) → API → face-svc → pgvector
     → matching photo/video IDs → browser loads files from /media/*
```

## 3. Key decisions (vs. the original draft)

| # | Decision | Reason |
|---|---|---|
| 1 | **Media stored on the VPS disk, served by Caddy.** No Cloudinary. | Cloudinary free = 25 credits/mo shared across storage + bandwidth (~25 GB total). Oracle free = 200 GB block storage + 10 TB/mo egress. One event's student traffic ≈ 10–20 GB. Reverses the draft's "no originals on VPS" rule, which existed only to protect bandwidth. |
| 2 | **Upload 2048px JPEG (q85), not camera originals.** Embeddings are computed from full resolution first. | 10k originals ≈ 50 GB ≈ 37 h at 3 Mbps; resized ≈ 5 GB ≈ 4 h. Originals stay on the photographer's card/drive. |
| 3 | **Python `face-svc` sidecar embeds selfies, sharing the `face/` package with the laptop processor.** | Selfie and photo embeddings must come from identical detection/alignment/preprocessing. One implementation, no drift. |
| 4 | **No vector index in V1.** Exact scan filtered by `event_id`. | ~30k vectors/event scans in milliseconds. ivfflat + `WHERE` filter can silently drop results. Add HNSW (pgvector ≥0.8 iterative scan) only if benchmarks demand it. |
| 5 | **One idempotent upload per media item** (file + metadata + faces), keyed on `(event_id, content_hash)`. One `finalize` call. | Server is source of truth; crash/retry can never duplicate. Replaces register/embeddings/finalize trio. |
| 6 | **Per-event upload token** for the processor (created in admin UI, stored hashed, revocable). | A 12 h JWT expires mid-run; the processor needs nothing else. |
| 7 | **One SPA** (`/admin/*` + `/e/:slug`) served by Caddy. No separate admin app, no nginx, no shared-types package, no Cloudflare Tunnel. | Fewer moving parts. |
| 8 | **Google Drive backup run by the VPS via rclone**, not by the laptop. | Laptop uploads once; laptop can be off; no custom Drive code. |
| 9 | **Cloudflare DNS-only (grey cloud) in V1.** | Cloudflare's free proxy caps request bodies at 100 MB (breaks video upload) and disallows serving video. Caddy handles TLS directly. |
| 10 | `search_sessions` / processing-jobs tables dropped → `events.search_count`. Local job state lives in SQLite. | Nothing reads them. |

## 4. Tech stack

| Layer | Choice |
|---|---|
| Web | React, Vite, TypeScript, Tailwind, React Router, `qrcode.react` |
| API | Node 22+, TypeScript, Fastify, `@fastify/jwt`, `@fastify/multipart`, `@fastify/rate-limit`, `pg`, `bcryptjs` — plain SQL, no ORM |
| DB | PostgreSQL 16 + pgvector (`pgvector/pgvector:pg16`) |
| Face | Python 3.11, onnxruntime, OpenCV, numpy, Pillow; SCRFD detector + ArcFace 512-d embedder |
| Face service | FastAPI + uvicorn, N worker processes, bounded queue |
| Processor | Python CLI, SQLite, `tqdm`, `requests`, ffmpeg (video) |
| Serving | Caddy (auto HTTPS, static files, reverse proxy) |
| Backup | rclone → Google Drive (`crypt` remote for DB dumps) |
| Deploy | Docker Compose, arm64 images, Oracle Ampere A1 |

> ⚠️ **Model licence:** InsightFace pretrained models (e.g. `buffalo_l`) are **non-commercial**. Use case is free college events, which fits non-commercial use. If this is ever charged for (selling to other colleges/photographers), swap to a commercially licensed model — the `face/` package isolates the model behind one function.

## 5. Repository layout

```
snapfind/
├── apps/
│   ├── api/                 Fastify + TS
│   │   ├── src/             app.ts, routes (few files), db.ts, migrate.ts, jobs.ts
│   │   ├── migrations/      001_init.sql, 002_media.sql, ...  (applied at startup)
│   │   └── test/
│   └── web/                 React SPA (admin + student)
├── face/                    Python, shared by processor and face-svc
│   ├── face/                detect.py, align.py, embed.py, track.py
│   ├── service.py           face-svc: POST /embed
│   ├── processor.py         CLI: snapfind process <dir> --event <slug>
│   ├── eval.py              threshold calibration
│   └── requirements.txt
├── deploy/
│   ├── Caddyfile
│   └── rclone/              rclone.conf (gitignored)
├── docs/                    PLAN.md, benchmarks.md, deploy.md
├── docker-compose.yml       db, api, face-svc, caddy, backup
├── .env.example
└── package.json             npm workspaces
```

## 6. Database schema

```sql
users (
  id uuid PK, email text UNIQUE, password_hash text, name text,
  role text CHECK (role IN ('SUPER_ADMIN','PHOTOGRAPHER')),
  created_at, updated_at
)

events (
  id uuid PK, name text, slug text UNIQUE, description text,
  owner_id uuid → users ON DELETE CASCADE,
  status text CHECK (status IN ('DRAFT','PROCESSING','READY','ARCHIVED')),
  search_enabled bool, search_count int DEFAULT 0,
  retention_days int NULL,            -- 7 / 30 (default) / 90 / NULL = never
  expires_at timestamptz NULL,
  upload_token_hash text NULL,
  created_at, updated_at
)

media (
  id uuid PK, event_id uuid → events ON DELETE CASCADE,
  kind text CHECK (kind IN ('photo','video')),
  content_hash text,                  -- SHA-256 of the source file
  width int, height int, bytes bigint, duration_ms int NULL,
  face_count int, created_at,
  UNIQUE (event_id, content_hash)
)

faces (
  id uuid PK, event_id uuid → events ON DELETE CASCADE,
  media_id uuid → media ON DELETE CASCADE,
  embedding vector(512),              -- L2-normalised
  x int, y int, w int, h int, score real,
  start_ms int NULL, end_ms int NULL  -- video appearances only
)
CREATE INDEX faces_event_idx ON faces (event_id);
```

File paths are derived, not stored:

```
/data/media/<event_id>/<hash>.jpg                photo (2048px)
/data/media/<event_id>/thumb_<hash>.jpg          photo thumbnail (400px)
/data/media/<event_id>/<hash>.mp4                video (≤1080p)
/data/media/<event_id>/thumb_<hash>_<ms>.jpg     video appearance frame
```

Paths contain the event UUID and a content hash, so they are unguessable without the file itself.

## 7. API

| Method & path | Auth | Purpose |
|---|---|---|
| `POST /api/auth/register` | none for first user (→ SUPER_ADMIN), then SUPER_ADMIN JWT | create photographer |
| `POST /api/auth/login` | — | JWT (12 h) |
| `POST /api/events` · `GET /api/events` · `GET/PATCH/DELETE /api/events/:id` | JWT, owner-scoped (SUPER_ADMIN sees all) | event CRUD |
| `POST /api/events/:id/upload-token` | JWT | (re)generate processor token; shown once |
| `POST /api/events/:id/media` | upload token | multipart: `meta` JSON (hash, kind, dims, duration, faces[]) + `file` + `thumb`(s). Idempotent on hash. |
| `GET /api/events/:id/media` | JWT | admin gallery (paged) |
| `POST /api/events/:id/finalize` | upload token | body: local photo/video/face counts → compare → `READY` or mismatch report |
| `GET /api/events/:id/status` | JWT | counts, search_count, last backup time |
| `GET /api/public/events/:slug` | — | name, description, searchEnabled (READY + unexpired only) |
| `POST /api/public/events/:slug/search` | — (rate-limited) | multipart `selfie` → results |

Search response (no embeddings, ever):

```json
{
  "photos": [{ "id": "…", "thumb": "/media/…/thumb_x.jpg", "url": "/media/…/x.jpg", "score": 0.71 }],
  "videos": [{ "id": "…", "url": "/media/…/y.mp4", "moments": [
      { "startMs": 12000, "thumb": "/media/…/thumb_y_12000.jpg" } ] }]
}
```

## 8. Local processor

```
snapfind process ./event-photos --event hct-cultural-2026 --token <upload-token>
```

Per file:

```
SHA-256 ── already "done" in processing.db? → skip
   │
   ├─ PHOTO: decode (EXIF-rotate) → detect + embed at full res
   │         → resize 2048px q85 + 400px thumb (temp)
   │
   ├─ VIDEO: ffmpeg → H.264, max 1080p (never upscale), CRF 23, AAC audio,
   │         +faststart (try h264_qsv on Intel; ~4–6 Mbps ≈ 40 MB/min)
   │         → sample 1 fps → detect + embed per frame
   │         → track faces across frames (cosine ≥ ~0.6) → appearances
   │           (start_ms, end_ms, best-quality embedding, best frame JPEG)
   │
   └─ POST /media (retry w/ exponential backoff) → mark done → delete temp files
```

- **Resumable:** `processing.db` (SQLite) records `hash, path, status, face_count, error, processed_at`. A crash at 7,423/10,000 resumes at 7,424. Server-side idempotency means even a lost SQLite file causes no duplicates.
- **Duplicates:** the same content hash is processed once.
- **Faces filtered:** detector score < 0.5 or face < ~40 px are dropped (reduces false matches).
- **Failures** are logged and skipped, never fatal; `snapfind retry-failed` reprocesses them.
- **Progress:** `tqdm` bar with photos, videos, faces, uploaded, failed, ETA.
- **Finalize:** compares local vs server counts → event `READY` → admin shows the QR. **Laptop can now be switched off.**
- **Disk use on the laptop:** ~1 GB (models + SQLite + temp files).
- **Video limits:** videos are short highlight clips; a clip > 10 min or > 1 GB requires `--force`.

```
# ponytail: greedy frame-to-frame tracking; a cut/occlusion splits one person into 2 appearances.
# Upgrade to ByteTrack only if results look fragmented.
# ponytail: video uploads are a single streamed request; add tus/chunked resume if retries on 3 Mbps hurt.
```

## 9. Student search flow

1. Scan QR → `https://photos.example.com/e/<slug>`.
2. Page: event name, **[Take selfie]** — native `<input type="file" accept="image/*" capture="user">`, no camera library.
3. Browser resizes on a canvas to 1024px longest side, JPEG q0.85 (~100–200 KB), then uploads.
4. API: rate limit → size ≤ 5 MB → magic-byte check (JPEG/PNG/WebP) → forward bytes to `face-svc` (in memory, never written to disk).
5. `face-svc`: decode → re-resize → detect → **exactly one face** (or the largest, if it clearly dominates) → 512-d embedding.
6. pgvector query, scoped to the event, deduplicated per media item:

   ```sql
   SELECT media_id, max(1 - (embedding <=> $1)) AS sim,
          array_agg(start_ms ORDER BY start_ms) FILTER (WHERE start_ms IS NOT NULL) AS moments
   FROM faces
   WHERE event_id = $2 AND 1 - (embedding <=> $1) >= $3
   GROUP BY media_id ORDER BY sim DESC LIMIT 200;
   ```

   `$3` = `MATCH_THRESHOLD` env var, chosen by `eval.py` — not hardcoded.
7. Results page: **Photos** tab (400px thumbs → 2048px lightbox → download) and **Videos** tab (frame thumb + moment chips `0:12 · 1:45`; tap → native `<video preload="none">` seeks to the moment).
8. `events.search_count += 1`. Nothing about the selfie is kept.

## 10. Storage, serving & backup

**Serving.** Caddy serves `/media/*` with `Cache-Control: public, max-age=31536000, immutable` (paths are content-hashed). Range requests work out of the box for video seeking.

**Capacity.** ~150 GB usable after the boot volume. A 10k-photo event ≈ 5 GB photos + ~0.5 GB thumbs + ~0.5 GB of 1080p highlight clips (e.g. 10 clips × 1–2 min) ≈ 6 GB → ~20+ concurrent events with 30-day retention. Uploading 0.5 GB of clips at 3 Mbps ≈ 25 min.

**Google Drive backup** (`backup` container, rclone):

```
Drive/SnapFind/
  ├── media/<event_id>/          photos + videos (thumbnails excluded — regenerable)
  └── db/<date>.sql.gz           nightly pg_dump, ENCRYPTED (rclone crypt), last 7 kept
```

- Hourly `rclone copy` (incremental). **Never `rclone sync`** — a wiped VPS disk would otherwise wipe the backup.
- Event deletion/expiry runs an explicit `rclone purge gdrive:SnapFind/media/<event_id>` so retention covers the backup too.
- DB dumps are encrypted because they contain face embeddings (biometric data).
- On success the job writes `last_ok`; the admin dashboard shows **"Last backup: …"** — a stale value means Drive is full or the token broke.
- Setup: `rclone authorize "drive"` on the laptop once → token into `deploy/rclone/rclone.conf` on the VPS, plus a `crypt` remote password **kept somewhere off the VPS**.
- ⚠️ A self-created Google OAuth client in *Testing* mode expires tokens after 7 days → use rclone's default client or set yours to *In production*.
- Free Drive (15 GB, shared with Gmail) ≈ 2 events. More events → Google One 100 GB, or exclude video (`--exclude "*.mp4"`).

**Restore:** `rclone copy gdrive:SnapFind/media /data/media`, then download, decrypt and `psql` the latest dump, then `docker compose up`. Drilled once in Phase 9.

## 11. Security & privacy

- **Auth:** bcrypt (cost 10) passwords; JWT for admins; hashed, revocable per-event upload tokens for the processor.
- **Isolation:** every events/media/faces query includes the owner or `event_id` filter; covered by tests (photographer B cannot read, modify or search photographer A's event).
- **Embeddings** never appear in any response.
- **Selfies:** processed in memory; never logged, never written to disk.
- **Rate limit:** 10 searches/min/IP (`@fastify/rate-limit`). Since Cloudflare is DNS-only, use the socket IP — do **not** trust `CF-Connecting-IP`/`X-Forwarded-For` from clients (only Caddy's).
- **Back-pressure:** `face-svc` bounded queue; when full → HTTP 503 "Busy, retry in a few seconds" (client retries automatically once).
- **Uploads:** selfie ≤ 5 MB, MIME by magic bytes, server re-resizes. Media upload size limit per kind.
- **Retention:** daily job deletes expired events → DB rows (cascade) → `/data/media/<event_id>` → Drive folder. Default 30 days.
- **Public endpoints** only expose READY, unexpired events with search enabled.
- **Student notice** on the event page (college students = real people's biometric data): "Your selfie is used only to find your photos and is not stored. Photos are deleted on <expiry date>." Admin can unpublish any photo on request.

## 12. Capacity (500 students)

- Burst target: ~2 searches/sec sustained, p95 < 5 s on the Oracle A1 (4 OCPU / 24 GB).
- Cost per search ≈ 1 detection + 1 embedding (CPU) + 1 exact vector scan over ≤ 30k rows (ms).
- File serving is static and cheap; a whole event's traffic is < 0.2 % of the 10 TB/mo allowance.
- Tune `face-svc` worker count (start at 3, leaving 1 core for API/DB) from the Phase 8 benchmark.

## 13. Phases

Every phase ends with: tests pass · migrations apply on a fresh DB · endpoints exercised manually · docs updated · short report (done / remaining).

### Phase 1 — Auth, events, Postgres
- Compose `db` service; migration runner (SQL files, advisory lock, applied at startup).
- Register (first user = SUPER_ADMIN), login, events CRUD (owner-scoped, auto slug, retention).
- SPA: login, event list/create, event page with QR (+ PNG download), public `/e/:slug` stub.
- ✅ `node:test` + `app.inject`: auth, CRUD, cross-photographer isolation, public endpoint visibility.

### Phase 2 — Media upload & serving
- Upload tokens; `POST /media` (multipart, idempotent); files written to temp and atomically renamed.
- Caddy `/media/*`; admin gallery (thumbnails, paged).
- Event delete removes `/data/media/<event_id>`.
- ✅ Script uploads 20 images twice → 20 rows; gallery renders; delete → folder gone.

### Phase 3 — Face package, face-svc, benchmark (highest risk)
- `face/`: SCRFD detect → 5-point alignment → ArcFace 512-d, L2-normalised; quality filter.
- `service.py`: `POST /embed`, in-memory, N workers, bounded queue.
- Benchmark per-photo time on the laptop and per-selfie time on the Oracle ARM box; frames/sec and transcode speed for video.
- Licence review recorded in `docs/benchmarks.md`.
- ✅ Self-check: same person cosine clearly above different people; numbers in `docs/benchmarks.md`.

### Phase 4 — pgvector search
- `faces` table + search query (§9.6).
- `eval.py` on a labelled set (~20 people × 10 photos) → precision/recall curve → `MATCH_THRESHOLD`.
- ✅ Precision/recall at chosen threshold; query latency with 30k synthetic vectors.

### Phase 5 — Local processor (photos)
- CLI, SQLite resume, hashing, retries, progress, temp cleanup, finalize + count verification.
- ✅ Kill at ~50 % → rerun → no duplicates, identical counts; `finalize` flips event to READY.

### Phase 6 — Student search & public page
- `/e/:slug` selfie flow with client-side resize; search endpoint; Photos results tab + lightbox + download.
- ✅ End-to-end: known person on a seeded event is found; a person not in the event gets "no photos found".

### Phase 7 — Security & retention
- Rate limiting, 503 back-pressure, upload/selfie validation, retention job (DB + disk + Drive purge), isolation audit, "no selfie on disk" audit.
- ✅ Tests for rate limit, expired-event invisibility, retention deletion.

### Phase 8 — Performance
- Seed 10k photos / 30k faces; simulate 100 and 500 searches as bursts with real selfies (`autocannon` or a small script).
- Measure p50/p95 latency, face-svc CPU/RAM, DB time; tune worker count.
- ✅ ≥ 2 searches/sec sustained, p95 < 5 s on Oracle A1 — results in `docs/benchmarks.md`.

### Phase 9 — Deploy
- arm64 images; `docker compose up` with `db`, `api`, `face-svc`, `caddy`, `backup` on Oracle.
- **Upgrade the Oracle account to Pay-As-You-Go** (still $0 within Always Free limits) to prevent idle-instance reclamation.
- Cloudflare DNS (grey cloud) → Caddy auto HTTPS. Weekly Oracle block-volume backup policy.
- rclone + Drive setup; **restore drill** on a scratch DB.
- `docs/deploy.md` runbook.
- ✅ Dry run: process a real event from the laptop → **switch the laptop off** → search from a phone on mobile data.

### Phase 10 — Video
- Processor video branch: ffmpeg transcode, 1 fps sampling, tracking → appearances, frame thumbnails.
- `faces.start_ms/end_ms`; search returns moments; Videos tab with jump-to-moment playback.
- Retention + backup cover `.mp4` files.
- ✅ 3 test videos with known people: moments within ±2 s of on-screen time; kill/resume yields identical counts.

## 14. Out of scope for V1 (add when proven necessary)

Redis / job queue · Qdrant · vector index · ORM · separate admin app · photographer self-signup · watermarking · trimmed video-clip downloads · Cloudflare proxy/CDN · multi-VPS scaling.

## 15. Risks & open questions

| Risk / question | Mitigation / owner |
|---|---|
| Face model licence is non-commercial | ✅ Free college events = non-commercial. Swap model only if it's ever sold (isolated in `face/`). |
| Oracle A1 slower than expected for selfies | Phase 3 benchmark early; tune workers; lighter detector at selfie time |
| Oracle reclaims idle free instance | Pay-As-You-Go upgrade (Phase 9) |
| Single VPS disk failure | Drive backup + re-runnable processor (originals stay with photographer) |
| Drive fills up (15 GB free) | Dashboard "last backup" indicator; Google One 100 GB or exclude video |
| Match threshold wrong for real events | `eval.py` calibration; threshold is an env var |
| Video volume per event | ✅ Short highlight clips, ≤ 1080p — ~0.5 GB/event, fits disk and Drive budgets |
