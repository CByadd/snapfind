"""python tests/test_video.py   -- tracking logic (synthetic) + real ffmpeg video through the real model"""
import os
import subprocess
import sys
import tempfile
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from face import Face
import video

rng = np.random.default_rng(0)
unit = lambda v: v / np.linalg.norm(v)
A, B = unit(rng.normal(size=512)), unit(rng.normal(size=512))
near = lambda v: unit(v + rng.normal(size=512) * 0.02)
frame = np.zeros((200, 200, 3), np.uint8)
mk = lambda e, size=40, score=0.9: Face(10, 10, size, size, score, e.astype(np.float32))

# --- synthetic: A at 0-2s, B at 1-3s, A leaves for 6s and comes back at 9s, 10s
s = [(0, [mk(A)]), (1000, [mk(near(A)), mk(B)]), (2000, [mk(near(A), 80), mk(near(B))]), (3000, [mk(near(B))]),
     (9000, [mk(near(A))]), (10000, [mk(near(A))])]
ap = video.track(((ms, f, frame) for ms, f in s))
spans = [(a.start_ms, a.end_ms) for a in ap]
print("synthetic appearances:", spans)
assert spans == [(0, 3000), (1000, 4000), (9000, 11000)], spans   # A, B, A again (gap > 3 s splits)
assert ap[0].face.w == 80, "best-quality (largest, most confident) face represents the appearance"
assert all(a.thumb[:2] == b"\xff\xd8" for a in ap), "thumbnails are JPEGs"
assert video.track([]) == []

# --- real video: group photo 4 s, black 5 s, group photo 4 s  -> each of the 6 people appears twice
if subprocess.run(["ffmpeg", "-version"], capture_output=True).returncode:
    sys.exit("ffmpeg not found")
from face import FaceEngine
assets = os.path.join(os.path.dirname(__file__), "assets", "group.jpg")
with tempfile.TemporaryDirectory() as d:
    src, out = os.path.join(d, "src.mp4"), os.path.join(d, "out.mp4")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-loop", "1", "-framerate", "10", "-t", "4", "-i", assets,
                    "-f", "lavfi", "-t", "5", "-i", "color=c=black:s=1280x886:r=10",
                    "-loop", "1", "-framerate", "10", "-t", "4", "-i", assets,
                    "-filter_complex", "[0][1][2]concat=n=3:v=1:a=0,format=yuv420p", src], check=True)
    video.transcode(src, out)
    info = video.probe(out)
    print("transcoded:", info)
    assert info["height"] <= 1080 and info["width"] <= 1920 and abs(info["duration_ms"] - 13000) < 600
    aps = video.appearances(out, FaceEngine())
    print("real video appearances:", [(a.start_ms, a.end_ms) for a in aps])
    assert len(aps) == 12, f"6 people x 2 stretches, got {len(aps)}"
    firsts = sorted(a.start_ms for a in aps)
    assert firsts[:6] == [0] * 6 and all(8500 <= x <= 9500 for x in firsts[6:]), firsts
    assert all(3500 <= a.end_ms - a.start_ms <= 4600 for a in aps)
print("OK")
