"""Geometry shared by preview, dispatch and composition. Pillow only."""
import math
from PIL import Image, ImageOps


def grid(size, count, columns, percent, ratio=None):
    """Cover the source on an integer lattice without scaling it."""
    width, height = size
    if not (1 <= count <= 64 and 0 <= percent <= 50 and min(size) > 0
            and max(size) <= 32768 and width*height <= 48_000_000):
        raise ValueError('Invalid grid')
    if columns and (columns < 1 or count % columns):
        raise ValueError('Invalid column count')
    factor = 1 - percent/100
    if ratio:
        a, b = ratio
        g = math.gcd(a,b)
        a,b = a//g,b//g
    choices = []
    empty = False
    for cols in ([columns] if columns else range(1,count+1)):
        if count % cols:
            continue
        rows = count//cols
        x = width/(1+(cols-1)*factor)
        y = height/(1+(rows-1)*factor)
        if ratio:
            scale = math.ceil(max(x/a,y/b))
            w,h = a*scale,b*scale
        else:
            w,h = math.ceil(x),math.ceil(y)
        def axis(n, length, original):
            # Round absolute positions, not the stride, to avoid cumulative drift.
            span = original-length if not ratio and percent else max(original-length,round((n-1)*length*factor))
            return [round(i*span/(n-1)) if n>1 else 0 for i in range(n)]
        xs,ys = axis(cols,w,width),axis(rows,h,height)
        full = [xs[-1]+w,ys[-1]+h]
        left,top = (full[0]-width)//2,(full[1]-height)//2
        if (w*h*count > 96*1024**2 or w*h > 48_000_000 or max(full)>32768
                or full[0]*full[1]>52_000_000 or len(set(xs))!=cols or len(set(ys))!=rows):
            continue
        if full[0]-width-left >= w or full[1]-height-top >= h:
            empty = True
            continue
        plan = dict(original=list(size), size=list(size), tile=[w,h], count=count,
                    xs=xs, ys=ys, padded=full, offset=[left,top], percent=percent,
                    boxes=[[u-left,v-top,w,h] for v in ys for u in xs])
        score = abs(math.log((x/y)/(a/b if ratio else 1)))
        choices.append((score,plan))
    if not choices:
        if empty:
            raise ValueError('empty_tile')
        raise ValueError('Excessive padding or pixel budget')
    return min(choices,key=lambda item:item[0])[1]


def padded(image, plan):
    if 'padded' not in plan or list(image.size)==plan['padded']:
        return image
    w,h = plan['padded']
    x,y = plan['offset']
    right,bottom = x+image.width,y+image.height
    result = Image.new(image.mode,(w,h))
    result.paste(image,(x,y))
    for src,dst,length in [(0,0,x),(image.width-1,right,w-right)]:
        if length:
            result.paste(image.crop((src,0,src+1,image.height)).resize((length,image.height)),(dst,y))
    for src,dst,length in [(y,0,y),(bottom-1,bottom,h-bottom)]:
        if length:
            result.paste(result.crop((0,src,w,src+1)).resize((w,length)),(0,dst))
    return result


def proportional(actual, target):
    w,h = actual
    tw,th = target
    return abs(w*th-h*tw) <= max(tw,th)


def deviation(actual, target):
    w,h = actual
    tw,th = target
    return abs(w*th-h*tw)/(h*tw)


def allowed(actual, target, tolerance=False):
    return proportional(actual, target) or (tolerance and deviation(actual, target) <= .01)


def inspect_output(path, max_pixels=48_000_000):
    with Image.open(path) as image:
        if image.width*image.height > max_pixels:
            raise ValueError('Oversized image')
        image.load()
        return image.size[::-1] if image.getexif().get(274) in (5,6,7,8) else image.size


def restore(path, target, tolerance=False, accepted=False, max_pixels=48_000_000):
    with Image.open(path) as src:
        if src.width*src.height > max_pixels:
            raise ValueError('Oversized image')
        image = ImageOps.exif_transpose(src).convert('RGB')
        if not accepted and not allowed(image.size, target, tolerance):
            raise ValueError('Aspect mismatch')
        # Center crop to fit without stretching.
        return ImageOps.fit(image,tuple(target),method=Image.Resampling.LANCZOS)


def layout(size, mp, width, height, overlap):
    w, h = size
    if not (256 <= min(width, height) <= max(width, height) <= 4096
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
    result = Image.new('RGB', plan.get('padded',plan['size']))
    xs, ys = plan['xs'], plan['ys']
    horizontal = list(masks(xs, w))
    for r, (y, mask) in enumerate(zip(ys, masks(ys, h))):
        strip = Image.new('RGB', (result.width, min(h, result.height)))
        for c, x in enumerate(xs):
            block = get(r*len(xs)+c)
            strip.paste(block, (x, 0), horizontal[c].resize((w, h)))
        result.paste(strip, (0, y), mask.transpose(Image.Transpose.TRANSPOSE)
                     .crop((0, 0, 1, strip.height)).resize(strip.size))
    if 'offset' in plan and result.size != tuple(plan['original']):
        x,y = plan['offset']
        return result.crop((x,y,x+plan['original'][0],y+plan['original'][1]))
    return result
