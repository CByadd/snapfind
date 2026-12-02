"""Local processor: detect + embed faces, resize/transcode, upload to the SnapFind API. Resumable.

    python processor.py process ./media --event <event-id> [--api URL] [--token T] [--db processing.db]
    python processor.py process ./media --event <id> --retry-failed [--qsv] [--force]
    python processor.py finalize --event <id>          (also runs automatically at the end of `process`)

Env: SNAPFIND_API (default http://localhost:3000), SNAPFIND_TOKEN (the event's upload token).
Photos (jpg/png/webp) -> 2048px JPEG + 400px thumbnail. Videos (mp4/mov/...) -> <=1080p H.264 + face appearances.
Progress lives in a local SQLite file (keyed by SHA-256 of each file); the server is idempotent on the
same hash, so even a lost SQLite file cannot create duplicates.
"""
import argparse
import hashlib
import io
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from PIL import Image
import requests
from tqdm import tqdm
from face import FaceEngine, load_image
import video as vid

PHOTO_EXT = {".jpg", ".jpeg", ".png", ".webp"}
VIDEO_EXT = {".mp4", ".mov", ".m4v", ".mkv"}
UPLOAD_MAX_EDGE, THUMB_MAX_EDGE, JPEG_Q = 2048, 400, 85
DET_SIZE = 1280  # photos have small faces in groups; selfies use 640
RETRIES = 5
MAX_VIDEO_MS, MAX_VIDEO_BYTES = 10 * 60_000, 1 << 30  # highlight clips; longer needs --force


class Fatal(Exception):
    """Abort the whole run (bad token, event gone) instead of marking every file failed."""


def sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def jpeg_bytes(img: Image.Image, max_edge: int) -> tuple[bytes, tuple[int, int]]:
    im = img.copy()
    im.thumbnail((max_edge, max_edge), Image.LANCZOS)  # never upscales
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=JPEG_Q, optimize=True)
    return buf.getvalue(), im.size


def face_json(f, scale: float = 1.0, **extra) -> dict:
    return {"x": round(f.x * scale), "y": round(f.y * scale), "w": round(f.w * scale), "h": round(f.h * scale),
            "score": min(1.0, max(0.0, f.score)), "embedding": f.embedding.tolist(), **extra}


def prepare_photo(path: str, engine: FaceEngine):
    """CPU-heavy part: faces from the FULL-resolution image, then the resized upload + thumbnail."""
    bgr = load_image(path)
    faces = engine.analyze(bgr, DET_SIZE)
    rgb = Image.fromarray(bgr[:, :, ::-1])
    main, (w, h) = jpeg_bytes(rgb, UPLOAD_MAX_EDGE)
    thumb, _ = jpeg_bytes(rgb, THUMB_MAX_EDGE)
    s = w / bgr.shape[1]  # face boxes are stored in the coordinates of the uploaded (resized) image
    meta = {"kind": "photo", "width": w, "height": h, "faces": [face_json(f, s) for f in faces]}
    return meta, [("file", ("p.jpg", main, "image/jpeg")), ("thumb", ("t.jpg", thumb, "image/jpeg"))], None


def prepare_video(path: str, engine: FaceEngine, qsv: bool, force: bool):
    info = vid.probe(path)
    if not force and (info["duration_ms"] > MAX_VIDEO_MS or os.path.getsize(path) > MAX_VIDEO_BYTES):
        raise ValueError("longer than 10 min or larger than 1 GB - re-run with --force if intended")
    tmp = tempfile.mkdtemp(prefix="snapfind-")
    try:
        out = os.path.join(tmp, "v.mp4")
        vid.transcode(path, out, qsv)
        info = vid.probe(out)
        aps = vid.appearances(out, engine)
        meta = {"kind": "video", "width": info["width"], "height": info["height"], "durationMs": info["duration_ms"],
                "faces": [face_json(a.face, 1.0, startMs=a.start_ms, endMs=a.end_ms) for a in aps]}
        # ponytail: the clip is read into memory for the upload (requests has no streaming multipart);
        # fine for highlight clips, switch to requests-toolbelt if clips grow past ~1 GB.
        parts = [("file", ("v.mp4", open(out, "rb"), "video/mp4"))]
        parts += [(f"ft_{i}", (f"{i}.jpg", a.thumb, "image/jpeg")) for i, a in enumerate(aps)]
        return meta, parts, tmp
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise


def post(url: str, token: str, timeout=(10, 300), **kw) -> requests.Response:
    """Retry network errors / 5xx / 429 with exponential backoff; 401/404 abort the run; other 4xx fail the file."""
    for attempt in range(RETRIES):
        try:
            for _, v in kw.get("files", []):  # file handles must be rewound on every attempt
                if hasattr(v[1], "seek"):
                    v[1].seek(0)
            r = requests.post(url, headers={"x-upload-token": token}, timeout=timeout, **kw)
        except requests.RequestException:
            r = None
        if r is not None:
            if r.status_code in (401, 404):
                raise Fatal(f"{r.status_code} from server - check --event and the upload token")
            if r.status_code < 500 and r.status_code != 429:
                return r
        time.sleep(min(2 ** attempt, 30))
    raise RuntimeError("server unreachable / failing after retries")


def upload(api: str, event: str, token: str, digest: str, meta: dict, parts: list) -> dict:
    try:
        r = post(f"{api}/api/events/{event}/media", token,
                 timeout=(10, 1800 if meta["kind"] == "video" else 300),
                 files=[("meta", (None, json.dumps({"hash": digest, **meta})))] + parts)  # meta must be the first part
    finally:
        for _, v in parts:  # Windows can't delete the temp dir while the clip is still open
            if hasattr(v[1], "close"):
                v[1].close()
    if r.status_code not in (200, 201):
        raise RuntimeError(f"upload rejected: {r.status_code} {r.text[:200]}")
    return {"faces": len(meta["faces"])}


def open_db(path: str) -> sqlite3.Connection:
    db = sqlite3.connect(path)
    db.execute("""CREATE TABLE IF NOT EXISTS files (
        hash TEXT PRIMARY KEY, path TEXT, status TEXT NOT NULL, face_count INTEGER DEFAULT 0,
        error TEXT, processed_at TEXT)""")
    if "kind" not in {r[1] for r in db.execute("PRAGMA table_info(files)")}:
        db.execute("ALTER TABLE files ADD COLUMN kind TEXT NOT NULL DEFAULT 'photo'")
    return db


def record(db, digest, path, kind, status, faces=0, error=None):
    db.execute("INSERT OR REPLACE INTO files (hash, path, status, face_count, error, processed_at, kind) "
               "VALUES (?,?,?,?,?,datetime('now'),?)", (digest, path, status, faces, error and error[:500], kind))
    db.commit()


def finalize(api: str, event: str, token: str, db: sqlite3.Connection) -> int:
    n = lambda k: db.execute("SELECT count(*) FROM files WHERE status='done' AND kind=?", (k,)).fetchone()[0]
    photos, videos = n("photo"), n("video")
    faces = db.execute("SELECT COALESCE(sum(face_count),0) FROM files WHERE status='done'").fetchone()[0]
    r = post(f"{api}/api/events/{event}/finalize", token, json={"photos": photos, "videos": videos, "faces": faces})
    if r.status_code == 200:
        print(f"VERIFIED: {photos} photos, {videos} videos, {faces} faces on the server. "
              "Event is READY - you can switch this laptop off.")
        return 0
    print(f"MISMATCH (event NOT marked ready): {r.text}", file=sys.stderr)
    return 2


def process(args) -> int:
    api, token = args.api.rstrip("/"), args.token
    db = open_db(args.db)
    if args.retry_failed:
        db.execute("DELETE FROM files WHERE status='failed'")
        db.commit()
    files = sorted(os.path.join(d, n) for d, _, ns in os.walk(args.dir) for n in ns)
    kind_of = lambda p: ("photo" if os.path.splitext(p)[1].lower() in PHOTO_EXT
                         else "video" if os.path.splitext(p)[1].lower() in VIDEO_EXT else None)
    todo = [(p, kind_of(p)) for p in files if kind_of(p)]

    engine = FaceEngine()
    stats = {"faces": 0, "uploaded": 0, "failed": 0, "skipped": 0}
    bar = tqdm(total=len(todo), unit="file")
    pending: deque = deque()  # uploads overlap with the next file's CPU work

    def settle(item):
        fut, digest, path, kind, cleanup = item
        try:
            res = fut.result()
            record(db, digest, path, kind, "done", res["faces"])
            stats["uploaded"] += 1
            stats["faces"] += res["faces"]
        except Fatal:
            raise
        except Exception as e:
            record(db, digest, path, kind, "failed", error=str(e))
            stats["failed"] += 1
        finally:
            if cleanup:
                shutil.rmtree(cleanup, ignore_errors=True)
        bar.set_postfix(stats)
        bar.update(1)

    def fail_now(digest, path, kind, why):
        record(db, digest, path, kind, "failed", error=why)
        stats["failed"] += 1
        bar.update(1)

    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            for path, kind in todo:
                try:
                    digest = sha256(path)
                except OSError as e:
                    print(f"cannot read {path}: {e}", file=sys.stderr)
                    stats["failed"] += 1
                    bar.update(1)
                    continue
                row = db.execute("SELECT status FROM files WHERE hash=?", (digest,)).fetchone()
                if (row and row[0] == "done") or any(p[1] == digest for p in pending):
                    stats["skipped"] += 1  # uploaded before, or byte-identical to a file already in flight
                    bar.update(1)
                    continue
                try:
                    if kind == "photo":
                        meta, parts, cleanup = prepare_photo(path, engine)
                    else:
                        meta, parts, cleanup = prepare_video(path, engine, args.qsv, args.force)
                except Exception as e:  # corrupt / unsupported / too long
                    fail_now(digest, path, kind, f"prepare: {e}")
                    continue
                pending.append((pool.submit(upload, api, args.event, token, digest, meta, parts), digest, path, kind, cleanup))
                while len(pending) >= (2 if kind == "video" else 4):
                    settle(pending.popleft())
            while pending:
                settle(pending.popleft())
        except Fatal as e:
            bar.close()
            print(f"ABORTED: {e}", file=sys.stderr)
            return 1
    bar.close()
    print(f"done: uploaded {stats['uploaded']}, already done {stats['skipped']}, failed {stats['failed']}, new faces {stats['faces']}")
    if stats["failed"]:
        print(f"{stats['failed']} failed - fix or remove them and re-run (--retry-failed). Not finalizing.", file=sys.stderr)
        return 3
    try:
        return finalize(api, args.event, token, db)
    except Fatal as e:
        print(f"ABORTED: {e}", file=sys.stderr)
        return 1


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("process", "finalize"):
        p = sub.add_parser(name)
        if name == "process":
            p.add_argument("dir")
            p.add_argument("--retry-failed", action="store_true")
            p.add_argument("--qsv", action="store_true", help="hardware H.264 encode on Intel (h264_qsv)")
            p.add_argument("--force", action="store_true", help="allow videos over 10 min / 1 GB")
        p.add_argument("--event", required=True, help="event id (UUID)")
        p.add_argument("--api", default=os.environ.get("SNAPFIND_API", "http://localhost:3000"))
        p.add_argument("--token", default=os.environ.get("SNAPFIND_TOKEN"))
        p.add_argument("--db", default=None, help="progress file (default: processing-<event>.db)")
    args = ap.parse_args()
    if not args.token:
        ap.error("upload token required (--token or SNAPFIND_TOKEN)")
    args.db = args.db or f"processing-{args.event}.db"
    if args.cmd == "process":
        sys.exit(process(args))
    sys.exit(finalize(args.api.rstrip("/"), args.event, args.token, open_db(args.db)))


if __name__ == "__main__":
    main()
