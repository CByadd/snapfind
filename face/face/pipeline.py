import os
from dataclasses import dataclass
import numpy as np
from .detect import Detector
from .embed import Embedder, align
from .imageio import load_image

MODEL_DIR = os.environ.get("SNAPFIND_MODELS", r"E:\snapfind-models\buffalo_l")
MIN_SCORE = float(os.environ.get("MIN_FACE_SCORE", 0.5))
MIN_SIZE = int(os.environ.get("MIN_FACE_PX", 40))  # drop faces smaller than this (reduces false matches)


@dataclass
class Face:
    x: int
    y: int
    w: int
    h: int
    score: float
    embedding: np.ndarray  # [512] float32, unit length


class FaceEngine:
    """ponytail: model is fixed to buffalo_l; swapping for a commercially licensed model = change this class."""

    def __init__(self, model_dir: str = MODEL_DIR, threads: int = 0):
        self.det = Detector(os.path.join(model_dir, "det_10g.onnx"), threads)
        self.emb = Embedder(os.path.join(model_dir, "w600k_r50.onnx"), threads)

    def analyze(self, img: np.ndarray, det_size: int = 640) -> list[Face]:
        boxes, kps = self.det.detect(img, det_size, MIN_SCORE)
        keep = [i for i, b in enumerate(boxes) if min(b[2] - b[0], b[3] - b[1]) >= MIN_SIZE]
        if not keep:
            return []
        embs = self.emb.embed([align(img, kps[i]) for i in keep])
        return [Face(int(boxes[i][0]), int(boxes[i][1]), int(boxes[i][2] - boxes[i][0]),
                     int(boxes[i][3] - boxes[i][1]), float(boxes[i][4]), e)
                for i, e in zip(keep, embs)]
