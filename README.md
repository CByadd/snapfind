# SnapFind

Event photo & video face search. Process an event once on a laptop, then students scan a QR code, take a selfie and get every photo and video moment they appear in. See [docs/PLAN.md](docs/PLAN.md) for the design and status, [docs/deploy.md](docs/deploy.md) for the server runbook, [docs/benchmarks.md](docs/benchmarks.md) for measurements.

```
apps/api      Fastify + TypeScript API (auth, events, uploads, search, retention)
apps/web      React SPA: /admin/* for photographers, /e/:slug for students
face/         Python: face detection/embedding, face-svc (selfie service), processor (laptop CLI), eval
deploy/       Caddyfile, systemd units, backup script (Oracle VPS, no Docker)
```

## Run it locally

Needs Node 22+, Python 3.12, ffmpeg. Copy `.env.example` to `.env` and set `JWT_SECRET`.

```bash
npm install
npm run dev-db -w @snapfind/api      # dev Postgres+pgvector (PGlite) on :5433, data in E:/snapfind-pgdata
npm run dev -w @snapfind/api         # API on :3000 (applies migrations)
npm run dev -w @snapfind/web         # web on :5173
```

Face service and model (one-time venv; `SNAPFIND_MODELS` points at the unzipped `buffalo_l` folder with `det_10g.onnx` and `w600k_r50.onnx`):

```bash
python -m venv E:/snapfind-venv && E:/snapfind-venv/Scripts/pip install -r face/requirements.txt
cd face && E:/snapfind-venv/Scripts/python -m uvicorn service:app --host 127.0.0.1 --port 8001
```

First visit `/admin/login`: register the first account with `POST /api/auth/register` (it becomes SUPER_ADMIN). Create an event, generate its upload token, then process photos/videos:

```bash
set SNAPFIND_TOKEN=<token>
python face/processor.py process D:\photos --event <event id>
```

## Tests

```bash
npm test -w @snapfind/api            # API: auth, isolation, uploads, search, retention, rate limits (self-contained)
python face/tests/test_face.py       # detection / embedding sanity
python face/tests/test_video.py      # tracking + real ffmpeg clip
```

## Licences

The InsightFace `buffalo_l` models are **non-commercial**. Fine for free college events; replace them before any paid use.
