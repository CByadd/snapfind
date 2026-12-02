# Benchmarks

## Phase 3 — face pipeline (laptop, CPU only)

Samsung Galaxy Book (12 logical cores), onnxruntime 1.30, model `buffalo_l` (SCRFD `det_10g` + ArcFace `w600k_r50`).
Test image: `face/tests/assets/group.jpg` (1280×720-ish, 6 faces) repeated 100× — **timing only**, not a real-event sample.
Reproduce: `python face/benchmark.py 100 [dir-of-photos]`.

| Stage | Time |
|---|---|
| Decode (Pillow, EXIF rotate) | ~26 ms |
| Detect, `det_size=640` | ~160–195 ms |
| Embed, per face | ~150 ms (batching doesn't help) |
| **Whole 6-face photo, det 640** | **p50 1.8 s**, p95 2.1 s (0.54 img/s) |
| Whole 6-face photo, det 1280 | p50 2.3 s, p95 2.6 s |

`intra_op_num_threads` 4 / 8 / default made no useful difference.

### What this means

- **Embedding dominates**: ~150 ms × faces. A typical event photo has ~3 faces → ~0.6 s/photo → **10k photos ≈ 1.7 h** on the laptop. Acceptable for a one-off batch.
- **Selfie search** = decode + detect + 1 embedding ≈ **0.35 s of CPU on this laptop**. One worker ≈ 3 searches/s here. The Oracle Ampere A1 is likely slower per core; **must be measured on the real box** (Phase 8/9). Not yet done — the VPS isn't provisioned.
- If selfie throughput is short, the cheapest lever is the smaller `buffalo_s` model (MobileFaceNet embedder, roughly an order of magnitude faster, slightly less accurate). Same model must then be used by processor and service, and the whole event re-processed. Not adopted: no evidence yet that it's needed.

## Accuracy self-check (`face/tests/test_face.py`)

| Check | Result |
|---|---|
| Faces found in 6-person group photo | 6/6, scores 0.87–0.92 |
| Same person under flip / darkening / blur / downscale / JPEG q30 | cosine 0.94–0.99 |
| Different people (1 vs 6 others) | max cosine 0.135 |

These perturbations are of one photo, so the same-person numbers are optimistic. The real threshold comes from labelled event photos in Phase 4 (`eval.py`).

## Notes

- `single.png` in the assets is a tight 112 px crop; the detector found nothing until it was padded with context. Real selfies (head and shoulders) are fine; the selfie endpoint should tell users to include their shoulders if no face is found.
- Model licence: InsightFace pretrained models are non-commercial. Fine for free college events.

## Phase 4 — pgvector search

- **Search latency**: 30,000 random faces in one event, exact scan (no ANN index), `searchEvent()` p50 **101 ms**, max 120 ms — measured on **PGlite (Postgres in WASM)**, which is slower than native Postgres; treat as an upper bound. Reproduce: `npx tsx --env-file=.env apps/api/scripts/bench-search.ts 30000`. Re-measure on the Oracle box (Phase 8).
- **Correctness** (`apps/api/test/api.test.ts`, phase 4 test): per-event isolation in both directions, one row per photo/video, ranking by similarity, video moments listed, two-people photo returned once, threshold behaviour, embeddings validated on upload (512 dims, unit length), no embeddings in any response.
- **Threshold**: `MATCH_THRESHOLD` defaults to **0.40**, which is **not calibrated**. `face/eval.py <dir/person/images>` prints FAR/FRR per threshold and a suggestion. A smoke run on 6 faces cropped from the sample group photo (+flip/darken/blur) gave genuine ≥ 0.84 and impostor ≤ 0.25 — too small and too easy to set a threshold from. **Needs ~20 real people × 5+ photos (mix of selfies and event shots) from the college.**

## Phase 8 — end-to-end search load (laptop, everything on one machine)

`apps/api/scripts/load-test.ts`: real stack (API + face-svc + DB) with **30,048 faces** in the event, real selfie, requests through HTTP.
**Caveats:** API, face-svc, the load generator *and* the dev DB (PGlite/WASM) all share this one 12-thread laptop, and it is not the Oracle ARM box. These numbers show the shape of the system, not the production capacity. Re-run on the VPS (Phase 9 runbook) before the first live event.

| Setup | Result |
|---|---|
| 1 face worker (3 threads), 40 searches, concurrency 4 | 40×200, **2.55 req/s**, p50 1.55 s, p95 1.71 s |
| 1 face worker, 80 searches, concurrency **16** (overload; queue limit 8) | 8×200, **71×503 "busy"** returned in milliseconds, 1×500 (see below) |
| 3 face workers × 2 threads, 90 searches, concurrency 8 | 90×200, **3.70 req/s**, p50 2.1 s, p95 3.1 s |

- One search costs ≈ 0.39 s of face-svc time, matching the Phase 3 estimate; vector search over 30k faces was ~100 ms of it.
- Target from the plan was ~2 searches/s sustained with p95 < 5 s: **met on this laptop with a single face worker.** The Oracle A1 cores are slower, so expect to need 2–4 workers there.
- **Back-pressure works**: under 4× overload the service sheds load immediately (503 → the student page retries quietly after 3 s) instead of building an unbounded queue.
- The single 500 was `ECONNRESET` between the API and the **dev-only PGlite socket** under 16 concurrent clients. It doesn't apply to real Postgres, but the student page will simply show "try again" if it ever happens.
- Not measured: 10,000 real photos (only the 30k-face scan), memory per face worker, 500-search bursts, native Postgres timings. All belong to the Oracle dry run.
