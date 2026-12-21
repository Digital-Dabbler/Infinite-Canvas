# -*- coding: utf-8 -*-
"""图层拆分质量度量：拿「拆分出的图层」和「原图」做像素对拍，输出可复核的分数。

只用于**有真值**的场景（合成图、或人工标注过的图）：真值用「颜色 + 容差 + 区域框」
描述，够用且不需要额外标注工具。

四个指标：
  * recall      目标有多少像素被前景层覆盖（漏拆、丢零件会掉）
  * spill       前景层里有多少像素不属于任何目标（夹带邻居、标签会涨）
  * residual    底图里目标颜色还剩多少（残影、没擦干净会涨）
  * iou         前景层包围盒与目标包围盒的重合度（位置/缩放错会掉）

不联网、不写画布、不改任何图层；纯离线计算。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, Iterable, List, Sequence, Tuple

from PIL import Image, ImageChops, ImageDraw, ImageFilter


def _mask_from_channel(channel: Image.Image, tolerance: int) -> Image.Image:
    return channel.point(lambda value: 255 if value <= int(tolerance) else 0)


def color_mask(image: Image.Image, rgb: Sequence[int], tolerance: int,
               box: Sequence[int] | None = None) -> Image.Image:
    """在整幅画布上生成「颜色接近 rgb」的二值掩码（L 模式，255=命中）。"""
    canvas = Image.new("L", image.size, 0)
    region = image
    offset = (0, 0)
    if box:
        x0, y0, x1, y1 = (int(v) for v in box)
        x0, y0 = max(0, x0), max(0, y0)
        x1, y1 = min(image.width, x1), min(image.height, y1)
        if x1 <= x0 or y1 <= y0:
            return canvas
        region = image.crop((x0, y0, x1, y1))
        offset = (x0, y0)
    target = Image.new("RGB", region.size, tuple(int(v) for v in rgb))
    diff = ImageChops.difference(region.convert("RGB"), target)
    r, g, b = diff.split()
    mask = ImageChops.multiply(
        ImageChops.multiply(_mask_from_channel(r, tolerance), _mask_from_channel(g, tolerance)),
        _mask_from_channel(b, tolerance),
    )
    canvas.paste(mask, offset)
    return canvas


def _count(mask: Image.Image) -> int:
    return mask.histogram()[255] if mask.mode == "L" else 0


def _bbox(mask: Image.Image) -> Tuple[int, int, int, int] | None:
    return mask.getbbox()


def _iou(a: Sequence[float], b: Sequence[float]) -> float:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    iw = min(ax1, bx1) - max(ax0, bx0)
    ih = min(ay1, by1) - max(ay0, by0)
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    union = (ax1 - ax0) * (ay1 - ay0) + (bx1 - bx0) * (by1 - by0) - inter
    return inter / union if union > 0 else 0.0


def place_layer_mask(canvas_size: Tuple[int, int], layer: Image.Image,
                     rect: Sequence[float], alpha_threshold: int = 8) -> Image.Image:
    """把图层的 alpha 放回整幅画布坐标，得到它在原图上的覆盖掩码。"""
    canvas = Image.new("L", (int(canvas_size[0]), int(canvas_size[1])), 0)
    x, y, w, h = (float(v) for v in rect)
    if w <= 0 or h <= 0:
        return canvas
    alpha = layer.convert("RGBA").getchannel("A")
    if alpha.size != (int(round(w)), int(round(h))):
        alpha = alpha.resize((max(1, int(round(w))), max(1, int(round(h)))), Image.LANCZOS)
    alpha = alpha.point(lambda value: 255 if value >= int(alpha_threshold) else 0)
    canvas.paste(alpha, (int(round(x)), int(round(y))))
    return canvas


def evaluate(image_path: str | Path, layers: Iterable[Dict[str, Any]],
             objects: Iterable[Dict[str, Any]], spill_radius: int = 6) -> Dict[str, Any]:
    """layers: [{"name","path","rect":[x,y,w,h]}]；objects: [{"name","color","tolerance","box"}]。"""
    source = Image.open(image_path).convert("RGB")
    size = source.size

    layer_masks = []
    for layer in layers or []:
        # 底图不参与对拍：它本来就盖住整幅画，混进来会让每个目标都"满覆盖"。
        if layer.get("base"):
            continue
        img = Image.open(layer["path"]).convert("RGBA")
        mask = place_layer_mask(size, img, layer["rect"])
        if _count(mask) > 0.9 * size[0] * size[1]:
            continue
        # 保留图层自身像素，供「零件是否带着颜色」这类严格检查使用。
        # 上游图层可能是 1024×1024 的方图，必须先缩放到它实际占的矩形再贴，
        # 否则颜色检查会落到错误位置。
        width = max(1, int(round(float(layer["rect"][2]))))
        height = max(1, int(round(float(layer["rect"][3]))))
        scaled = img if img.size == (width, height) else img.resize((width, height), Image.LANCZOS)
        canvas = Image.new("RGBA", size, (0, 0, 0, 0))
        canvas.paste(scaled, (int(round(float(layer["rect"][0]))), int(round(float(layer["rect"][1])))))
        layer_masks.append({"name": layer.get("name") or Path(layer["path"]).stem,
                            "mask": mask, "rgba": canvas})
    union = Image.new("L", size, 0)
    for item in layer_masks:
        union = ImageChops.lighter(union, item["mask"])

    results = []
    for obj in objects or []:
        gt = color_mask(source, obj["color"], obj.get("tolerance", 24), obj.get("box"))
        gt_count = _count(gt)
        if not gt_count:
            results.append({"name": obj.get("name"), "error": "empty_ground_truth"})
            continue
        strict = bool(obj.get("strict_color"))
        candidates = []
        for item in layer_masks:
            inter = _count(ImageChops.multiply(gt, item["mask"]))
            if strict:
                colored = color_mask(item["rgba"].convert("RGB"), obj["color"],
                                     obj.get("tolerance", 24), obj.get("box"))
                colored = ImageChops.multiply(colored, ImageChops.multiply(gt, item["mask"]))
                inter = _count(colored)
            candidates.append((item, inter))
        # 选「最能覆盖本目标」的层；覆盖相同时取面积更小的（更贴合目标）。
        best = None
        for item, inter in candidates:
            area = _count(item["mask"]) or 1
            score = (inter / gt_count, -area)
            if best is None or score > best[2]:
                best = (item, inter, score)
        if strict:
            covered = best[1] if best else 0
        else:
            covered = _count(ImageChops.multiply(gt, union))
        layer_name, layer_inter = (best[0]["name"], best[1]) if best else ("", 0)
        layer_count = _count(best[0]["mask"]) if best else 0
        # 溢出：该层落在「本目标（含描边/光晕容许量）」之外的像素占比。
        # 用膨胀几像素的 GT 做容许区，避免把正常的描边、光晕判成夹带；
        # 远离目标的邻居、标签仍会被算进溢出。
        allowed = gt.filter(ImageFilter.MaxFilter(int(2 * spill_radius + 1))) if best else gt
        outside = ImageChops.subtract(best[0]["mask"], allowed) if best else Image.new("L", size, 0)
        spill_count = _count(outside)
        results.append({
            "name": obj.get("name"),
            "gt_pixels": gt_count,
            "covered_pixels": covered,
            "recall": round(covered / gt_count, 4),
            "layer": layer_name,
            "layer_pixels": layer_count,
            "part": strict,
            "spill_pixels": None if strict else spill_count,
            "spill": None if strict else (round(spill_count / layer_count, 4) if layer_count else 0.0),
            "iou": None if strict else (round(_iou(_bbox(gt), _bbox(best[0]["mask"])) if best and _bbox(gt) and _bbox(best[0]["mask"]) else 0.0, 4)),
        })

    valid = [r for r in results if "error" not in r]
    whole = [r for r in valid if not r.get("part")]
    parts = [r for r in valid if r.get("part")]
    summary = {
        "objects": len(valid),
        "mean_recall": round(sum(r["recall"] for r in valid) / len(valid), 4) if valid else 0.0,
        "min_recall": round(min((r["recall"] for r in valid), default=0.0), 4),
        "max_spill": round(max((r["spill"] for r in whole), default=0.0), 4),
        "min_iou": round(min((r["iou"] for r in whole), default=0.0), 4),
        "parts_kept": sum(1 for r in parts if r["recall"] >= 0.9),
        "parts_total": len(parts),
        "layers": len(layer_masks),
    }
    return {"image": str(image_path), "summary": summary, "objects": results}


def residual_check(image_path: str | Path, base_path: str | Path,
                   objects: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """底图残留：被拆掉的目标颜色，在底图同一区域里还剩多少。"""
    source = Image.open(image_path).convert("RGB")
    base = Image.open(base_path).convert("RGB")
    out = []
    for obj in objects or []:
        gt = color_mask(source, obj["color"], obj.get("tolerance", 24), obj.get("box"))
        count = _count(gt)
        if not count:
            continue
        still = _count(ImageChops.multiply(color_mask(base, obj["color"],
                                                      obj.get("tolerance", 24), obj.get("box")), gt))
        out.append({"name": obj.get("name"), "gt_pixels": count,
                    "residual_pixels": still, "residual": round(still / count, 4)})
    return out


def _mean_edge_energy(region: Image.Image) -> float:
    gray = region.convert("L").filter(ImageFilter.FIND_EDGES)
    hist = gray.histogram()
    total = sum(hist)
    if not total:
        return 0.0
    return sum(index * count for index, count in enumerate(hist)) / total


def patch_metrics(base_path: str | Path, boxes: Iterable[Dict[str, Any]],
                  ring: int = 10, edge_band: int = 3) -> List[Dict[str, Any]]:
    """补全补丁检测：查被移除区域的「边界阶跃」与「纹理差」，用来抓矩形补丁。

    step           区域内外中位色差（补丁整体偏色会大）
    boundary_step  沿框边界的逐点色差（补丁直边会大）
    texture_ratio  区域内边缘能量 / 外围边缘能量（补丁被糊平会明显 < 1）
    """
    base = Image.open(base_path).convert("RGB")
    width, height = base.size
    pixels = base.load()
    out: List[Dict[str, Any]] = []
    for item in boxes or []:
        rect = item.get("rect") or [0, 0, 0, 0]
        x, y, w, h = (float(rect[i]) for i in range(4))
        x0, y0 = int(round(x)), int(round(y))
        x1, y1 = int(round(x + w)), int(round(y + h))
        if x1 - x0 < 8 or y1 - y0 < 8:
            continue
        pad = max(ring, edge_band + 1)
        x0, y0 = max(pad, x0), max(pad, y0)
        x1, y1 = min(width - pad - 1, x1), min(height - pad - 1, y1)
        if x1 - x0 < 8 or y1 - y0 < 8:
            continue
        inner = base.crop((x0, y0, x1, y1))
        outer_box = (max(0, x0 - ring), max(0, y0 - ring), min(width, x1 + ring), min(height, y1 + ring))
        outer = base.crop(outer_box)

        # 中位数要在「区域内部」和「区域外围（排除区域本身）」分别统计，
        # 否则外围包含被检区域本身，补丁一大会把外围中位数也带偏成补丁色。
        inner_samples = [[], [], []]
        for yy in range(y0, y1, 2):
            for xx in range(x0, x1, 2):
                pixel = pixels[xx, yy]
                for channel in range(3):
                    inner_samples[channel].append(pixel[channel])
        outer_samples = [[], [], []]
        for yy in range(outer_box[1], outer_box[3], 2):
            for xx in range(outer_box[0], outer_box[2], 2):
                if x0 <= xx < x1 and y0 <= yy < y1:
                    continue
                pixel = pixels[xx, yy]
                for channel in range(3):
                    outer_samples[channel].append(pixel[channel])
        inner_median = [sorted(values)[len(values) // 2] if values else 0 for values in inner_samples]
        outer_median = [sorted(values)[len(values) // 2] if values else 0 for values in outer_samples]
        step = max(abs(inner_median[c] - outer_median[c]) for c in range(3))

        diffs = []
        for offset in range(1, edge_band + 1):
            for yy in range(y0, y1, 2):
                inside = pixels[x0 + offset - 1, yy]
                outside = pixels[x0 - offset, yy]
                diffs.append(max(abs(inside[c] - outside[c]) for c in range(3)))
                inside = pixels[x1 - offset, yy]
                outside = pixels[x1 + offset - 1, yy]
                diffs.append(max(abs(inside[c] - outside[c]) for c in range(3)))
            for xx in range(x0, x1, 2):
                inside = pixels[xx, y0 + offset - 1]
                outside = pixels[xx, y0 - offset]
                diffs.append(max(abs(inside[c] - outside[c]) for c in range(3)))
                inside = pixels[xx, y1 - offset]
                outside = pixels[xx, y1 + offset - 1]
                diffs.append(max(abs(inside[c] - outside[c]) for c in range(3)))
        diffs.sort()
        boundary = diffs[len(diffs) // 2] if diffs else 0

        inside_energy = _mean_edge_energy(inner)
        ring_region = outer.copy()
        draw = ImageDraw.Draw(ring_region)
        draw.rectangle((x0 - outer_box[0], y0 - outer_box[1], x1 - outer_box[0] - 1, y1 - outer_box[1] - 1),
                       fill=(0, 0, 0))
        outer_energy = _mean_edge_energy(ring_region)
        ratio = round(inside_energy / outer_energy, 3) if outer_energy > 0.5 else None

        out.append({
            "name": item.get("name"),
            "step": int(step),
            "boundary_step": int(boundary),
            "texture_ratio": ratio,
        })
    return out


def main(argv: Sequence[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) < 3:
        print("用法: psd_quality_metrics.py <spec.json> <layers.json> <out.json>")
        print("  spec.json:  {\"image\": \"...\", \"objects\": [...]}")
        print("  layers.json: [{\"name\": \"...\", \"path\": \"...\", \"rect\": [x,y,w,h]}, ...]")
        return 2
    spec = json.loads(Path(args[0]).read_text(encoding="utf-8"))
    layers = json.loads(Path(args[1]).read_text(encoding="utf-8"))
    report = evaluate(spec["image"], layers, spec.get("objects") or [])
    Path(args[2]).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report["summary"], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())