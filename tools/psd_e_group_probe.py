# -*- coding: utf-8 -*-
"""E 组（双框）离线判分夹具：纯函数，不联网、不渲染、不涉及费用。

为什么单独一份：旧工具 `psd_probe_offline.score_layers` 按「单一目标集合 + 干扰物」
判分，E 组里 T1 与 X1 都是目标、英文标签是干扰物，直接套用会把正确结果判成失败。
这里按「两个选区各自找候选」的口径判，规则见 tasks/p4/plan.md「多框放行条件」。

口径（与计划一致，不臆造）：
  * 每个选区独立统计：中心落在框内的图层算该框候选；
  * 同一个目标被两个框同时命中 → 记为跨框歧义，不算通过；
  * 一层里同时含两个目标（合层） → 记为 merged，不算通过；
  * 候选图层大面积覆盖干扰标签 → 记为 label_caught；
  * 框外图层一律不计分，但也不惩罚——本夹具不判断「框外是否保留」。
"""
from __future__ import annotations

from typing import Any, Dict, Iterable, List, Sequence, Tuple

# 与原 E 组样例一致：横向 12.5%–27.5% / 72.5%–87.5%，纵向 22%–42%
REGIONS: Dict[str, Tuple[float, float, float, float]] = {
    "left": (0.125, 0.22, 0.275, 0.42),
    "right": (0.725, 0.22, 0.875, 0.42),
}
REGION_LABELS = {"left": "①", "right": "②"}
# 原 S1 图右上角的英文标签区（干扰物，不应被拆成层）
LABEL_REGION = (0.72, 0.04, 0.98, 0.12)


def _percent_to_rect(rect: Sequence[float], width: int, height: int) -> Tuple[float, float, float, float]:
    return (rect[0] * width, rect[1] * height, rect[2] * width, rect[3] * height)


def _center(rect: Sequence[float]) -> Tuple[float, float]:
    return ((rect[0] + rect[2]) / 2.0, (rect[1] + rect[3]) / 2.0)


def _inside(point: Sequence[float], rect: Sequence[float]) -> bool:
    return rect[0] <= point[0] <= rect[2] and rect[1] <= point[1] <= rect[3]


def _intersection(a: Sequence[float], b: Sequence[float]) -> float:
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    return max(0.0, w) * max(0.0, h)


def _area(rect: Sequence[float]) -> float:
    return max(0.0, rect[2] - rect[0]) * max(0.0, rect[3] - rect[1])


def _targets_of(layer: Dict[str, Any]) -> List[str]:
    raw = layer.get("contains")
    if isinstance(raw, list):
        return [str(item) for item in raw if str(item).strip()]
    return []


def judge_regions(
    layers: Iterable[Dict[str, Any]],
    image_size: Tuple[int, int],
    *,
    expected_per_region: Dict[str, int] | None = None,
) -> Dict[str, Any]:
    """按两个选区判分；expected_per_region 默认每框 1 个目标。"""
    width, height = int(image_size[0]), int(image_size[1])
    expected = expected_per_region or {name: 1 for name in REGIONS}
    region_rects = {name: _percent_to_rect(rect, width, height) for name, rect in REGIONS.items()}
    label_rect = _percent_to_rect(LABEL_REGION, width, height)

    candidates: Dict[str, List[int]] = {name: [] for name in REGIONS}
    merged: List[int] = []
    label_caught: List[int] = []
    spanning: List[int] = []
    kept = 0

    for index, layer in enumerate(layers or []):
        rect = layer.get("rect")
        if not (isinstance(rect, (list, tuple)) and len(rect) == 4):
            continue
        targets = _targets_of(layer)
        # 合层：一层里标了多个目标，无论落在哪都不算通过
        if len(targets) > 1:
            merged.append(index)
        # 跨框：一层同时覆盖两个选区中心，或自身中心落不进任何一个框但横跨两框
        covered = [name for name, region in region_rects.items() if _inside(_center(region), rect)]
        if len(covered) > 1:
            spanning.append(index)
        # 夹带英文标签：大面积覆盖标签区且没有目标标注
        overlap = _intersection(rect, label_rect)
        if _area(rect) > 0 and overlap / _area(rect) >= 0.5 and not targets:
            label_caught.append(index)
        # 只看中心归属；跨框层不分配给任何一方
        center = _center(rect)
        hits = [name for name, region in region_rects.items() if _inside(center, region)]
        if not hits:
            kept += 1  # 框外图层：不参与判分
            continue
        if len(hits) > 1:
            if index not in spanning:
                spanning.append(index)
            continue
        candidates[hits[0]].append(index)

    per_region = {}
    passed = True
    for name, rect in region_rects.items():
        found = len(candidates[name])
        need = int(expected.get(name, 1))
        region_ok = found >= need
        per_region[name] = {
            "label": REGION_LABELS[name],
            "found": found,
            "need": need,
            "ok": region_ok,
        }
        passed = passed and region_ok

    if merged or label_caught or spanning:
        passed = False

    return {
        "per_region": per_region,
        "merged_layers": merged,
        "label_caught_layers": label_caught,
        "spanning_layers": spanning,
        "outside_layers_kept": kept,
        "pass": passed,
    }


def summarize(verdict: Dict[str, Any]) -> str:
    """给报告用的一句话；不渲染、不外发。"""
    parts = []
    for name, info in (verdict.get("per_region") or {}).items():
        state = "命中" if info["ok"] else "未命中"
        parts.append(f"{info['label']} {state}（{info['found']}/{info['need']}）")
    if verdict.get("merged_layers"):
        parts.append("存在合层")
    if verdict.get("spanning_layers"):
        parts.append("存在跨框层")
    if verdict.get("label_caught_layers"):
        parts.append("夹带英文标签")
    parts.append("通过" if verdict.get("pass") else "不通过")
    return " · ".join(parts)