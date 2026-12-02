"""ArcFace (w600k_r50.onnx) embedder + 5-point alignment."""
import cv2
import numpy as np
import onnxruntime as ort

# standard ArcFace 112x112 landmark template
DST = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
                [41.5493, 92.3655], [70.7299, 92.2041]], np.float32)


def align(img: np.ndarray, kps: np.ndarray) -> np.ndarray:
    m, _ = cv2.estimateAffinePartial2D(kps.astype(np.float32), DST, method=cv2.LMEDS)
    return cv2.warpAffine(img, m, (112, 112), borderValue=0.0)


class Embedder:
    def __init__(self, path: str, threads: int = 0):
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        if threads:
            opts.intra_op_num_threads = threads
        self.sess = ort.InferenceSession(path, opts, providers=["CPUExecutionProvider"])
        self.input = self.sess.get_inputs()[0].name

    def embed(self, crops: list[np.ndarray]) -> np.ndarray:
        """Aligned 112x112 BGR crops -> L2-normalised [N,512] float32."""
        blob = cv2.dnn.blobFromImages(crops, 1 / 127.5, (112, 112), (127.5,) * 3, swapRB=True)
        e = self.sess.run(None, {self.input: blob})[0].astype(np.float32)
        return e / np.linalg.norm(e, axis=1, keepdims=True)

