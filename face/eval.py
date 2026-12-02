"""Pick MATCH_THRESHOLD from labelled photos.

    python eval.py <dir>        # <dir>/<person>/<image files>, >= 2 images per person, ideally 20+ people

Embeds the largest face in each image, compares every pair, and prints false-accept / false-reject rates
per threshold plus the lowest threshold whose false-accept rate is <= --far (default 0.1%).
Use real photos from the target event type (selfies vs. event shots) - synthetic perturbations are optimistic.
"""
import argparse
import glob
import itertools
import os
import sys
import numpy as np
from face import FaceEngine, load_image

ap = argparse.ArgumentParser()
ap.add_argument("dir")
ap.add_argument("--far", type=float, default=0.001)
args = ap.parse_args()

eng = FaceEngine()
embs, labels = [], []
for person in sorted(os.listdir(args.dir)):
    for path in sorted(glob.glob(os.path.join(args.dir, person, "*"))):
        try:
            faces = eng.analyze(load_image(path))
        except Exception as e:  # unreadable file: report, keep going
            print("skip", path, e, file=sys.stderr)
            continue
        if not faces:
            print("no face:", path, file=sys.stderr)
            continue
        embs.append(max(faces, key=lambda f: f.w * f.h).embedding)
        labels.append(person)

E, L = np.stack(embs), np.array(labels)
sims = E @ E.T
iu = np.triu_indices(len(L), 1)
same = (L[:, None] == L[None, :])[iu]
s, gen, imp = sims[iu], sims[iu][same], sims[iu][~same]
assert len(gen) and len(imp), "need >= 2 people and >= 2 images for at least one person"
print(f"{len(set(L))} people, {len(L)} images | genuine pairs {len(gen)}, impostor pairs {len(imp)}")
print(f"genuine  cosine: min {gen.min():.3f} p5 {np.percentile(gen, 5):.3f} median {np.median(gen):.3f}")
print(f"impostor cosine: max {imp.max():.3f} p99.9 {np.percentile(imp, 99.9):.3f} median {np.median(imp):.3f}")
print("threshold  false-accept  false-reject")
pick = None
for t in np.arange(0.20, 0.71, 0.05):
    far, frr = (imp >= t).mean(), (gen < t).mean()
    print(f"  {t:.2f}     {far:9.4%}   {frr:9.4%}")
    if pick is None and far <= args.far:
        pick = t
print(f"suggested MATCH_THRESHOLD >= {pick:.2f} (lowest tested with FAR <= {args.far:.2%})" if pick else
      "no tested threshold reaches the target FAR - need better data or a stricter --far")
