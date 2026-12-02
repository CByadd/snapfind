import os
from contextlib import asynccontextmanager
from concurrent.futures import ThreadPoolExecutor
import asyncio
from fastapi import FastAPI, File, HTTPException, UploadFile
from face import FaceEngine, load_image

# Internal service: bind to 127.0.0.1 only. No auth — the Node API is its only client.
MAX_BYTES = 8 << 20
MAX_QUEUE = int(os.environ.get("FACE_QUEUE", 8))  # in-flight + waiting per process; beyond that -> 503

engine: FaceEngine
pool = ThreadPoolExecutor(max_workers=1)  # one inference at a time per process; scale with uvicorn --workers
pending = 0


@asynccontextmanager
async def lifespan(_: FastAPI):
    global engine
    engine = FaceEngine(threads=int(os.environ.get("FACE_THREADS", 0)))
    yield


app = FastAPI(lifespan=lifespan)


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/embed")
async def embed(image: UploadFile = File(...), det_size: int = 640):
    """Selfie bytes in, faces + embeddings out. Image is decoded in memory and never written to disk."""
    global pending
    if det_size not in (320, 640, 1280):
        raise HTTPException(400, "bad det_size")
    data = await image.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "image too large")
    if pending >= MAX_QUEUE:
        raise HTTPException(503, "busy")
    pending += 1
    try:
        def work():
            return engine.analyze(load_image(data), det_size)
        faces = await asyncio.get_running_loop().run_in_executor(pool, work)
    except ValueError:
        raise HTTPException(400, "unreadable image")
    except OSError:
        raise HTTPException(400, "unreadable image")
    finally:
        pending -= 1
    return {"faces": [{"x": f.x, "y": f.y, "w": f.w, "h": f.h, "score": f.score,
                       "embedding": f.embedding.tolist()} for f in faces]}
