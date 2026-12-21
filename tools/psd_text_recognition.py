# -*- coding: utf-8 -*-
"""P5-B 真实文字识别结果的解析与归一化（纯函数，无网络、无 IO）。

依据 2026-12-21 国际站真实回包（见 tasks/p5/f2-real-results.md）：
  results[i].textRecognition = {
      "text": "JACKPOT",
      "lines": [{
          "runs": [{"text": "JACKPOT", "style": {...}}],
          "bounding_box": {"absolute": ["566","100","730","148"], "normalized": [...]},
          "unrotated_bounding_box": {...},
          "rotation_angle": "0"
      }]
  }

要点：
  * 顶层 `text` 可能为 null，识别正文可能在 `textRecognition.text`；
  * `description` / `name` 是描述，不能当正文；
  * 坐标是**字符串**，单位是上游输出画布像素；
  * `style` 只作提示（相似字体、近似颜色），不能当作还原依据。

本模块只做结构提取与清洗，不决定是否持久化、也不写入画布。
"""
from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Sequence, Tuple

MAX_TEXT_CHARS = 2000
MAX_ENTRIES = 50
_ALLOWED_STYLE_KEYS = (
    "similar_font_family", "foreground_color", "bold", "italic",
    "underline", "strikethrough", "shadow", "translucent",
    "font_size", "letter_spacing",
)


def _num(value: Any) -> Optional[float]:
    """把字符串/数字坐标转成有限浮点；其它一律视为缺失。"""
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


def _box(raw: Any) -> Optional[Tuple[float, float, float, float]]:
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        return None
    values = [_num(item) for item in raw]
    if any(value is None for value in values):
        return None
    x0, y0, x1, y1 = values  # type: ignore[misc]
    if x1 <= x0 or y1 <= y0:
        return None
    return (float(x0), float(y0), float(x1), float(y1))


def _style(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    clean: Dict[str, Any] = {}
    for key in _ALLOWED_STYLE_KEYS:
        if key not in raw:
            continue
        value = raw[key]
        if isinstance(value, bool):
            clean[key] = value
        elif key == "font_size":
            number = _num(value)
            if number is not None and number > 0:
                clean[key] = round(number, 2)
        elif key == "letter_spacing":
            number = _num(value)
            if number is not None:
                clean[key] = number
        elif isinstance(value, str):
            text = value.strip()
            if text and len(text) <= 64:
                clean[key] = text
    return clean


def _lines(recognition: Dict[str, Any]) -> List[Dict[str, Any]]:
    """提取每行：文本、盒子、旋转角、样式提示。只接受已确认的字段。"""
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
                    style = _style(run.get("style"))
        line_text = "".join(texts)
        if not line_text:
            continue
        box = _box((raw_line.get("bounding_box") or {}).get("absolute")) if isinstance(raw_line.get("bounding_box"), dict) else None
        rotation = _num(raw_line.get("rotation_angle"))
        lines.append({
            "text": line_text,
            "box": box,
            "rotation_angle": rotation,
            "style": style,
        })
    return lines


def extract_entries(items: Sequence[Any]) -> List[Dict[str, Any]]:
    """从 results[] 提取文字条目；每条含稳定编号、正文、行、盒子与来源序号。

    只为真实含识别结果的条目产出；底图或纯图片条目不产出。
    """
    entries: List[Dict[str, Any]] = []
    seen = set()
    for index, item in enumerate(items or []):
        if not isinstance(item, dict):
            continue
        recognition = item.get("textRecognition")
        if not isinstance(recognition, dict):
            continue
        text = recognition.get("text")
        if not isinstance(text, str):
            text = ""
        text = text.strip()
        lines = _lines(recognition)
        if not text and lines:
            text = "\n".join(line["text"] for line in lines).strip()
        if not text:
            continue
        if len(text) > MAX_TEXT_CHARS:
            text = text[:MAX_TEXT_CHARS]
        if text in seen:  # 同一段文字只保留一条，避免重复复制
            continue
        seen.add(text)
        box = lines[0]["box"] if lines and lines[0].get("box") else None
        entries.append({
            "id": f"text-{len(entries) + 1}",
            "source_index": index,
            "text": text,
            "lines": lines,
            "box": box,
            "space": "output_pixels" if box else "unknown",
        })
        if len(entries) >= MAX_ENTRIES:
            break
    return entries


def describe_for_ui(entries: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """给界面用的最小视图：只含可复制正文与是否已确认位置。"""
    list_items = []
    for entry in entries or []:
        list_items.append({
            "id": entry.get("id"),
            "text": entry.get("text", ""),
            "position_confirmed": bool(entry.get("box")),
            "style_hint": (entry.get("lines") or [{}])[0].get("style") if entry.get("lines") else {},
        })
    return {"count": len(list_items), "items": list_items, "has_position": any(i["position_confirmed"] for i in list_items)}