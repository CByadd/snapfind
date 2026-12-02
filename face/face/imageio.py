import io
import numpy as np
from PIL import Image, ImageOps

MAX_PIXELS = 60_000_000  # reject decompression bombs before decoding


def load_image(src) -> np.ndarray:
    """Path or bytes -> BGR uint8 array, EXIF-rotated."""
    im = Image.open(io.BytesIO(src) if isinstance(src, (bytes, bytearray)) else src)
    if im.width * im.height > MAX_PIXELS:
        raise ValueError("image too large")
    im = ImageOps.exif_transpose(im).convert("RGB")
    return np.asarray(im)[:, :, ::-1].copy()
