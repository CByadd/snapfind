"""SCRFD face detector (insightface det_10g.onnx) run directly on onnxruntime."""
import cv2
import numpy as np
import onnxruntime as ort

STRIDES = (8, 16, 32)
ANCHORS = 2  # per location


def _nms(dets: np.ndarray, thresh: float) -> list[int]:
    x1, y1, x2, y2, s = dets.T
    areas = (x2 - x1 + 1) * (y2 - y1 + 1)
    order, keep = s.argsort()[::-1], []
    while order.size:
        i = order[0]
        keep.append(i)
        xx1, yy1 = np.maximum(x1[i], x1[order[1:]]), np.maximum(y1[i], y1[order[1:]])
        xx2, yy2 = np.minimum(x2[i], x2[order[1:]]), np.minimum(y2[i], y2[order[1:]])
        inter = np.maximum(0, xx2 - xx1 + 1) * np.maximum(0, yy2 - yy1 + 1)
        order = order[1:][inter / (areas[i] + areas[order[1:]] - inter) <= thresh]
    return keep


class Detector:
    def __init__(self, path: str, threads: int = 0):
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        if threads:
            opts.intra_op_num_threads = threads
        self.sess = ort.InferenceSession(path, opts, providers=["CPUExecutionProvider"])
        self.input = self.sess.get_inputs()[0].name
        self.outputs = [o.name for o in self.sess.get_outputs()]
        assert len(self.outputs) == 9, "expected SCRFD with keypoints (det_10g)"

    def detect(self, img: np.ndarray, size: int = 640, thresh: float = 0.5):
        """Returns (boxes[N,5] x1,y1,x2,y2,score ; kps[N,5,2]) in original image coordinates."""
        h, w = img.shape[:2]
        scale = size / max(h, w)
        nw, nh = max(1, int(w * scale)), max(1, int(h * scale))
        canvas = np.zeros((size, size, 3), np.uint8)
        canvas[:nh, :nw] = cv2.resize(img, (nw, nh))
        blob = cv2.dnn.blobFromImage(canvas, 1 / 128.0, (size, size), (127.5,) * 3, swapRB=True)
        outs = self.sess.run(self.outputs, {self.input: blob})

        boxes, kpss = [], []
        for i, stride in enumerate(STRIDES):
            scores, bbox, kps = outs[i].reshape(-1), outs[i + 3] * stride, outs[i + 6] * stride
            g = size // stride
            centers = (np.stack(np.mgrid[:g, :g][::-1], -1).astype(np.float32) * stride).reshape(-1, 2)
            centers = np.repeat(centers, ANCHORS, axis=0)
            pos = scores >= thresh
            c, b, k = centers[pos], bbox[pos], kps[pos]
            x1y1, x2y2 = c - b[:, :2], c + b[:, 2:]
            boxes.append(np.hstack([x1y1, x2y2, scores[pos, None]]))
            kpss.append((c[:, None, :] + k.reshape(-1, 5, 2)))
        boxes, kpss = np.vstack(boxes), np.vstack(kpss)
        if not len(boxes):
            return np.zeros((0, 5), np.float32), np.zeros((0, 5, 2), np.float32)
        keep = _nms(boxes, 0.4)
        boxes, kpss = boxes[keep], kpss[keep]
        boxes[:, :4] /= scale
        return boxes, kpss / scale

