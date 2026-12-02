"""Self-check: python tests/test_face.py   (needs the model at $SNAPFIND_MODELS)"""
import os
import sys
import cv2
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from face import FaceEngine, load_image

A = os.path.join(os.path.dirname(__file__), "assets")
eng = FaceEngine()

group = eng.analyze(load_image(os.path.join(A, "group.jpg")), 640)
print("group faces:", len(group), [round(f.score, 2) for f in group])
assert len(group) == 6, "t1.jpg contains 6 faces"
assert all(abs(np.linalg.norm(f.embedding) - 1) < 1e-4 for f in group), "embeddings must be unit length"

# the asset is a tight 112px crop; the detector needs head-and-shoulders context, so pad it
img = cv2.copyMakeBorder(load_image(os.path.join(A, "single.png")), 90, 90, 90, 90, cv2.BORDER_REPLICATE)
base = eng.analyze(img)
assert len(base) == 1, f"single.png should have exactly one face, got {len(base)}"
ref = base[0].embedding

# same person under photo-like perturbations must stay close
variants = {
    "flip": cv2.flip(img, 1),
    "dark": cv2.convertScaleAbs(img, alpha=0.6, beta=-10),
    "blur": cv2.GaussianBlur(img, (7, 7), 0),
    "small": cv2.resize(img, None, fx=0.6, fy=0.6),
    "jpeg": cv2.imdecode(cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 30])[1], 1),
}
same = {}
for name, v in variants.items():
    f = eng.analyze(v)
    assert len(f) == 1, f"{name}: expected 1 face, got {len(f)}"
    same[name] = float(ref @ f[0].embedding)
print("same-person cosine:", {k: round(v, 3) for k, v in same.items()})
diff = [float(ref @ f.embedding) for f in group]
print("different-people cosine: max %.3f" % max(diff))
assert min(same.values()) > 0.6, "same person should score > 0.6"
assert max(diff) < 0.35, "different people should score < 0.35"
assert min(same.values()) - max(diff) > 0.3, "need a clear margin between same/different"
print("OK")

