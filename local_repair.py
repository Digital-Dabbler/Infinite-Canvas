"""Single masked crop. Coordinates are always oriented original-image pixels."""
import base64
import io
import math

from PIL import Image, ImageChops, ImageOps

NANO = 'nano banana 3/image edit/stable-token'
NANO_ECONOMY = 'Nano Banana 3 Edit Economy'
NANO_EDIT_MODELS = (NANO_ECONOMY, NANO)
NANO_RATIOS = ('1:1','1:4','4:1','1:8','8:1','2:3','3:2','3:4','4:3','4:5','5:4','9:16','16:9','21:9')
# Preserve old geometry and version signatures for in-flight GPT repairs only.
LEGACY_MODELS = tuple(f'gpt-image-{version}/{variant}/image-to-image/stable-token'
               for version in ('2.5', '2.6') for variant in ('sunburst', 'flare'))
LEGACY_RATIOS = ('1:1','1:2','2:1','1:3','3:1','2:3','3:2','3:4','4:3','4:5','5:4','9:16','21:9','9:21','16:9')


def parts(ratio):
    a,b = map(int, ratio.split(':'))
    g = math.gcd(a,b)
    return a//g,b//g


def plan(size, body):
    nano = body.model in NANO_EDIT_MODELS
    if body.provider_id != 'runninghub' or not (nano or body.model in LEGACY_MODELS):
        raise ValueError('Unsupported mask model')
    tiers = ('1K','2K','4K','8K') if nano else ('1k','2k','4k')
    width,height = size
    l,t,r,b = body.region
    if not (0 <= l < r <= width and 0 <= t < b <= height and width*height <= 48_000_000
            and max(size) <= 32768 and body.resolution in tiers):
        raise ValueError('Invalid crop')
    def extent(n):
        return max(n+2*body.feather, math.ceil(n*(100+body.context)/100))
    x,y = extent(r-l),extent(b-t)
    ratio = body.aspect_ratio
    if nano and ratio == 'auto':
        a,c = parts(f'{x}:{y}')
        ratio = f'{a}:{c}'
    elif nano and ratio not in NANO_RATIOS:
        raise ValueError('Unsupported ratio')
    elif not nano and ratio == 'auto':
        def waste(value):
            a,c = parts(value)
            return abs(math.log(x*c/(y*a)))
        ratio = min(LEGACY_RATIOS,key=waste)
    if not nano and ratio not in LEGACY_RATIOS:
        raise ValueError('Unsupported ratio')
    a,c = parts(ratio)
    scale = math.ceil(max(x/a,y/c))
    w,h = a*scale,c*scale
    def origin(center, length, total):
        return max(min(0,total-length),min(max(0,total-length),(center-length)//2))
    left,top = origin(l+r,w,width),origin(t+b,h,height)
    padded = [max(width,w),max(height,h)]
    if w*h > 48_000_000 or max(padded)>32768 or math.prod(padded)>52_000_000:
        raise ValueError('Crop too large')
    geometry = dict(local=True, original=list(size), size=list(size), tile=[w,h], count=1,
                    boxes=[[left,top,w,h]], xs=[max(0,left)], ys=[max(0,top)],
                    padded=padded, offset=[max(0,-left),max(0,-top)],
                    region=list(body.region), feather=body.feather, ratio=ratio)
    if nano:
        return dict(geometry, aspect_ratio=body.aspect_ratio, resolution=body.resolution,
                    explicit=False, thinkingLevel=body.thinking_level)
    # 2.6 takes a literal size. Keep the exact ratio on its 16-pixel grid.
    edge = {'1k':1024,'2k':2048,'4k':3840}[body.resolution]
    unit = 16*max(math.ceil(math.sqrt(655360/(a*c))/16),
                  min(round(edge/(16*max(a,c))),3840//(16*max(a,c)),
                      math.floor(math.sqrt(8294400/(a*c))/16)))
    explicit = body.model.startswith('gpt-image-2.6/')
    return dict(geometry, aspect_ratio=ratio, resolution=body.resolution, explicit=explicit,
                request_size=[a*unit,c*unit])


def decode_mask(encoded, p):
    with Image.open(io.BytesIO(base64.b64decode(encoded,validate=True)),formats=['PNG']) as source:
        if source.size != tuple(p['original']):
            raise ValueError('Mask dimensions changed')
        mask = source.convert('L').point(lambda v: 255 if v>127 else 0)
    if mask.getbbox() != tuple(p['region']):
        raise ValueError('Mask bounds changed')
    x,y,w,h = p['boxes'][0]
    return mask.crop((x,y,x+w,y+h))


def fade(mask, radius):
    """Outward linear falloff by horizontal, vertical and diagonal distance.

    Binary strides propagate the maximum weight in logarithmic passes.
    Zero padding prevents wraparound at image boundaries.
    """
    if not radius:
        return mask
    # Work only on the painted bounds plus the transition band, not all context.
    l,t,r,b = mask.getbbox()
    box = max(0,l-radius),max(0,t-radius),min(mask.width,r+radius),min(mask.height,b+radius)
    field = mask.crop(box)
    for dx,dy in ((1,0),(0,1),(1,1),(1,-1)):
        distance = math.hypot(dx,dy)
        step = 1
        while step*distance < radius:
            decay = math.ceil(255*distance*step/radius)
            shifted = field.point(lambda n: max(0,n-decay))
            for sign in (-1,1):
                x,y = sign*dx*step,sign*dy*step
                other = shifted.crop((x,y,x+field.width,y+field.height))
                field = ImageChops.lighter(field,other)
            step *= 2
    alpha = Image.new('L',mask.size)
    alpha.paste(field,box)
    return alpha


def compose(path, mask_path, result, p):
    with Image.open(path) as source:
        original = ImageOps.exif_transpose(source).convert('RGBA')
    with Image.open(mask_path) as mask:
        alpha = fade(mask.convert('L'),p['feather'])
    original.paste(result.convert('RGBA'),tuple(p['boxes'][0][:2]),alpha)
    return original
