# -*- coding: utf-8 -*-
"""P3 离线演练工具：坐标换算、判分、脱敏、预算与合成样例。

纯本地，不联网、不读取密钥或真实画布、不调用任何生成入口。
"""

from __future__ import annotations

import json
import math
import sys
from decimal import Decimal
from pathlib import Path
from typing import Any, Dict, Iterable, List, Sequence, Tuple

from PIL import Image, ImageDraw, ImageFilter, ImageFont

IMAGE_SIZE = (1600, 1000)
TARGETS: Dict[str, Tuple[int, int, int, int]] = {
    "T1": (220, 240, 420, 400),
    "T2": (460, 240, 660, 400),
    "T3": (220, 440, 420, 600),
    "T4": (460, 440, 660, 600),
    "T5": (600, 110, 1000, 190),
}
INTERFERERS: Dict[str, Tuple[int, int, int, int]] = {
    "X1": (1180, 240, 1380, 400),
    "X2": (940, 440, 1140, 600),
    "X3": (600, 30, 1000, 90),
}
REGIONS: Dict[str, Tuple[int, int, int, int]] = {
    "R1": (200, 220, 440, 420),
    "R4": (200, 220, 680, 620),
    "R2": (1160, 220, 1400, 420),
}
GROUP_OUTPUTS = {"A": 2, "D": 2, "B": 5, "C": 5, "E": 3, "F": 2}
PRICES = {
    "cn": {"input": Decimal("0.05"), "low": Decimal("0.13"), "high": Decimal("0.52"), "currency": "CNY"},
    "ai": {"input": Decimal("0.008"), "low": Decimal("0.020"), "high": Decimal("0.079"), "currency": "USD"},
}


def normalize_rect(*values: Any, image_size: Tuple[int, int] = IMAGE_SIZE) -> Tuple[int, int, int, int]:
    if len(values) != 4:
        raise ValueError("矩形必须恰好包含四个坐标")
    nums = []
    for value in values:
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
            raise ValueError("矩形坐标必须是有限数字")
        nums.append(float(value))
    x1, y1, x2, y2 = nums
    left, right = sorted((x1, x2))
    top, bottom = sorted((y1, y2))
    right = min(right, float(image_size[0]))
    bottom = min(bottom, float(image_size[1]))
    left = max(0.0, left)
    top = max(0.0, top)
    if right <= left or bottom <= top:
        raise ValueError("矩形面积必须大于零")
    return int(round(left)), int(round(top)), int(round(right)), int(round(bottom))


def clamp_rect(rect: Sequence[Any], width: int, height: int) -> Tuple[int, int, int, int]:
    return normalize_rect(*rect, image_size=(int(width), int(height)))


def source_to_viewport(point: Sequence[float], origin: Sequence[float], pan: Sequence[float], scale: float) -> Tuple[float, float]:
    if not math.isfinite(float(scale)) or float(scale) <= 0:
        raise ValueError("缩放必须为正的有限数字")
    return (
        float(origin[0]) + float(pan[0]) + float(point[0]) * float(scale),
        float(origin[1]) + float(pan[1]) + float(point[1]) * float(scale),
    )


def viewport_to_source(point: Sequence[float], origin: Sequence[float], pan: Sequence[float], scale: float) -> Tuple[float, float]:
    if not math.isfinite(float(scale)) or float(scale) <= 0:
        raise ValueError("缩放必须为正的有限数字")
    return (
        (float(point[0]) - float(origin[0]) - float(pan[0])) / float(scale),
        (float(point[1]) - float(origin[1]) - float(pan[1])) / float(scale),
    )


def crop_rect(rect: Sequence[Any], width: int, height: int) -> Tuple[int, int, int, int]:
    return clamp_rect(rect, width, height)


def crop_size(rect: Sequence[int]) -> Tuple[int, int]:
    return int(rect[2]) - int(rect[0]), int(rect[3]) - int(rect[1])


def map_bbox_to_source(
    box: Sequence[float],
    crop: Sequence[int],
    upstream_size: Tuple[int, int],
) -> Tuple[int, int, int, int]:
    crop_w, crop_h = crop_size(crop)
    upstream_w, upstream_h = upstream_size
    if crop_w <= 0 or crop_h <= 0 or upstream_w <= 0 or upstream_h <= 0:
        raise ValueError("裁图与上游尺寸必须为正")
    return (
        int(round(crop[0] + float(box[0]) * crop_w / upstream_w)),
        int(round(crop[1] + float(box[1]) * crop_h / upstream_h)),
        int(round(crop[0] + float(box[2]) * crop_w / upstream_w)),
        int(round(crop[1] + float(box[3]) * crop_h / upstream_h)),
    )


def normalized_thousandths_to_absolute(
    box: Sequence[float],
    upstream_w: int,
    upstream_h: int,
) -> Tuple[int, int, int, int]:
    return (
        int(round(float(box[0]) * upstream_w / 1000.0)),
        int(round(float(box[1]) * upstream_h / 1000.0)),
        int(round(float(box[2]) * upstream_w / 1000.0)),
        int(round(float(box[3]) * upstream_h / 1000.0)),
    )


def bbox_kind(item: Dict[str, Any]) -> str:
    box = item.get("boundingBox") or item.get("bounding_box") or {}
    if not isinstance(box, dict):
        return "missing"
    has_abs = "absolute" in box
    has_norm = "normalized" in box
    if has_abs and has_norm:
        return "conflict"
    if has_abs:
        return "absolute"
    if has_norm:
        return "normalized"
    return "missing"


def _center(rect: Sequence[float]) -> Tuple[float, float]:
    return ((float(rect[0]) + float(rect[2])) / 2.0, (float(rect[1]) + float(rect[3])) / 2.0)


def _inside(point: Sequence[float], rect: Sequence[float]) -> bool:
    return rect[0] <= point[0] <= rect[2] and rect[1] <= point[1] <= rect[3]


def score_layers(layers: Iterable[Dict[str, Any]], expected: Sequence[str], has_base: bool) -> Dict[str, Any]:
    expected_set = set(expected)
    matched: Dict[str, int] = {}
    hits: List[str] = []
    wrong = 0
    duplicates = 0
    merged = 0
    for layer in layers:
        contains = [name for name in (layer.get("contains") or []) if name in expected_set]
        if len(contains) > 1:
            merged += 1
            continue
        name = contains[0] if contains else None
        if name is None and "rect" in layer:
            center = _center(layer["rect"])
            for target in expected:
                if _inside(center, TARGETS.get(target, (0, 0, -1, -1))):
                    name = target
                    break
            if name is None:
                for target, rect in INTERFERERS.items():
                    if _inside(center, rect):
                        wrong += 1
                        break
        if not name:
            continue
        if name in matched:
            duplicates += 1
        else:
            matched[name] = 1
            hits.append(name)
    return {
        "hits": hits,
        "missed": [name for name in expected if name not in matched],
        "wrong": wrong,
        "duplicates": duplicates,
        "merged": merged,
        "base_missing": not has_base,
    }


def compose_local_crop(
    original: Image.Image,
    local_base: Image.Image,
    foreground: Image.Image,
    crop: Sequence[int],
) -> Image.Image:
    result = original.convert("RGBA").copy()
    left, top = int(crop[0]), int(crop[1])
    result.paste(local_base.convert("RGBA"), (left, top))
    result.alpha_composite(foreground.convert("RGBA"), (left, top))
    return result


def build_prompt(group: str) -> str:
    if group == "A":
        return (
            "以图片左上角为原点，仅提取横向 12.5%–27.5%、纵向 22%–42% 区域中心的完整主体为一个透明图层。"
            "保留原位和边缘，补全移除处背景，其他元素留在底图。"
        )
    if group == "B":
        return (
            "将鲤鱼、K、仙鹤、福娃分别拆为四个独立透明图层，保留原位和边缘，"
            "补全移除处背景，其他元素留在底图。"
        )
    if group == "C":
        return (
            "仅选择横向 12.5%–42.5%、纵向 22%–62% 内的对象，排除外侧同类。"
            "将鲤鱼、K、仙鹤、福娃分别拆为四个独立透明图层，保留原位和边缘，"
            "补全移除处背景，其他元素留在底图。"
        )
    if group == "D":
        return ""
    if group == "E":
        return (
            "① 横向 12.5%–27.5%、纵向 22%–42% 的左侧主体；"
            "② 横向 72.5%–87.5%、纵向 22%–42% 的右侧主体。"
            "两处分别拆为独立透明图层，保留原位和边缘，补全移除处背景，其他内容留在同一底图。"
        )
    if group == "F":
        return "仅提取顶部绿色横幅中央的白色英文标题，保留原位，不提取上方数字。"
    raise ValueError(f"未知实验组：{group}")


def prompt_requests(prompt: str) -> int:
    return 1 if "①" in prompt and "②" in prompt else 0


def validate_prompt_length(prompt: str) -> bool:
    return len(prompt) <= 2000


def region_percentages(rect: Sequence[int], image_size: Tuple[int, int] = IMAGE_SIZE) -> Dict[str, float]:
    w, h = image_size
    return {
        "left": round(rect[0] / w * 100, 1),
        "right": round(rect[2] / w * 100, 1),
        "top": round(rect[1] / h * 100, 1),
        "bottom": round(rect[3] / h * 100, 1),
    }


def sanitize_summary(raw: Dict[str, Any]) -> Dict[str, Any]:
    results = raw.get("results") if isinstance(raw.get("results"), list) else []
    field_paths = sorted({str(key) for item in results if isinstance(item, dict) for key in item.keys()})
    return {
        "result_count": len(results),
        "has_text_without_url": sum(
            1 for item in results
            if isinstance(item, dict) and item.get("text") and not item.get("url")
        ),
        "field_paths": field_paths,
    }


def submission_guard(state: Dict[str, Any], estimated_cost: float) -> Dict[str, Any]:
    decision = {"allow": False, "network_calls": 0, "retry": False, "reason": ""}
    if state.get("charged") is not None:
        decision["reason"] = "charge_unknown"
        return decision
    if not state.get("bound"):
        decision["reason"] = "not_bound"
        return decision
    used = Decimal(str(state.get("used", 0)))
    reserved = Decimal(str(state.get("reserved", 0)))
    approved = Decimal(str(state.get("approved", 0)))
    if used + reserved + Decimal(str(estimated_cost)) > approved:
        decision["reason"] = "budget_exceeded"
        return decision
    decision["allow"] = True
    return decision


def estimate_batch(groups: Sequence[str], site: str, tier: str) -> Tuple[Decimal, str] | None:
    if site not in PRICES or tier not in {"low", "high"}:
        return None
    price = PRICES[site]
    output_count = sum(GROUP_OUTPUTS.get(group, 0) for group in groups)
    amount = price["input"] * len(groups) + price[tier] * output_count
    return amount, price["currency"]


def _font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "C:/Windows/Fonts/arialbd.ttf",
        "C:/Windows/Fonts/arial.ttf",
        "C:/Windows/Fonts/segoeui.ttf",
    ]
    for path in candidates:
        if Path(path).is_file():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def _draw_fish(draw: ImageDraw.ImageDraw, box: Tuple[int, int, int, int], color: Tuple[int, int, int], label: str) -> None:
    x1, y1, x2, y2 = box
    draw.ellipse((x1 + 20, y1 + 15, x2 - 30, y2 - 15), fill=color, outline=(255, 235, 180), width=3)
    draw.polygon([(x2 - 35, (y1 + y2) // 2), (x2, y1 + 10), (x2, y2 - 10)], fill=color)
    draw.ellipse((x1 + 28, y1 + 35, x1 + 45, y1 + 52), fill=(255, 255, 255))
    draw.text((x1 + 12, y1 + 4), label, font=_font(18), fill=(255, 255, 255))


def _outlined_text(draw: ImageDraw.ImageDraw, box: Tuple[int, int, int, int], text: str, font_size: int, fill: Tuple[int, int, int]) -> None:
    x1, y1, x2, y2 = box
    font = _font(font_size)
    bbox = draw.textbbox((0, 0), text, font=font)
    tx = x1 + (x2 - x1 - (bbox[2] - bbox[0])) / 2
    ty = y1 + (y2 - y1 - (bbox[3] - bbox[1])) / 2 - bbox[1]
    for dx, dy in ((-2, 0), (2, 0), (0, -2), (0, 2)):
        draw.text((tx + dx, ty + dy), text, font=font, fill=(10, 20, 35))
    draw.text((tx, ty), text, font=font, fill=fill)


def make_sample_images(output_dir: Path) -> Dict[str, str]:
    output_dir.mkdir(parents=True, exist_ok=True)
    w, h = IMAGE_SIZE
    base = Image.new("RGBA", (w, h), (18, 24, 45, 255))
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    draw = ImageDraw.Draw(base)
    for y in range(h):
        t = y / max(1, h - 1)
        draw.line((0, y, w, y), fill=(int(18 + 30 * t), int(24 + 8 * t), int(45 + 20 * t), 255))
    draw.rectangle((580, 20, 1020, 210), fill=(12, 70, 70, 255), outline=(220, 190, 60, 255), width=5)

    _draw_fish(draw, TARGETS["T1"], (245, 100, 45), "FISH-L")
    _draw_fish(draw, INTERFERERS["X1"], (245, 100, 45), "FISH-R")
    _outlined_text(draw, TARGETS["T2"], "K", 92, (255, 210, 80))
    _outlined_text(draw, TARGETS["T5"], "JACKPOT", 42, (255, 255, 255))
    _outlined_text(draw, INTERFERERS["X3"], "16,347,963", 30, (255, 220, 90))

    x1, y1, x2, y2 = TARGETS["T3"]
    gd.ellipse((x1, y1, x2, y2), fill=(90, 190, 255, 180))
    draw.ellipse((x1, y1, x2, y2), fill=(65, 160, 230), outline=(200, 240, 255), width=3)
    draw.polygon([(x1, y1 + 40), (x1 + 30, y1), (x1 + 90, y1 + 40)], fill=(130, 220, 255))
    draw.text((x1 + 12, y1 + 8), "CRANE", font=_font(18), fill=(255, 255, 255))

    x1, y1, x2, y2 = TARGETS["T4"]
    gd.ellipse((x1, y1, x2, y2), fill=(255, 80, 140, 180))
    draw.ellipse((x1 + 25, y1 + 10, x2 - 25, y1 + 90), fill=(255, 190, 150), outline=(255, 235, 200), width=3)
    draw.rectangle((x1 + 20, y1 + 90, x2 - 20, y2 - 10), fill=(210, 60, 90))
    draw.text((x1 + 12, y1 + 8), "DOLL", font=_font(18), fill=(255, 255, 255))

    x1, y1, x2, y2 = INTERFERERS["X2"]
    draw.ellipse((x1, y1, x2, y2), fill=(65, 160, 230), outline=(200, 240, 255), width=3)
    draw.text((x1 + 12, y1 + 8), "CRANE-R", font=_font(18), fill=(255, 255, 255))

    glow = glow.filter(ImageFilter.GaussianBlur(14))
    base.alpha_composite(glow)

    clean_path = output_dir / "p3_synthetic_S1.png"
    base.convert("RGB").save(clean_path)

    annotated = base.copy()
    ann = ImageDraw.Draw(annotated)
    for code, rect in list(TARGETS.items()) + list(INTERFERERS.items()):
        color = (80, 255, 180, 255) if code.startswith("T") else (255, 120, 120, 255)
        ann.rectangle(rect, outline=color, width=3)
        ann.text((rect[0] + 4, rect[1] + 4), code, font=_font(18), fill=color)
    for code, rect in REGIONS.items():
        ann.rectangle(rect, outline=(120, 190, 255, 255), width=2)
        ann.text((rect[0] + 4, rect[3] + 4), code, font=_font(18), fill=(120, 190, 255, 255))
    annotated_path = output_dir / "p3_synthetic_S1_annotated.png"
    annotated.convert("RGB").save(annotated_path)

    crop_path = output_dir / "p3_synthetic_S1_R1.png"
    base.crop(REGIONS["R1"]).convert("RGB").save(crop_path)
    return {
        "clean": str(clean_path),
        "annotated": str(annotated_path),
        "crop_r1": str(crop_path),
        "sha256": __import__("hashlib").sha256(clean_path.read_bytes()).hexdigest(),
    }


def main(argv: Sequence[str] | None = None) -> int:
    args = list(argv if argv is not None else sys.argv[1:])
    if args[:1] != ["--sample"]:
        print("用法: python tools/psd_probe_offline.py --sample [输出目录]")
        return 2
    output_dir = Path(args[1]) if len(args) > 1 else Path("rh-output")
    print(json.dumps(make_sample_images(output_dir), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
