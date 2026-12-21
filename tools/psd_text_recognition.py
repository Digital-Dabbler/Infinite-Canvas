# -*- coding: utf-8 -*-
"""P5-B 识别文字解析的参考入口。

实现在 `psd_layers.extract_text_entries` / `psd_layers.parse_text_recognition`
（生产任务链复用同一份代码），本模块只是给离线脚本与测试用的薄封装，
避免出现两套解析逻辑。
"""
from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, Dict, List, Sequence

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import psd_layers  # noqa: E402

MAX_TEXT_CHARS = psd_layers.TEXT_MAX_CHARS
MAX_ENTRIES = psd_layers.TEXT_MAX_ENTRIES


def extract_entries(items: Sequence[Any]) -> List[Dict[str, Any]]:
    """等价于 psd_layers.extract_text_entries；保留旧字段名 `source_index`。"""
    entries = psd_layers.extract_text_entries(list(items or []))
    for entry in entries:
        entry["source_index"] = entry.get("sourceIndex")
    return entries


def describe_for_ui(entries: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """给界面用的最小视图：只含可复制正文与是否已确认位置。"""
    items = []
    for entry in entries or []:
        lines = entry.get("lines") or [{}]
        items.append({
            "id": entry.get("id"),
            "text": entry.get("text", ""),
            "position_confirmed": bool(entry.get("box")),
            "style_hint": lines[0].get("style", {}) if isinstance(lines[0], dict) else {},
        })
    return {"count": len(items), "items": items, "has_position": any(i["position_confirmed"] for i in items)}
