# -*- coding: utf-8 -*-
"""P5 第一轮独立文字判分与脱敏探针（仅合成数据，不联网、不生成）。

这里的 observations 与 payload 是离线夹具格式，不代表任何上游真实返回字段。
正式服务器未接入，本工具不读写画布或生产结果。
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any, Dict, Iterable, List, Sequence, Tuple

SOURCE_SIZE = (1600, 1000)
OUTPUT_SIZE_FIXED = (800, 500)
EXPECTED_TITLE = "JACKPOT"
DISTRACTOR_TEXT = "16,347,963"
T5 = (600, 110, 1000, 190)
X3 = (600, 30, 1000, 90)

_CONTAINER_KEYS = ("results", "layers", "list", "items")
_WRAPPER_KEYS = ("data", "result")
_METADATA_KEYS = {
    "name", "label", "size", "boundingBox", "background", "zIndex", "zindex",
    "isBase", "font", "fontSize", "color", "confidence", "id", "layer",
    "lineHeight", "letterSpacing", "rotation",
}


def _number(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("value must be numeric")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("value must be finite")
    return number


def _size_pair(value: Any) -> Tuple[float, float]:
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise ValueError("size must contain two numbers")
    width, height = _number(value[0]), _number(value[1])
    if width <= 0 or height <= 0:
        raise ValueError("size must be positive")
    return width, height


def _box(value: Any) -> Tuple[float, float, float, float]:
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        raise ValueError("box must contain four numbers")
    x0, y0, x1, y1 = (_number(v) for v in value)
    if x1 <= x0 or y1 <= y0:
        raise ValueError("box must have positive area")
    return x0, y0, x1, y1


def classify_text(text: Any, expected: str = EXPECTED_TITLE, distractor: str = DISTRACTOR_TEXT) -> Dict[str, Any]:
    """仅按原文比较；不去内部空白、不改大小写标点，不回显原串。"""
    if not isinstance(text, str):
        return {
            "category": "invalid_type", "exact_match": False, "trim_only_match": False,
            "trimmed_match": False, "case_mismatch_only": False, "contains_expected": False,
            "distractor_present": False, "both_present": False,
        }
    trimmed = text.strip()
    exact = text == expected
    trim_only = (not exact) and trimmed == expected
    case_only = (not exact) and (not trim_only) and trimmed.casefold() == expected.casefold()
    contains_expected = expected in text
    distractor_present = distractor in text
    both_present = contains_expected and distractor_present
    if exact:
        category = "exact"
    elif trim_only:
        category = "surrounding_whitespace"
    elif case_only:
        category = "case_mismatch"
    elif trimmed == distractor:
        category = "distractor"
    elif both_present:
        category = "mixed_text"
    elif contains_expected:
        category = "contains_expected_only"
    elif distractor_present:
        category = "distractor_mention"
    else:
        category = "other"
    return {
        "category": category,
        "exact_match": exact,
        "trim_only_match": trim_only,
        "trimmed_match": exact or trim_only,
        "case_mismatch_only": case_only,
        "contains_expected": contains_expected,
        "distractor_present": distractor_present,
        "both_present": both_present,
    }


def score_text_items(items: Iterable[Any], expected: str = EXPECTED_TITLE, distractor: str = DISTRACTOR_TEXT) -> Dict[str, Any]:
    """聚合多条合成文字条目，分开统计正文质量和干扰项。"""
    classified: List[Dict[str, Any]] = []
    for item in items or []:
        text = item.get("text") if isinstance(item, dict) else item
        classified.append(classify_text(text, expected=expected, distractor=distractor))
    counts = {
        "exact": 0, "surrounding_whitespace": 0, "case_mismatch": 0,
        "distractor": 0, "distractor_mention": 0, "mixed_text": 0,
        "contains_expected_only": 0, "other": 0, "invalid_type": 0,
    }
    for entry in classified:
        counts[entry["category"]] += 1
    exact_count = counts["exact"]
    distractor_present = any(entry["distractor_present"] for entry in classified)
    extra_non_exact = len(classified) - exact_count
    if exact_count > 0:
        if distractor_present:
            verdict = "exact_with_distractor"
        elif extra_non_exact > 0:
            verdict = "exact_with_other"
        else:
            verdict = "exact"
    elif counts["surrounding_whitespace"] > 0:
        verdict = "surrounding_whitespace_only"
    elif counts["case_mismatch"] > 0:
        verdict = "case_mismatch_only"
    elif counts["mixed_text"] > 0:
        verdict = "mixed_text_only"
    elif counts["distractor"] + counts["distractor_mention"] > 0:
        verdict = "distractor_only"
    elif counts["contains_expected_only"] + counts["other"] > 0:
        verdict = "no_exact_match"
    elif counts["invalid_type"] > 0:
        verdict = "invalid_only"
    else:
        verdict = "no_text_items"
    return {
        "verdict": verdict,
        "observed_count": len(classified),
        "exact_count": exact_count,
        "exact_match": exact_count > 0,
        "trim_only_count": counts["surrounding_whitespace"],
        "trimmed_match": exact_count > 0 or counts["surrounding_whitespace"] > 0,
        "case_mismatch_count": counts["case_mismatch"],
        "distractor_only_count": counts["distractor"] + counts["distractor_mention"],
        "mixed_count": counts["mixed_text"],
        "expected_mention_count": counts["contains_expected_only"],
        "other_count": counts["other"],
        "invalid_type_count": counts["invalid_type"],
        "distractor_present": distractor_present,
        "both_present": any(entry["both_present"] for entry in classified),
    }


def map_box_output_pixels_to_source(
    box: Sequence[Any],
    output_size: Sequence[Any],
    source_size: Sequence[Any] = SOURCE_SIZE,
) -> Tuple[float, float, float, float]:
    """把已确认是输出画布像素的文字框映回原图坐标；每端独立换算，不二次缩放。"""
    x0, y0, x1, y1 = _box(box)
    out_w, out_h = _size_pair(output_size)
    src_w, src_h = _size_pair(source_size)
    sx, sy = src_w / out_w, src_h / out_h
    return (x0 * sx, y0 * sy, x1 * sx, y1 * sy)


def map_text_box(
    box: Any,
    *,
    output_size: Sequence[Any] = OUTPUT_SIZE_FIXED,
    source_size: Sequence[Any] = SOURCE_SIZE,
    space: Any = None,
) -> Dict[str, Any]:
    """只有明确声明为 output_pixels 才换算；其余单位不猜。"""
    if space is None or space in ("", "unknown", "unspecified"):
        return {"status": "space_unknown", "mapped": None, "center": None}
    if space != "output_pixels":
        return {"status": "unsupported_space", "mapped": None, "center": None}
    try:
        mapped = map_box_output_pixels_to_source(box, output_size, source_size)
    except (TypeError, ValueError):
        return {"status": "invalid_box", "mapped": None, "center": None}
    return {
        "status": "ok",
        "mapped": mapped,
        "center": ((mapped[0] + mapped[2]) / 2.0, (mapped[1] + mapped[3]) / 2.0),
    }


def _center_inside(center: Sequence[float], rect: Sequence[float]) -> bool:
    return rect[0] <= center[0] < rect[2] and rect[1] <= center[1] < rect[3]


def _overlap_area(a: Sequence[float], b: Sequence[float]) -> float:
    width = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    height = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    return width * height


def judge_text_observation(
    observations: Iterable[Dict[str, Any]],
    *,
    output_size: Sequence[Any] = OUTPUT_SIZE_FIXED,
    source_size: Sequence[Any] = SOURCE_SIZE,
    expected: str = EXPECTED_TITLE,
    distractor: str = DISTRACTOR_TEXT,
    target_rect: Sequence[float] = T5,
    distractor_rect: Sequence[float] = X3,
) -> Dict[str, Any]:
    """对合成观测同时评正文和目标位置；输出只含判定，不含原始正文/URL。"""
    items = list(observations or [])
    content = score_text_items(
        [item.get("text") if isinstance(item, dict) else item for item in items],
        expected=expected,
        distractor=distractor,
    )
    candidate_indices = []
    for index, item in enumerate(items):
        classified = classify_text(
            item.get("text") if isinstance(item, dict) else item,
            expected=expected, distractor=distractor,
        )
        if classified["contains_expected"] or classified["trim_only_match"] or classified["case_mismatch_only"]:
            candidate_indices.append(index)
    position: Dict[str, Any] = {
        "status": "no_title_candidate",
        "title_candidate_count": len(candidate_indices),
        "center": None,
        "overlaps_target": False,
        "overlaps_distractor": False,
    }
    reasons: List[str] = []
    if candidate_indices:
        if len(candidate_indices) > 1:
            position["status"] = "multiple_candidates"
        else:
            observation = items[candidate_indices[0]]
            kind = observation.get("kind", "text") if isinstance(observation, dict) else "text"
            if kind in ("element", "image", "element_box"):
                position["status"] = "element_box_only"
            elif not isinstance(observation, dict) or observation.get("box") is None:
                position["status"] = "missing_box"
            else:
                try:
                    _size_pair(output_size)
                    _size_pair(source_size)
                except (TypeError, ValueError):
                    position["status"] = "invalid_size"
                else:
                    mapped = map_text_box(
                        observation.get("box"), output_size=output_size,
                        source_size=source_size, space=observation.get("space"),
                    )
                    if mapped["status"] != "ok":
                        position["status"] = mapped["status"]
                    else:
                        box = mapped["mapped"]
                        center = mapped["center"]
                        target_overlap = _overlap_area(box, target_rect)
                        distractor_overlap = _overlap_area(box, distractor_rect)
                        position.update({
                            "center": center,
                            "overlaps_target": target_overlap > 0,
                            "overlaps_distractor": distractor_overlap > 0,
                        })
                        if target_overlap > 0 and distractor_overlap > 0:
                            position["status"] = "cross_zone"
                        elif _center_inside(center, distractor_rect):
                            position["status"] = "inside_distractor"
                        elif _center_inside(center, target_rect):
                            position["status"] = "inside_target"
                        elif target_overlap > 0 or distractor_overlap > 0:
                            position["status"] = "cross_zone"
                        else:
                            position["status"] = "outside_target"
    passed = content["verdict"] == "exact" and position["status"] == "inside_target"
    if passed:
        reasons = ["exact_text", "center_inside_target", "no_distractor_or_overlap"]
    else:
        if content["verdict"] != "exact":
            reasons.append("content_not_exact")
        if position["status"] != "inside_target":
            reasons.append("position_not_confirmed")
        if content["distractor_present"]:
            reasons.append("distractor_present")
    return {
        "content": content,
        "position": position,
        "targeted_extraction_pass": passed,
        "reasons": reasons,
    }


def summarize_result_structure(
    payload: Any,
    *,
    text_keys: Sequence[str] = ("text",),
    nested_text_keys: Sequence[str] = ("textRecognition",),
    url_keys: Sequence[str] = ("url", "fileUrl", "imageUrl"),
    description_keys: Sequence[str] = ("description",),
    max_depth: int = 16,
) -> Dict[str, Any]:
    """观察合成/脱敏结构，只输出已知容器路径和计数；未知键名与所有原值均不输出。"""
    text_key_set = {str(key) for key in text_keys}
    nested_key_set = {str(key) for key in nested_text_keys}
    url_key_set = {str(key) for key in url_keys}
    desc_key_set = {str(key) for key in description_keys}
    recognized = text_key_set | nested_key_set | url_key_set | desc_key_set | _METADATA_KEYS
    containers: List[Tuple[Tuple[str, ...], List[Any]]] = []
    other_fields_ignored = 0
    truncated = False

    def inspect_container(path: Tuple[str, ...], entries: List[Any], depth: int) -> None:
        nonlocal other_fields_ignored, truncated
        if depth > max_depth:
            truncated = True
            return
        containers.append((path, entries))
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            other_fields_ignored += sum(1 for key in entry if key not in recognized)

    def visit(node: Any, path: Tuple[str, ...], depth: int) -> None:
        nonlocal other_fields_ignored, truncated
        if depth > max_depth:
            truncated = True
            return
        if isinstance(node, list):
            inspect_container(path, node, depth)
            return
        if not isinstance(node, dict):
            return
        for key, value in node.items():
            if key in _CONTAINER_KEYS and isinstance(value, list):
                inspect_container(path + (key,), value, depth + 1)
            elif key in _WRAPPER_KEYS and isinstance(value, dict):
                other_fields_ignored += sum(1 for child in value if child not in recognized)
                visit(value, path + (key,), depth + 1)
            elif key in _WRAPPER_KEYS and isinstance(value, list):
                inspect_container(path + (key,), value, depth + 1)
            elif key not in recognized and path == ():
                other_fields_ignored += 1

    if isinstance(payload, list):
        inspect_container(("$",), payload, 0)
    elif isinstance(payload, dict):
        visit(payload, (), 0)

    entries_seen = 0
    entries_with_text_field = 0
    entries_with_nonempty_text = 0
    entries_with_nonempty_text_without_url = 0
    entries_with_text_and_url = 0
    entries_with_nonempty_url = 0
    entries_only_description = 0
    text_nonstring_count = 0
    records: List[Dict[str, Any]] = []
    for path, entries in containers:
        dict_items = [entry for entry in entries if isinstance(entry, dict)]
        records.append({
            "path": ".".join(path),
            "item_count": len(entries),
            "dict_item_count": len(dict_items),
        })
        for entry in dict_items:
            entries_seen += 1
            text_present = any(key in entry for key in text_key_set)
            text_values = [entry.get(key) for key in text_key_set if key in entry]
            # 真实上游把识别结果放在 results[i].textRecognition.text 的嵌套结构里；
            # 顶层 text 可能为 null。这里把嵌套结构里的 text 一并计入。
            for key in nested_key_set:
                nested = entry.get(key)
                if isinstance(nested, dict) and "text" in nested:
                    text_present = True
                    text_values.append(nested.get("text"))
            nonempty_text = any(isinstance(value, str) and value.strip() for value in text_values)
            nonstring_text = any(value is not None and not isinstance(value, str) for value in text_values)
            url_present = any(isinstance(entry.get(key), str) and entry.get(key).strip() for key in url_key_set)
            desc_present = any(isinstance(entry.get(key), str) and entry.get(key).strip() for key in desc_key_set)
            if text_present:
                entries_with_text_field += 1
            if nonstring_text:
                text_nonstring_count += 1
            if nonempty_text:
                entries_with_nonempty_text += 1
                if url_present:
                    entries_with_text_and_url += 1
                else:
                    entries_with_nonempty_text_without_url += 1
            if url_present:
                entries_with_nonempty_url += 1
            if desc_present and not nonempty_text and not url_present:
                entries_only_description += 1

    if not containers:
        state = "not_seen"
    elif entries_seen == 0:
        state = "empty"
    elif entries_with_nonempty_text > 0:
        state = "seen_text_present"
    elif text_nonstring_count > 0:
        state = "seen_text_nonstring"
    elif entries_with_text_field > 0:
        state = "seen_text_empty"
    else:
        state = "seen_no_text_field"
    return {
        "payload_type": type(payload).__name__ if payload is not None else "None",
        "containers": records,
        "container_state": state,
        "entries_seen": entries_seen,
        "entries_with_text_field": entries_with_text_field,
        "entries_with_nonempty_text": entries_with_nonempty_text,
        "entries_with_nonempty_text_without_url": entries_with_nonempty_text_without_url,
        "entries_with_text_and_url": entries_with_text_and_url,
        "entries_with_nonempty_url": entries_with_nonempty_url,
        "entries_only_description": entries_only_description,
        "text_nonstring_count": text_nonstring_count,
        "other_fields_ignored": other_fields_ignored,
        "truncated": truncated,
    }


def safe_error_summary(error: Any) -> Dict[str, str]:
    """错误只暴露异常类型，绝不带消息、URL、密钥或响应片段。"""
    name = type(error).__name__ if isinstance(error, BaseException) else "Unknown"
    return {"error_type": name, "message": "<redacted>"}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="P5 合成文字判定离线探针（不联网）")
    parser.add_argument("command", choices=("evaluate", "structure"))
    parser.add_argument("--input", required=True)
    parser.add_argument("--output")
    args = parser.parse_args(argv)
    had_error = False
    try:
        payload = json.loads(Path(args.input).read_text(encoding="utf-8"))
        if args.command == "evaluate":
            observations = payload.get("observations") if isinstance(payload, dict) else payload
            if not isinstance(observations, list):
                raise ValueError("evaluation fixture must contain observations list")
            report = judge_text_observation(observations)
        else:
            report = summarize_result_structure(payload)
    except Exception as exc:
        report = safe_error_summary(exc)
        had_error = True
    rendered = json.dumps(report, ensure_ascii=False, sort_keys=True, indent=2)
    if args.output:
        Path(args.output).write_text(rendered + "\n", encoding="utf-8")
    print(rendered)
    return 1 if had_error else 0


if __name__ == "__main__":
    raise SystemExit(main())
