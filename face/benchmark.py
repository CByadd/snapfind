"""Timing benchmark: python benchmark.py [N] [image-or-dir ...]   (defaults: 100 x tests/assets/group.jpg)"""
import glob, os, statistics, sys, time
from face import FaceEngine, load_image

n = int(sys.argv[1]) if len(sys.argv) > 1 else 100
srcs = sys.argv[2:] or [os.path.join(os.path.dirname(__file__), "tests", "assets", "group.jpg")]
paths = [p for s in srcs for p in (glob.glob(os.path.join(s, "*")) if os.path.isdir(s) else [s])]
eng = FaceEngine()
eng.analyze(load_image(paths[0]))  # warm-up

for det_size in (640, 1280):
    times, faces, t_dec = [], 0, 0.0
    t0 = time.perf_counter()
    for i in range(n):
        p = paths[i % len(paths)]
        t = time.perf_counter()
        img = load_image(p)
        t_dec += time.perf_counter() - t
        t = time.perf_counter()
        faces += len(eng.analyze(img, det_size))
        times.append(time.perf_counter() - t)
    wall = time.perf_counter() - t0
    times.sort()
    print(f"det={det_size}: {n} images, {faces} faces | analyze p50 {statistics.median(times)*1000:.0f} ms "
          f"p95 {times[int(n*.95)-1]*1000:.0f} ms | decode avg {t_dec/n*1000:.0f} ms | {n/wall:.2f} img/s")
