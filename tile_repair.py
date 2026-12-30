"""Geometry shared by preview, dispatch and composition. Pillow only."""
import math
from PIL import Image, ImageOps


def layout(size, mp, width, height, overlap):
    w, h = size
    if not (256 <= min(width, height) <= max(width, height) <= 2048
            and 0 <= overlap < min(width, height) and 0 <= mp <= 32
            and 0 < w*h <= 48_000_000 and max(size) <= 32768):
        raise ValueError("Invalid dimensions or pixel budget")
    if mp and mp * 1024**2 < w*h:
        scale = math.sqrt(mp * 1024**2 / (w*h))
        w, h = (max(1, int(n * scale / 4)*4) for n in size)

    def axis(n, t):
        step = t-overlap
        end = max(0, n-t)
        return [min(end, k*step) for k in range(1 + math.ceil(end/step))]

    xs, ys = axis(w, width), axis(h, height)
    count = len(xs)*len(ys)
    if count > 64 or count*width*height > 96*1024**2:
        raise ValueError("Too many tiles")
    return dict(original=list(size), size=[w, h], tile=[width, height],
                xs=xs, ys=ys, count=count)


def read(path, size):
    with Image.open(path) as src:
        if src.width * src.height > 48_000_000:
            raise ValueError("Oversized image")
        return ImageOps.exif_transpose(src).convert("RGB").resize(size, Image.Resampling.LANCZOS)


def split(image, plan, i):
    row, col = divmod(i, len(plan['xs']))
    x, y = plan['xs'][col], plan['ys'][row]
    w, h = plan['tile']
    block = image.crop((x, y, min(x+w, image.width), min(y+h, image.height)))
    if block.size == (w, h):
        return block
    out = Image.new('RGB', (w, h))
    out.paste(block)
    a, b = block.size
    if a < w:
        out.paste(block.crop((a-1, 0, a, b)).resize((w-a, b)), (a, 0))
    if b < h:
        out.paste(out.crop((0, b-1, w, b)).resize((w, h-b)), (0, b))
    return out


def masks(starts, length):
    # Incremental normalized weights, including triple intersections.
    total = [0.] * (starts[-1]+length)
    for i, pos in enumerate(starts):
        left = starts[i-1]+length-pos if i else 0
        right = pos+length-starts[i+1] if i+1 < len(starts) else 0
        alpha = bytearray()
        for k in range(length):
            weight = min(1., (k+1)/(left+1), (length-k)/(right+1))
            total[pos+k] += weight
            alpha.append(round(255*weight/total[pos+k]))
        yield Image.frombytes('L', (length, 1), bytes(alpha))


def merge(plan, get):
    # Separable blending needs only the output and one horizontal strip.
    w, h = plan['tile']
    result = Image.new('RGB', plan['size'])
    xs, ys = plan['xs'], plan['ys']
    horizontal = list(masks(xs, w))
    for r, (y, mask) in enumerate(zip(ys, masks(ys, h))):
        strip = Image.new('RGB', (result.width, min(h, result.height)))
        for c, x in enumerate(xs):
            block = get(r*len(xs)+c)
            strip.paste(block, (x, 0), horizontal[c].resize((w, h)))
        result.paste(strip, (0, y), mask.transpose(Image.Transpose.TRANSPOSE)
                     .crop((0, 0, 1, strip.height)).resize(strip.size))
    return result
