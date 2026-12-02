"""Face detection + embedding. Same code runs on the laptop (processor) and the VPS (face-svc)."""
from .pipeline import Face, FaceEngine, load_image

__all__ = ["Face", "FaceEngine", "load_image"]
