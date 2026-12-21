# -*- coding: utf-8 -*-
"""P5-B 真实文字识别结构解析的离线测试（夹具按 F2 真实回包脱敏而来）。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools import psd_text_recognition as rec  # noqa: E402


def real_item(text="JACKPOT", box=("566", "100", "730", "148"), size=39.9, family="Cal Sans"):
    return {
        "url": "/assets/layer.png",
        "outputType": "png",
        "text": None,
        "size": "1084x967",
        "description": "描述不是正文",
        "name": "名称也不是正文",
        "boundingBox": {"absolute": [530, 18, 762, 225], "normalized": [409, 22, 588, 278]},
        "textRecognition": {
            "text": text,
            "lines": [{
                "runs": [{"text": text, "style": {
                    "similar_font_family": family, "foreground_color": "#F4F4F5",
                    "bold": False, "italic": False, "font_size": size, "letter_spacing": "0",
                }}],
                "bounding_box": {"absolute": list(box), "normalized": ["437", "123", "564", "183"]},
                "unrotated_bounding_box": {"absolute": list(box)},
                "rotation_angle": "0",
            }],
        },
        "zindex": 1,
    }


def base_item():
    return {"url": "/assets/base.png", "outputType": "png", "text": None,
            "size": "1295x810", "background": "opaque", "zindex": 0}


class ExtractTest(unittest.TestCase):
    def test_reads_nested_text_recognition_not_description(self):
        entries = rec.extract_entries([base_item(), real_item()])
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["text"], "JACKPOT")
        self.assertNotIn("描述", entries[0]["text"])
        self.assertEqual(entries[0]["source_index"], 1)
        self.assertEqual(entries[0]["id"], "text-1")

    def test_string_coordinates_become_known_space(self):
        entry = rec.extract_entries([real_item()])[0]
        self.assertEqual(entry["box"], (566.0, 100.0, 730.0, 148.0))
        self.assertEqual(entry["space"], "output_pixels")

    def test_style_is_whitelisted_and_rounded(self):
        entry = rec.extract_entries([real_item()])[0]
        style = entry["lines"][0]["style"]
        self.assertEqual(style["similar_font_family"], "Cal Sans")
        self.assertEqual(style["font_size"], 39.9)
        self.assertIs(style["bold"], False)
        self.assertNotIn("unknown_key", style)

    def test_top_level_text_null_and_empty_recognition_ignored(self):
        item = real_item(text="")
        item["textRecognition"]["text"] = None
        item["textRecognition"]["lines"] = []
        self.assertEqual(rec.extract_entries([base_item(), item]), [])

    def test_missing_lines_falls_back_to_text_and_unknown_position(self):
        item = real_item(text="ONLY TOP LEVEL")
        item["textRecognition"]["lines"] = []
        entry = rec.extract_entries([item])[0]
        self.assertEqual(entry["text"], "ONLY TOP LEVEL")
        self.assertIsNone(entry["box"])
        self.assertEqual(entry["space"], "unknown")

    def test_multiline_joins_lines_and_keeps_first_box(self):
        item = real_item(text="第一行")
        item["textRecognition"]["lines"] = [
            {"runs": [{"text": "第一行"}], "bounding_box": {"absolute": ["10", "20", "110", "60"]}},
            {"runs": [{"text": "第二行"}], "bounding_box": {"absolute": ["10", "70", "110", "110"]}},
        ]
        entry = rec.extract_entries([item])[0]
        self.assertEqual(entry["text"], "第一行")  # 顶层 text 优先，行用于展示
        self.assertEqual(len(entry["lines"]), 2)
        self.assertEqual(entry["box"], (10.0, 20.0, 110.0, 60.0))

    def test_duplicate_text_kept_once(self):
        entries = rec.extract_entries([real_item(), real_item()])
        self.assertEqual(len(entries), 1)

    def test_bad_boxes_rejected_but_text_kept(self):
        for box in (("730", "100", "566", "148"), ("a", "100", "730", "148"), ("1", "2", "3")):
            item = real_item(box=box)
            entry = rec.extract_entries([item])[0]
            self.assertIsNone(entry["box"], box)
            self.assertEqual(entry["text"], "JACKPOT")

    def test_non_dict_and_missing_recognition_are_skipped(self):
        self.assertEqual(rec.extract_entries([None, {}, {"textRecognition": None}]), [])

    def test_long_text_is_capped(self):
        item = real_item(text="字" * 5000)
        entry = rec.extract_entries([item])[0]
        self.assertEqual(len(entry["text"]), rec.MAX_TEXT_CHARS)


class UiViewTest(unittest.TestCase):
    def test_ui_view_exposes_text_and_position_flag(self):
        entries = rec.extract_entries([real_item()])
        view = rec.describe_for_ui(entries)
        self.assertEqual(view["count"], 1)
        self.assertTrue(view["has_position"])
        self.assertEqual(view["items"][0]["text"], "JACKPOT")
        self.assertTrue(view["items"][0]["position_confirmed"])

    def test_ui_view_marks_unconfirmed_position(self):
        item = real_item()
        item["textRecognition"]["lines"] = []
        view = rec.describe_for_ui(rec.extract_entries([item]))
        self.assertFalse(view["has_position"])
        self.assertFalse(view["items"][0]["position_confirmed"])


if __name__ == "__main__":
    unittest.main()