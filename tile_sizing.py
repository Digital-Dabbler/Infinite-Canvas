"""Resolve supported model settings into the same tile plan for preview and dispatch."""
import math
import re

from tile_repair import grid, layout

# Match the canvas SIZE_MAP for common tiers. A tier is not a pixel guarantee.
PRESETS = {
    '1:1': [(1024,1024), (2048,2048), (4096,4096)],
    '3:2': [(1536,1024), (2048,1360), (3520,2352)],
    '4:3': [(1344,1008), (2048,1536), (3264,2448)],
    '16:9': [(1280,720), (2048,1152), (3840,2160)],
    '21:9': [(1280,544), (2048,880), (3840,1648)],
}
RATIOS = list(PRESETS) + ['2:3','3:4','9:16','9:21','5:4','4:5','2:1','1:2','3:1','1:3']


def values(field):
    items = field.get('options') or []
    return [str(v['value'] if isinstance(v, dict) else v) for v in items]


def pair(text):
    match = re.fullmatch(r'\s*([1-9]\d{1,4})\s*[xX×*]\s*([1-9]\d{1,4})\s*', str(text))
    return tuple(map(int, match.groups())) if match else None


def estimate(ratio, tier):
    tier = tier.lower().strip()
    a,b = map(int,ratio.split(':'))
    key = ratio if a >= b else f'{b}:{a}'
    if key in PRESETS and tier in ('1k','2k','4k'):
        dims = PRESETS[key][('1k','2k','4k').index(tier)]
        return dims if a >= b else dims[::-1]
    edge = float(tier[:-1])*1024 if re.fullmatch(r'\d(?:\.\d+)?k',tier) else int(tier) if tier.isdigit() else 1024
    return tuple(max(16,round(edge*v/max(a,b)/16)*16) for v in (a,b))


class Sizing:
    def __init__(self, api, cap):
        self.api = api
        fields = {f.get('key','').lower():f for f in cap.get('fields', [])}
        self.width, self.height = fields.get('width',{}), fields.get('height',{})
        self.size = fields.get('size',{})
        self.constraints = self.width.get('size_constraints') or {}
        self.range_size = (cap.get('display') or {}).get('size_string')
        aspect = next((fields[k] for k in ('aspectratio','aspect_ratio','ratio') if k in fields), {})
        self.ratios = [r for r in values(aspect) if re.fullmatch(r'[1-9]\d{0,3}:[1-9]\d{0,3}',r)]
        res = fields.get('resolution',{})
        # A size override must not swallow the chosen resolution tier.
        if res or aspect:
            self.range_size = None
        if self.constraints.get('gate_field') == 'resolution' and self.constraints.get('gate_omit_value'):
            res = {}
        self.tiers = values(res)
        self.default = str(res.get('default') or '')
        if self.tiers and self.default not in self.tiers:
            self.default = self.tiers[0]
        self.sizes = {s:pair(s) for s in values(self.size) if pair(s)}
        self.fixed = pair(self.size.get('default')) if not self.range_size and not aspect and not res else None
        if not self.ratios and not res and not self.constraints and all(
                str(f.get('default','')).isdigit() and not any(f.get(k) for k in ('min','max','step','options'))
                for f in (self.width,self.height)):
            self.fixed = int(self.width['default']), int(self.height['default'])
        if self.width and self.height and all(f.get('min') and f.get('min')==f.get('max') for f in (self.width,self.height)):
            self.fixed = int(self.width['min']),int(self.height['min'])
        if self.sizes and not aspect and not res:
            self.tiers = list(self.sizes)
            self.default = str(self.size.get('default') or '')
            if self.default not in self.tiers:
                self.default = self.tiers[0]
        else:
            self.sizes = {}
        if not self.ratios and not self.fixed and not self.sizes and not res:
            self.ratios = (cap.get('display') or {}).get('ratio_grid') or (RATIOS if self.width and self.height else [])
            self.ratios = [s for s in self.ratios if re.fullmatch(r'[1-9]\d*:[1-9]\d*',s)]
        self.send_ratio = bool(aspect and self.ratios)
        self.has_resolution = bool(res)

    def choices(self):
        return dict(ratios=self.ratios, resolutions=self.tiers, default=self.default)

    def dimensions(self, ratio, tier):
        exact = self.sizes.get(tier) or pair(tier) or self.fixed
        if exact:
            return exact, False
        if self.range_size:
            field = dict(self.size, defaultValue=self.size.get('default'))
            value = self.api.runninghub_size_string_for_request(field, ratio, tier)
            if pair(value):
                return pair(value), False
            return estimate(ratio, tier), True
        if self.constraints:
            dims = self.api.runninghub_size_pair_for_ratio(self.constraints, ratio, self.width)
            return dims if all(dims) else None, False
        w,h = estimate(ratio, tier or '1k')
        if self.width and self.height:
            scale = min(1, float(self.width.get('max') or 4096)/w,
                        float(self.height.get('max') or 4096)/h)
            scale = max(scale, float(self.width.get('min') or 256)/w,
                        float(self.height.get('min') or 256)/h)
            def align(n,field):
                step = math.lcm(16, int(field.get('step') or 1))
                low = math.ceil(float(field.get('min') or 256)/step)
                high = math.floor(float(field.get('max') or 4096)/step)
                if high < low:
                    return 0
                return min(high,max(low,round(n/step)))*step
            return (align(w*scale,self.width),align(h*scale,self.height)), False
        return (w,h), True

    def plan(self, original, body):
        tier = body.resolution or self.default
        if tier not in (self.tiers or [self.default]):
            raise ValueError('Unsupported resolution')
        if body.aspect_ratio != 'auto' and body.aspect_ratio not in self.ratios:
            raise ValueError('Unsupported aspect ratio')
        if body.count is not None:
            return self.grid_plan(original, body, tier)
        # Legacy submissions keep their original layout and version on retry.
        ratios = self.ratios or (['1:1'] if self.fixed or self.sizes else RATIOS)
        candidates = []
        for ratio in ratios if body.aspect_ratio == 'auto' else [body.aspect_ratio]:
            dims, estimated = self.dimensions(ratio,tier)
            if not dims:
                continue
            w,h = dims
            if not w or not h:
                continue
            if self.width and self.height and not self.fixed:
                a,b = map(int, ratio.split(':'))
                if abs((w/h)/(a/b)-1) > 0.05:
                    continue
                if any(n < float(field.get('min') or 0) or n > float(field.get('max') or 4096)
                       for n,field in ((w,self.width),(h,self.height))):
                    continue
                limits = self.constraints
                if not (float(limits.get('min_total_pixels') or 0) <= w*h <= float(limits.get('max_total_pixels') or 4096**2)
                        and float(limits.get('min_aspect_ratio') or 0) <= w/h <= float(limits.get('max_aspect_ratio') or 16)):
                    continue
            overlap = body.overlap if body.overlap is not None else round(min(w,h)/8)
            try:
                p = layout(original,body.mp,w,h,overlap)
            except ValueError:
                continue
            x,y = p['size']
            padding = 1 - min(x,w)*min(y,h)/(w*h)
            waste = 1 - x*y/(p['count']*w*h)
            score = (p['count'], waste+padding, abs(math.log((w/h)/(x/y))))
            p.update(overlap=overlap, estimated=estimated, ratio=ratio if self.ratios else '',
                     aspect_ratio=ratio if self.send_ratio or self.range_size else '',
                     resolution=tier if self.has_resolution else '',
                     explicit=bool(self.width and self.height and not self.has_resolution))
            candidates.append((score,p))
        if not candidates:
            raise ValueError('No valid tile size')
        return min(candidates,key=lambda item:item[0])[1]

    def grid_plan(self, original, body, tier):
        fixed = self.sizes.get(tier) or pair(tier) or self.fixed
        requested = body.aspect_ratio
        ratio = tuple(map(int,requested.split(':'))) if requested!='auto' else fixed
        p = grid(original,body.count,body.columns,body.overlap_percent,ratio)
        w,h = p['tile']
        effective = f'{w}:{h}' if requested=='auto' else requested
        # The provider's output size is a request hint only. Never feed it
        # back into the crop geometry, even when the tier changes.
        dims,_ = self.dimensions(effective,tier)
        if not dims or not all(dims):
            raise ValueError('No supported output size')
        explicit = bool(self.width and self.height and not self.has_resolution)
        if explicit and not fixed:
            # API adapters snap explicit pixel dimensions to multiples of 16.
            dims = tuple(math.ceil(n/16)*16 for n in dims)
            if any(n>float(field.get('max') or 32768) for n,field in zip(dims,(self.width,self.height))):
                raise ValueError('Output exceeds model limits')
        if (explicit or self.range_size) and abs(dims[0]*h-dims[1]*w)>max(w,h):
            raise ValueError('Model cannot represent this crop ratio')
        aspect = requested if self.send_ratio else ''
        if self.range_size:
            aspect = effective
        p.update(request_size=list(dims),aspect_ratio=aspect,
                 resolution=tier if self.has_resolution else '', explicit=explicit,
                 ratio=requested if not fixed else f'{w//math.gcd(w,h)}:{h//math.gcd(w,h)}')
        return p
