"""Video -> face "appearances": sample frames, detect + embed, then link faces across frames into tracks.

A 10-minute clip sampled at 1 fps is ~600 frames and thousands of raw faces, most of them the same people
over and over. Tracking collapses that to one appearance per person per continuous stretch (a few dozen),
keeping the best-quality face as the searchable embedding and its frame as the thumbnail.

ponytail: greedy frame-to-frame matching on cosine similarity. A hard cut or a long occlusion splits one person into two
appearances (harmless: the student just sees two moments). Upgrade to ByteTrack only if results look fragmented.
"""
import json
import math
import subprocess
from dataclasses import dataclass
import cv2
import numpy as np
from face import Face

SAMPLE_FPS = 1.0
LINK_COS = 0.6        # same person across consecutive samples
MAX_GAP_MS = 3000     # a person unseen this long starts a new appearance when they return
THUMB_EDGE = 240


@dataclass
class Appearance:
    start_ms: int
    end_ms: int
    face: Face            # best-quality face of the stretch (searchable embedding + box)
    thumb: bytes          # JPEG crop of that face


class _Track:
    def __init__(self, ms: int, face: Face, thumb):
        self.start = self.last = ms
        self.sum = face.embedding.copy()
        self.best, self.best_q, self.thumb = face, face.score * face.w * face.h, thumb

    @property
    def mean(self) -> np.ndarray:
        return self.sum / np.linalg.norm(self.sum)

    def add(self, ms: int, face: Face, thumb):
        self.last = ms
        self.sum += face.embedding
        q = face.score * face.w * face.h
        if q > self.best_q:
            self.best, self.best_q, self.thumb = face, q, thumb

    def done(self, step_ms: int) -> Appearance:
        # the face is visible until the next sample, so a one-frame appearance still lasts a sample interval
        return Appearance(self.start, self.last + step_ms, self.best, self.thumb)


def crop_jpeg(frame: np.ndarray, f: Face) -> bytes:
    m = int(max(f.w, f.h) * 0.4)
    y0, x0 = max(0, f.y - m), max(0, f.x - m)
    crop = frame[y0: f.y + f.h + m, x0: f.x + f.w + m]
    s = THUMB_EDGE / max(crop.shape[:2])
    if s < 1:
        crop = cv2.resize(crop, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    return cv2.imencode(".jpg", crop, [cv2.IMWRITE_JPEG_QUALITY, 85])[1].tobytes()


def track(samples, step_ms: int = int(1000 / SAMPLE_FPS)) -> list[Appearance]:
    """samples: iterable of (ms, [Face], frame). Returns appearances ordered by start time."""
    open_tracks: list[_Track] = []
    out: list[Appearance] = []
    for ms, faces, frame in samples:
        for t in [t for t in open_tracks if ms - t.last > MAX_GAP_MS]:
            out.append(t.done(step_ms))
            open_tracks.remove(t)
        pairs = sorted(((float(t.mean @ f.embedding), ti, fi)
                        for ti, t in enumerate(open_tracks) for fi, f in enumerate(faces)), reverse=True)
        used_t, used_f = set(), set()
        for sim, ti, fi in pairs:
            if sim < LINK_COS:
                break
            if ti in used_t or fi in used_f:
                continue
            used_t.add(ti), used_f.add(fi)
            open_tracks[ti].add(ms, faces[fi], crop_jpeg(frame, faces[fi]))
        for fi, f in enumerate(faces):
            if fi not in used_f:
                open_tracks.append(_Track(ms, f, crop_jpeg(frame, f)))
    out.extend(t.done(step_ms) for t in open_tracks)
    return sorted(out, key=lambda a: (a.start_ms, a.end_ms))


def sample_frames(path: str, engine, fps: float = SAMPLE_FPS, det_size: int = 640):
    """Yield (ms, faces, frame) about `fps` times per second."""
    cap = cv2.VideoCapture(path)
    native = cap.get(cv2.CAP_PROP_FPS)
    native = native if native and math.isfinite(native) and native > 0 else 30.0
    step = native / fps
    idx, nxt = 0, 0.0
    try:
        while cap.grab():
            if idx >= nxt:
                ok, frame = cap.retrieve()
                if ok:
                    yield int(idx / native * 1000), engine.analyze(frame, det_size), frame
                nxt += step
            idx += 1
    finally:
        cap.release()


def appearances(path: str, engine, **kw) -> list[Appearance]:
    return track(sample_frames(path, engine, **kw))


def probe(path: str) -> dict:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=width,height:format=duration", "-of", "json", path],
                       capture_output=True, text=True, check=True)
    d = json.loads(r.stdout)
    return {"width": d["streams"][0]["width"], "height": d["streams"][0]["height"],
            "duration_ms": int(float(d["format"]["duration"]) * 1000)}


def transcode(src: str, dst: str, qsv: bool = False) -> None:
    """<=1080p H.264 + AAC, never upscaled, moov atom first so the browser can start playing before it has all of it.
    ffmpeg applies the phone's rotation flag itself, so what we sample and what students watch are the same pixels."""
    scale = "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
    enc = ["-c:v", "h264_qsv", "-global_quality", "23"] if qsv else ["-c:v", "libx264", "-crf", "23", "-preset", "veryfast"]
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", src, "-vf", scale, *enc, "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", dst], check=True)
