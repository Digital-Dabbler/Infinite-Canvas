# -*- coding: utf-8 -*-
"""RunningHub 图层拆分（Dola Seedream 5.5 Layer Decomposition）纯函数适配层。

本模块只负责两件事，不做任何网络或磁盘 IO，方便离线单元测试：
1. build_layer_body：按产品页参数拼提交 body（图片 URL 必须已上传为外链）。
2. parse_layer_decomposition_results：把任务 query 返回的 results[] 整理成画布节点
   node.psd.layers 需要的结构（原图像素坐标，底图恒为第 0 层）。

实测事实（2026-11-11/12 两次成功任务验证）：
- 每个图层 PNG 的画布尺寸等于自身包围盒尺寸（内容在盒内可有内缩透明边），
  因此前端把整幅 PNG 拉伸贴到 bbox 矩形即像素正确。
- boundingBox 同时给出 absolute[x1,y1,x2,y2]（原图像素）与 normalized[0-1000 千分比]；
  个别结果可能缺 absolute，用 normalized/1000*底图宽高换算。键名即语义，不做数值猜测。
- 底图 zindex=0、通常无 name、bbox 为 null、background=opaque，size 为整画布尺寸。
"""

import math
import os
import re
from typing import Any, Dict, List, Optional, Tuple

LAYER_DECOMPOSE_MODEL = "seedream-v5.5-layer-decomposition"
LAYER_DECOMPOSE_PATH = "seedream-v5.5/layer-decomposition"
# RunningHub 图层拆分对输入图有最低分辨率要求：长边不足 512 像素时上游直接以
# errorCode 1013「文件处理失败」拒绝（两台项目实测一致），提交前先在本地拦截。
LAYER_MIN_EDGE = 512
LAYER_PROMPT_MAX = 2000
LAYER_DEFAULT_MAX_IMAGES = 10
LAYER_MIN_MAX_IMAGES = 2
LAYER_MAX_MAX_IMAGES = 100
LAYER_RESOLUTIONS = {"auto", "1k", "1.5k", "2k"}
_SIZE_RE = re.compile(r"^\s*(\d+)\s*[xX*×]\s*(\d+)\s*$")
_Z_KEYS = ("zindex", "zIndex", "z_index", "z")


def _clamp_int(value: Any, default: int, minimum: int, maximum: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, number))


def build_layer_body(
    image_url: str,
    prompt: str = "",
    resolution: str = "auto",
    max_images: int = LAYER_DEFAULT_MAX_IMAGES,
    safety_identifier: str = "",
    text_recognition: bool = False,
) -> Dict[str, Any]:
    """拼装 layer-decomposition 提交 body；绝不包含 apiKey 字段（Bearer-only 鉴权）。"""
    url = str(image_url or "").strip()
    if not url:
        raise ValueError("缺少已上传的图片 URL")
    body: Dict[str, Any] = {
        "imageUrl": url,
        "resolution": str(resolution or "auto").strip().lower() or "auto",
        "outputFormat": "png",
        # 产品页把布尔项声明为字符串枚举，沿用旧实测可用的写法。
        "watermark": "false",
        "optimizePromptMode": "standard",
        "maxImages": _clamp_int(max_images, LAYER_DEFAULT_MAX_IMAGES, LAYER_MIN_MAX_IMAGES, LAYER_MAX_MAX_IMAGES),
        # 默认关闭：老请求与现在逐字节一致；只有显式开启才发 "true"。
        "textRecognition": "true" if text_recognition else "false",
    }
    text = str(prompt or "").strip()
    if text:
        body["prompt"] = text[:LAYER_PROMPT_MAX]
    safety = str(safety_identifier or "").strip()
    if safety:
        body["safetyIdentifier"] = safety[:200]
    return body


def _parse_size(value: Any) -> Tuple[int, int]:
    if isinstance(value, (list, tuple)) and len(value) >= 2:
        try:
            return int(float(value[0])), int(float(value[1]))
        except (TypeError, ValueError):
            return 0, 0
    match = _SIZE_RE.match(str(value or ""))
    if match:
        return int(match.group(1)), int(match.group(2))
    return 0, 0


def _extract_items(payload: Any) -> List[dict]:
    """query 原始响应 → results 列表；容忍直接传列表。"""
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if not isinstance(payload, dict):
        return []
    for container in (payload, payload.get("data"), payload.get("result")):
        if isinstance(container, dict):
            for key in ("results", "layers", "list"):
                items = container.get(key)
                if isinstance(items, list):
                    return [item for item in items if isinstance(item, dict)]
    return []


def _bbox_of(item: dict) -> Dict[str, Any]:
    box = item.get("boundingBox")
    if box is None:
        box = item.get("bounding_box")
    if isinstance(box, (list, tuple)):
        # 直接给 [x1,y1,x2,y2] 序列时按原图像素处理。
        return {"absolute": list(box)}
    return box if isinstance(box, dict) else {}


def _floats(values: Any, count: int = 4) -> List[float]:
    if not isinstance(values, (list, tuple)) or len(values) < count:
        return []
    try:
        return [float(v) for v in values[:count]]
    except (TypeError, ValueError):
        return []


def _box_to_rect(box: Dict[str, Any], layer_w: int, layer_h: int, canvas_w: int, canvas_h: int) -> Tuple[int, int, int, int]:
    """盒子 → (x, y, w, h) 上游画布像素。absolute=像素，normalized=千分比，缺失则铺满（底图）。"""
    nums = _floats(box.get("absolute"))
    if nums:
        x1, y1, x2, y2 = nums
    else:
        nums = _floats(box.get("normalized"))
        if nums and canvas_w > 0 and canvas_h > 0:
            x1, y1, x2, y2 = (nums[0] / 1000.0 * canvas_w, nums[1] / 1000.0 * canvas_h,
                              nums[2] / 1000.0 * canvas_w, nums[3] / 1000.0 * canvas_h)
        else:
            # 无盒子：底图路径（或异常结果），铺满整幅。
            return 0, 0, (canvas_w or layer_w), (canvas_h or layer_h)
    width = x2 - x1
    height = y2 - y1
    if width <= 0:
        width = layer_w or width
    if height <= 0:
        height = layer_h or height
    return int(round(x1)), int(round(y1)), max(1, int(round(width))), max(1, int(round(height)))


def _z_of(item: dict, index: int) -> Tuple[bool, float]:
    for key in _Z_KEYS:
        if item.get(key) is not None:
            try:
                return True, float(item.get(key))
            except (TypeError, ValueError):
                return False, float(index)
    return False, float(index)


def _canvas_size(items: List[dict], base_w: int, base_h: int) -> Tuple[int, int]:
    """上游输出画布尺寸：absolute 包围盒与该画布的像素空间一致，而不是本地源图。

    实测（ZEUS 735×836 → 上游画布 960×1092）：直接拿本地尺寸当坐标空间会让所有图层
    按 ~1.3 倍溢出，预览上下被裁、导出错位。取值优先级：
    底图项 size 字段 → 所有 absolute 盒的最大范围 → 本地尺寸兜底。
    """
    for item in items:
        box = _bbox_of(item)
        is_baseish = (not box) or str(item.get("background") or "").strip().lower() == "opaque"
        if is_baseish:
            w, h = _parse_size(item.get("size") or item.get("imageSize") or item.get("resolution"))
            if w > 0 and h > 0:
                return w, h
    max_x = 0
    max_y = 0
    for item in items:
        nums = _floats((_bbox_of(item) or {}).get("absolute"))
        if len(nums) >= 4:
            max_x = max(max_x, int(round(nums[2])))
            max_y = max(max_y, int(round(nums[3])))
    if max_x > 0 and max_y > 0:
        return max(max_x, base_w), max(max_y, base_h)
    return base_w, base_h


def parse_layer_decomposition_results(payload: Any, base_w: int, base_h: int, id_seed: str = "psd") -> Dict[str, Any]:
    """results[] → {layers:[...], strategy, baseIndex, canvasSize}；layers[0] 恒为底图。

    layers 项：id/name/description/url/x/y/width/height/zIndex/visible/isBase。
    坐标与 canvasSize 同处上游画布像素空间；base_w/base_h 仅在无法判定时兜底。
    """
    items = _extract_items(payload)
    if not items:
        return {"layers": [], "strategy": "empty", "baseIndex": -1,
                "canvasSize": {"width": int(base_w) or 0, "height": int(base_h) or 0}}

    canvas_w, canvas_h = _canvas_size(items, base_w, base_h)

    z_pairs = [_z_of(item, index) for index, item in enumerate(items)]
    explicit_z = sum(1 for has_z, _ in z_pairs if has_z)
    # 只有多个显式 z 才敢排序；否则尊重数组顺序（旧实测数组序即叠放序）。
    order = (sorted(range(len(items)), key=lambda i: z_pairs[i][1])
             if explicit_z > 1 else list(range(len(items))))

    layers: List[Dict[str, Any]] = []
    base_done = False
    for slot, index in enumerate(order):
        item = items[index]
        url = str(item.get("url") or item.get("fileUrl") or item.get("imageUrl") or "").strip()
        if not url:
            continue
        layer_w, layer_h = _parse_size(item.get("size") or item.get("imageSize") or item.get("resolution"))
        box = _bbox_of(item)
        x, y, w, h = _box_to_rect(box, layer_w, layer_h, canvas_w, canvas_h)
        name = str(item.get("name") or item.get("label") or "").strip()
        description = str(item.get("description") or "").strip()
        background = str(item.get("background") or "").strip().lower()
        z_present, z_value = z_pairs[index]
        is_base = (not box and not name) or (z_present and z_value == 0) or (background == "opaque" and not base_done)
        if is_base and not base_done:
            base_done = True
            x, y = 0, 0
            w = w or canvas_w
            h = h or canvas_h
            name = name or "背景"
        elif not base_done and slot == len(order) - 1:
            # 全列表都找不到明显底图时，最后一张兜底当底图，保证 layers[0] 契约。
            is_base = True
            base_done = True
            x, y = 0, 0
            w, h = canvas_w or w, canvas_h or h
            name = name or "背景"
        if not name:
            name = f"图层 {len(layers) + 1}"
        layers.append({
            "name": name,
            "description": description,
            "url": url,
            "x": x,
            "y": y,
            "width": int(w),
            "height": int(h),
            "visible": True,
            "isBase": bool(is_base),
        })

    # 底图挪回 0 位（若上游把底图排在中间），统一重编号与 zIndex。
    base_items = [layer for layer in layers if layer.get("isBase")]
    if len(base_items) > 1:
        for extra in base_items[1:]:
            extra["isBase"] = False
    if base_items and layers[0] is not base_items[0]:
        layers.remove(base_items[0])
        layers.insert(0, base_items[0])
    for z, layer in enumerate(layers):
        layer["zIndex"] = z
        layer["id"] = f"{'base' if layer['isBase'] else 'layer'}_{z}_{id_seed}"
    if layers and not layers[0]["isBase"]:
        layers[0]["isBase"] = True
        layers[0]["x"], layers[0]["y"] = 0, 0
    strategy = "result_fields" if any(_bbox_of(item) for item in items) else "array_order"
    return {"layers": layers, "strategy": strategy, "baseIndex": 0 if layers else -1,
            "canvasSize": {"width": int(canvas_w) or 1, "height": int(canvas_h) or 1}}


def normalize_psd_layers(node_psd: Any) -> Dict[str, Any]:
    """把 node.psd 里前端可编辑的 layers 数组按当前顺序重编 zIndex，并保证底图在 0 位。

    导出 PSD 与回读共用：调用方传入编辑后的 layers（可见性、坐标、顺序可被用户改过），
    返回带稳定 id 与 zIndex 的规范化副本。"""
    if not isinstance(node_psd, dict):
        return {}
    layers = [dict(item) for item in (node_psd.get("layers") or []) if isinstance(item, dict)]
    bases = [item for item in layers if item.get("isBase")]
    if bases:
        base = bases[0]
        layers = [base] + [item for item in layers if item is not base]
        for extra in bases[1:]:
            extra["isBase"] = False
    for z, layer in enumerate(layers):
        layer["zIndex"] = z
        layer["x"] = int(layer.get("x") or 0)
        layer["y"] = int(layer.get("y") or 0)
        layer["width"] = max(1, int(layer.get("width") or 1))
        layer["height"] = max(1, int(layer.get("height") or 1))
        layer["visible"] = bool(layer.get("visible", True))
        # 翻转是纯渲染开关，不改变盒坐标；缺省 False 保证旧画布行为不变。
        layer["flipX"] = bool(layer.get("flipX", False))
        layer["flipY"] = bool(layer.get("flipY", False))
        layer["isBase"] = bool(layer.get("isBase")) or z == 0
    node_psd = dict(node_psd)
    node_psd["layers"] = layers
    return node_psd

# ---------------------------------------------------------------------------
# 识别文字（textRecognition）：真实字段位于 results[i].textRecognition，
# 顶层 text 可能为 null，description/name 只是描述，不能当正文。
# 结构见 tasks/p5/f2-real-results.md；这里只做提取与清洗，不决定是否落库。
TEXT_RECOGNITION_VERSION = 1
TEXT_MAX_CHARS = 2000
TEXT_MAX_ENTRIES = 50
_TEXT_STYLE_KEYS = (
    "similar_font_family", "foreground_color", "bold", "italic",
    "underline", "strikethrough", "shadow", "translucent",
    "font_size", "letter_spacing",
)


def _text_num(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str):
        try:
            number = float(value.strip())
        except ValueError:
            return None
    else:
        return None
    return number if math.isfinite(number) else None


def _text_box(raw: Any) -> Optional[Tuple[float, float, float, float]]:
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        return None
    values = [_text_num(item) for item in raw]
    if any(value is None for value in values):
        return None
    x0, y0, x1, y1 = values  # type: ignore[misc]
    if x1 <= x0 or y1 <= y0:
        return None
    return (float(x0), float(y0), float(x1), float(y1))


def _text_style(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    clean: Dict[str, Any] = {}
    for key in _TEXT_STYLE_KEYS:
        if key not in raw:
            continue
        value = raw[key]
        if isinstance(value, bool):
            clean[key] = value
        elif key in ("font_size", "letter_spacing"):
            number = _text_num(value)
            if number is not None and (key != "font_size" or number > 0):
                clean[key] = round(number, 2)
        elif isinstance(value, str):
            text = value.strip()
            if text and len(text) <= 64:
                clean[key] = text
    return clean


def _text_lines(recognition: Dict[str, Any]) -> List[Dict[str, Any]]:
    raw_lines = recognition.get("lines")
    if not isinstance(raw_lines, list):
        return []
    lines: List[Dict[str, Any]] = []
    for raw_line in raw_lines:
        if not isinstance(raw_line, dict):
            continue
        runs = raw_line.get("runs")
        texts: List[str] = []
        style: Dict[str, Any] = {}
        if isinstance(runs, list):
            for run in runs:
                if not isinstance(run, dict):
                    continue
                value = run.get("text")
                if isinstance(value, str) and value:
                    texts.append(value)
                if not style:
                    style = _text_style(run.get("style"))
        line_text = "".join(texts)
        if not line_text:
            continue
        raw_box = raw_line.get("bounding_box")
        box = _text_box(raw_box.get("absolute")) if isinstance(raw_box, dict) else None
        lines.append({
            "text": line_text,
            "box": box,
            "rotation_angle": _text_num(raw_line.get("rotation_angle")),
            "style": style,
        })
    return lines


def extract_text_entries(items: Any) -> List[Dict[str, Any]]:
    """从 results[] 提取可复制文字；坐标空间标记为 output_pixels（上游输出画布）。"""
    if not isinstance(items, (list, tuple)):
        return []
    entries: List[Dict[str, Any]] = []
    seen = set()
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        recognition = item.get("textRecognition")
        if not isinstance(recognition, dict):
            continue
        text = recognition.get("text")
        text = text.strip() if isinstance(text, str) else ""
        lines = _text_lines(recognition)
        if not text and lines:
            text = "\n".join(line["text"] for line in lines).strip()
        if not text:
            continue
        # 去重按「正文 + 位置」：多框里不同位置出现同样的字（如两个框各有一个 "10"）
        # 是两条独立文字，不能只因为内容相同就被吞掉；同位置重复才合并。
        box = lines[0]["box"] if lines and lines[0].get("box") else None
        dedupe_key = (text, tuple(box) if box else None)
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)
        entries.append({
            "id": f"text-{len(entries) + 1}",
            "sourceIndex": index,
            "text": text[:TEXT_MAX_CHARS],
            "lines": lines,
            "box": box,
            "space": "output_pixels" if lines and lines[0].get("box") else "unknown",
        })
        if len(entries) >= TEXT_MAX_ENTRIES:
            break
    return entries


def _results_output_size(items: Any) -> Optional[Tuple[float, float]]:
    """上游输出画布尺寸：results[0].size 形如 "1295x810"。"""
    if not isinstance(items, (list, tuple)):
        return None
    for item in items:
        if not isinstance(item, dict):
            continue
        raw = str(item.get("size") or "").strip().lower()
        if "x" not in raw:
            continue
        left, right = raw.split("x", 1)
        try:
            width, height = float(left), float(right)
        except ValueError:
            continue
        if width > 0 and height > 0:
            return (width, height)
    return None


def parse_text_recognition(
    payload: Any,
    canvas_width: float = 0,
    canvas_height: float = 0,
) -> Optional[Dict[str, Any]]:
    """整包 → node.psd.textRecognition 结构；没有可复制正文时返回 None。

    识别框是「上游输出画布像素」，而画布/PSD 用的是原图像素。给了画布尺寸时
    同步换算一份 ``boxCanvas`` 并记录 ``outputSize``，导出可编辑文字层直接用；
    换算失败只丢位置、不丢正文。
    """
    items = _extract_items(payload)
    entries = extract_text_entries(items)
    if not entries:
        return None
    output_size = _results_output_size(items)
    out_w, out_h = output_size or (0.0, 0.0)
    scale_x = (float(canvas_width) / out_w) if (canvas_width and out_w) else 0.0
    scale_y = (float(canvas_height) / out_h) if (canvas_height and out_h) else 0.0
    def _to_canvas(box):
        if not (isinstance(box, (list, tuple)) and len(box) == 4 and scale_x and scale_y):
            return None
        try:
            return [
                round(float(box[0]) * scale_x, 1), round(float(box[1]) * scale_y, 1),
                round(float(box[2]) * scale_x, 1), round(float(box[3]) * scale_y, 1),
            ]
        except (TypeError, ValueError):
            return None

    for entry in entries:
        converted = _to_canvas(entry.get("box"))
        if converted:
            entry["boxCanvas"] = converted
        for line in entry.get("lines") or []:
            if not isinstance(line, dict):
                continue
            line_converted = _to_canvas(line.get("box"))
            if line_converted:
                line["boxCanvas"] = line_converted
    result: Dict[str, Any] = {"version": TEXT_RECOGNITION_VERSION, "entries": entries}
    if output_size:
        result["outputSize"] = [round(out_w, 1), round(out_h, 1)]
    if canvas_width and canvas_height:
        result["canvasSize"] = [round(float(canvas_width), 1), round(float(canvas_height), 1)]
    return result

PSD_TEXT_FONT_LATIN = os.getenv("PSD_TEXT_FONT_LATIN", r"C:\Windows\Fonts\arial.ttf")
PSD_TEXT_FONT_CJK = os.getenv("PSD_TEXT_FONT_CJK", r"C:\Windows\Fonts\msyh.ttc")


def _fit_text_size(font_path, text, size, max_width, max_height):
    """字号先受框高约束，再按实际字宽收缩到框内（只缩不放）。

    识别给出的 font_size 是近似值；长文字放进窄框会溢出，溢出后文字层即便隐藏也
    很难看。测量失败时原样返回，绝不让导出因此失败。
    """
    if size <= 0:
        return size
    if max_height > 0:
        size = min(size, max_height * 1.05)
    if max_width <= 0:
        return max(4.0, size)
    try:
        from PIL import ImageFont
        font = ImageFont.truetype(str(font_path), int(round(size)))
        width = float(font.getlength(str(text)))
        if width > max_width > 0:
            # 字体按整数像素加载、字号又保留两位小数，直接按比例会差出 1–2px；
            # 留 2% 余量保证落进框内。
            size = size * (max_width / width) * 0.98
    except Exception:
        return max(4.0, size)
    return max(4.0, size)


def build_text_layer_specs(psd, width, height):
    """识别文字 → 可编辑文字层规格（默认隐藏，追加在来源层上方）。

    逐行生成：识别结果里的每一行都有自己的框，按行拆层位置才对得上；没有行框时
    退回整条文字。坐标只认解析阶段换算好的 ``boxCanvas``（原图像素），缺它说明是
    旧数据或换算失败——这类条目直接跳过，不猜位置。
    """
    recognition = (psd or {}).get("textRecognition")
    entries = (recognition or {}).get("entries") if isinstance(recognition, dict) else None
    if not isinstance(entries, list) or not entries:
        return []
    output_size = (recognition or {}).get("outputSize") or []
    scale_y = 0.0
    if isinstance(output_size, list) and len(output_size) == 2 and float(output_size[1] or 0) > 0:
        scale_y = float(height) / float(output_size[1])

    def _spec_for(text, box, style, source_index):
        try:
            x0, y0, x1, y1 = (float(v) for v in box)
        except (TypeError, ValueError):
            return None
        if x1 <= x0 or y1 <= y0:
            return None
        cjk = any("\u4e00" <= ch <= "\u9fff" for ch in text)
        font_path = PSD_TEXT_FONT_CJK if cjk else PSD_TEXT_FONT_LATIN
        font_name = "MicrosoftYaHei" if cjk else "ArialMT"
        if not os.path.isfile(font_path):
            return None
        size = 0.0
        try:
            size = float((style or {}).get("font_size") or 0.0)
        except (TypeError, ValueError):
            size = 0.0
        if size > 0 and scale_y:
            size *= scale_y
        if not (size > 0):
            size = max(6.0, (y1 - y0) * 0.8)
        size = _fit_text_size(font_path, text, size, max(1.0, x1 - x0), max(1.0, y1 - y0))
        size = max(4.0, min(400.0, size))
        rgb = (255, 255, 255)
        color = str((style or {}).get("foreground_color") or "").strip().lstrip("#")
        if len(color) == 6:
            try:
                rgb = (int(color[0:2], 16), int(color[2:4], 16), int(color[4:6], 16))
            except ValueError:
                pass
        label = " ".join(text.split())[:12] or "文字"
        return {
            "sourceIndex": source_index,
            "text_spec": {
                "text": text,
                "size": round(size, 2),
                "rgb": rgb,
                "x": round(x0, 1),
                "y": round(y1, 1),   # TySh 位置是基线，取该行框底部
                "font_path": font_path,
                "font_name": font_name,
                # 上游 bold/italic 实测不稳定（粗体字也可能报 false），只在明确为真时启用
                "bold": True if (style or {}).get("bold") is True else None,
                "italic": True if (style or {}).get("italic") is True else None,
            },
            "name": "文字：" + label,
            "visible": False,
        }

    out = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        whole_text = str(entry.get("text") or "").strip()
        source_index = entry.get("sourceIndex")
        lines = entry.get("lines") if isinstance(entry.get("lines"), list) else []
        line_specs = []
        for line in lines:
            if not isinstance(line, dict):
                continue
            line_text = str(line.get("text") or "").strip()
            box = line.get("boxCanvas")
            if not line_text or not box:
                continue
            spec = _spec_for(line_text, box, line.get("style") or {}, source_index)
            if spec:
                line_specs.append(spec)
        if line_specs:
            out.extend(line_specs)
            continue
        spec = _spec_for(whole_text, entry.get("boxCanvas"), {}, source_index)
        if spec:
            out.append(spec)
    return out


def text_spec_stats(psd, width, height):
    """返回文字层生成情况：{(生成层数, 因缺坐标跳过, 因字体缺失跳过)}。

    字体文件缺失（换机器、精简系统）时原来会静默少几层，用户只看到"文字层不见了"；
    这里把原因分类统计出来，交给界面提示。
    """
    recognition = (psd or {}).get("textRecognition") if isinstance(psd, dict) else None
    entries = (recognition or {}).get("entries") if isinstance(recognition, dict) else None
    if not isinstance(entries, list) or not entries:
        return {"built": 0, "noCanvasBox": 0, "noFont": 0}
    built = len(build_text_layer_specs(psd, width, height))
    no_box = count_unmapped_text_entries(psd)
    # 只对"有坐标、本该成层"的行计数字体缺失，避免把缺坐标的条目重复计入
    ready_lines = 0
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        if not str(entry.get("text") or "").strip():
            continue
        line_boxes = [
            line for line in (entry.get("lines") or [])
            if isinstance(line, dict) and str(line.get("text") or "").strip()
            and isinstance(line.get("boxCanvas"), list)
        ]
        if line_boxes:
            ready_lines += len(line_boxes)
        elif isinstance(entry.get("boxCanvas"), list):
            ready_lines += 1
    missing_font = max(0, ready_lines - built)
    return {"built": built, "noCanvasBox": no_box, "noFont": missing_font}


def merge_text_layer_specs(specs, text_layers):
    """把文字层插到对应来源层的上方；匹配不到来源层就放到最顶层。"""
    if not text_layers:
        return list(specs)
    ordered = [dict(item) for item in specs]
    pending = list(text_layers)
    for z in range(len(ordered) - 1, -1, -1):
        matched = [lay for lay in pending if lay.get("sourceIndex") == z]
        if not matched:
            continue
        insert_at = z + 1
        ordered[insert_at:insert_at] = [{k: v for k, v in lay.items() if k != "sourceIndex"} for lay in matched]
        pending = [lay for lay in pending if lay.get("sourceIndex") != z]
    if pending:
        ordered.extend({k: v for k, v in lay.items() if k != "sourceIndex"} for lay in pending)
    return ordered

def count_unmapped_text_entries(psd: Any) -> int:
    """统计「有正文、但没有画布坐标」的识别条目数。

    这类条目来自升级前的旧结果：只有上游输出像素坐标，换算不到画布，导出时
    会被跳过。数目交给界面提示用，不参与导出决策。
    """
    recognition = (psd or {}).get("textRecognition") if isinstance(psd, dict) else None
    entries = (recognition or {}).get("entries") if isinstance(recognition, dict) else None
    if not isinstance(entries, list):
        return 0
    count = 0
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        if not str(entry.get("text") or "").strip():
            continue
        has_line_box = any(
            isinstance(line, dict) and isinstance(line.get("boxCanvas"), list)
            for line in (entry.get("lines") or [])
        )
        if not isinstance(entry.get("boxCanvas"), list) and not has_line_box:
            count += 1
    return count
