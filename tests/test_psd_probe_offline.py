# -*- coding: utf-8 -*-
"""P3 离线演练测试：坐标、裁图、判分、脱敏、预算；不联网、不生成。"""

import math
import sys
import unittest
from decimal import Decimal
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import tools.psd_probe_offline as probe  # noqa: E402


class GeometryTest(unittest.TestCase):
    def test_o01_rect_normalization_and_rejection(self):
        self.assertEqual(probe.normalize_rect(420, 400, 220, 240), (220, 240, 420, 400))
        self.assertEqual(
            probe.clamp_rect((-10, 90, 1700, 1200), 1600, 1000),
            (0, 90, 1600, 1000),
        )
        for rect in [(1, 1, 1, 2), (1, 1, 2, 1), (1, 1, 3, 3, 4), (float("nan"), 1, 2, 3)]:
            with self.assertRaises(ValueError):
                probe.normalize_rect(*rect)

    def test_o02_viewport_roundtrip(self):
        for scale in (0.5, 1, 2, 8):
            for pan in ((0, 0), (37, -19)):
                source = (311, 237)
                view = probe.source_to_viewport(source, (12, 8), pan, scale)
                back = probe.viewport_to_source(view, (12, 8), pan, scale)
                self.assertTrue(all(abs(a - b) <= 1 for a, b in zip(source, back)))

    def test_o03_crop_and_upstream_mapping(self):
        crop = probe.crop_rect((200, 220, 440, 420), 1600, 1000)
        self.assertEqual(crop, (200, 220, 440, 420))
        self.assertEqual(probe.crop_size(crop), (240, 200))
        mapped = probe.map_bbox_to_source((100, 100, 1100, 900), crop, (1200, 1000))
        self.assertEqual(mapped, (220, 240, 420, 400))
        self.assertEqual(mapped, probe.TARGETS["T1"])

    def test_o04_absolute_normalized_and_conflict(self):
        absolute = (100, 100, 1100, 900)
        normalized = probe.normalized_thousandths_to_absolute((83, 100, 917, 900), 1200, 1000)
        self.assertEqual(normalized, absolute)
        crop = probe.crop_rect((200, 220, 440, 420), 1600, 1000)
        self.assertEqual(probe.map_bbox_to_source(absolute, crop, (1200, 1000)), probe.TARGETS["T1"])
        self.assertEqual(probe.map_bbox_to_source(normalized, crop, (1200, 1000)), probe.TARGETS["T1"])
        self.assertEqual(probe.bbox_kind({"boundingBox": {"absolute": [1, 1, 2, 2]}}), "absolute")
        self.assertEqual(probe.bbox_kind({"boundingBox": {"normalized": [1, 1, 2, 2]}}), "normalized")
        self.assertEqual(probe.bbox_kind({}), "missing")
        self.assertEqual(
            probe.bbox_kind({"boundingBox": {"absolute": [1, 1, 2, 2], "normalized": [9, 9, 8, 8]}}),
            "conflict",
        )


class ScoringTest(unittest.TestCase):
    def layer(self, name, rect):
        return {"name": name, "rect": rect}

    def test_o05_negative_cases_do_not_count_as_full_hit(self):
        t1, t2 = probe.TARGETS["T1"], probe.TARGETS["T2"]
        x1 = probe.INTERFERERS["X1"]
        result = probe.score_layers([
            self.layer("left-fish", t1),
        ], ["T1", "T2"], has_base=True)
        self.assertEqual(result["hits"], ["T1"])
        self.assertEqual(result["missed"], ["T2"])

        wrong = probe.score_layers([self.layer("right-fish", x1)], ["T1"], has_base=True)
        self.assertEqual(wrong["hits"], [])
        self.assertEqual(wrong["wrong"], 1)

        duplicate = probe.score_layers([
            self.layer("left-fish-1", t1), self.layer("left-fish-2", t1),
        ], ["T1"], has_base=True)
        self.assertEqual(duplicate["hits"], ["T1"])
        self.assertEqual(duplicate["duplicates"], 1)

        merged = probe.score_layers([
            {"name": "merged", "rect": (220, 240, 660, 400), "contains": ["T1", "T2"]},
        ], ["T1", "T2"], has_base=True)
        self.assertEqual(merged["hits"], [])
        self.assertEqual(merged["merged"], 1)

        no_base = probe.score_layers([self.layer("left-fish", t1)], ["T1"], has_base=False)
        self.assertEqual(no_base["base_missing"], True)

    def test_o06_local_composite_keeps_outside_pixels_and_removes_source(self):
        crop = probe.crop_rect((200, 220, 440, 420), 1600, 1000)
        original = Image.new("RGBA", (1600, 1000), (20, 30, 50, 255))
        local_base = Image.new("RGBA", probe.crop_size(crop), (20, 30, 50, 255))
        foreground = Image.new("RGBA", probe.crop_size(crop), (0, 0, 0, 0))
        foreground.paste((255, 80, 30, 255), (20, 20, 180, 140))
        composed = probe.compose_local_crop(original, local_base, foreground, crop)
        self.assertEqual(composed.getpixel((0, 0)), original.getpixel((0, 0)))
        self.assertEqual(composed.getpixel((1599, 999)), original.getpixel((1599, 999)))
        self.assertNotEqual(composed.getpixel((220, 240)), original.getpixel((220, 240)))
        # 前景移走后，局部底图不应再包含目标像素。
        self.assertEqual(local_base.getpixel((20, 20)), (20, 30, 50, 255))


class PromptAndBudgetTest(unittest.TestCase):
    def test_o07_prompt_templates_and_length(self):
        a = probe.build_prompt("A")
        b = probe.build_prompt("B")
        c = probe.build_prompt("C")
        d = probe.build_prompt("D")
        e = probe.build_prompt("E")
        self.assertEqual(d, "")
        self.assertIn("12.5%", a)
        self.assertNotIn("鲤鱼", a)
        self.assertEqual(b, probe.build_prompt("B"))
        for name in ("鲤鱼", "K", "仙鹤", "福娃"):
            self.assertIn(name, b)
            self.assertIn(name, c)
        self.assertGreater(len(c), len(b))
        self.assertEqual(e.count("①"), 1)
        self.assertEqual(e.count("②"), 1)
        self.assertEqual(probe.prompt_requests(e), 1)
        self.assertTrue(probe.validate_prompt_length("x" * 2000))
        self.assertFalse(probe.validate_prompt_length("x" * 2001))

    def test_o08_sanitized_summary_has_no_secret_or_raw_content(self):
        raw = {
            "taskId": "secret-task-id",
            "imageUrl": "https://example.test/auth?token=secret",
            "apiKey": "secret-key",
            "text": "JACKPOT",
            "results": [{"url": "https://example.test/x", "text": "16,347,963"}],
        }
        summary = probe.sanitize_summary(raw)
        text = repr(summary)
        for forbidden in ("secret-task-id", "secret-key", "token=secret", "JACKPOT", "16,347,963"):
            self.assertNotIn(forbidden, text)
        self.assertEqual(summary["result_count"], 1)
        self.assertEqual(summary["has_text_without_url"], 0)

    def test_o09_submission_guard_has_zero_network_and_no_retry(self):
        state = {"used": 0, "reserved": 0, "approved": 1, "bound": False, "charged": None}
        decision = probe.submission_guard(state, estimated_cost=1.0)
        self.assertEqual(decision["allow"], False)
        self.assertEqual(decision["network_calls"], 0)
        self.assertEqual(decision["retry"], False)
        state.update({"approved": 2, "charged": 0.5})
        decision = probe.submission_guard(state, estimated_cost=1.0)
        self.assertEqual(decision["allow"], False)
        self.assertEqual(decision["reason"], "charge_unknown")

    def test_o10_cost_tables_and_unknown_charge(self):
        low = probe.estimate_batch(["A", "D"], "cn", "low")
        high = probe.estimate_batch(["A", "D"], "cn", "high")
        self.assertEqual(low, (Decimal("0.62"), "CNY"))
        self.assertEqual(high, (Decimal("2.18"), "CNY"))
        all_low = probe.estimate_batch(["A", "D", "B", "C", "E", "F"], "cn", "low")
        all_high = probe.estimate_batch(["A", "D", "B", "C", "E", "F"], "ai", "high")
        self.assertEqual(all_low, (Decimal("2.77"), "CNY"))
        self.assertEqual(all_high, (Decimal("1.549"), "USD"))
        self.assertIsNone(probe.estimate_batch(["A"], "cn", "unknown"))


class SampleTest(unittest.TestCase):
    def test_sample_geometry_registry(self):
        self.assertEqual(probe.IMAGE_SIZE, (1600, 1000))
        self.assertEqual(probe.REGIONS["R1"], (200, 220, 440, 420))
        self.assertEqual(probe.TARGETS["T5"], (600, 110, 1000, 190))
        self.assertEqual(probe.INTERFERERS["X3"], (600, 30, 1000, 90))


if __name__ == "__main__":
    unittest.main()
