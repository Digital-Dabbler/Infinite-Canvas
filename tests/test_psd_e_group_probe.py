# -*- coding: utf-8 -*-
"""E 组双框判分夹具测试：按计划要求覆盖五种情况。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools import psd_e_group_probe as probe  # noqa: E402

SIZE = (1600, 1000)
LEFT = (200, 220, 440, 420)     # 落在 12.5%–27.5% / 22%–42%
RIGHT = (1160, 220, 1400, 420)  # 落在 72.5%–87.5% / 22%–42%
SPAN = (200, 220, 1400, 420)    # 横跨两个框
LABEL = (1160, 40, 1560, 120)   # 右上英文标签


class JudgeTest(unittest.TestCase):
    def test_two_hits_pass(self):
        verdict = probe.judge_regions([{"rect": LEFT}, {"rect": RIGHT}], SIZE)
        self.assertTrue(verdict["pass"])
        self.assertEqual(verdict["per_region"]["left"]["found"], 1)
        self.assertEqual(verdict["per_region"]["right"]["found"], 1)

    def test_missing_right_fails(self):
        verdict = probe.judge_regions([{"rect": LEFT}], SIZE)
        self.assertFalse(verdict["pass"])
        self.assertTrue(verdict["per_region"]["left"]["ok"])
        self.assertFalse(verdict["per_region"]["right"]["ok"])

    def test_duplicate_left_does_not_count_as_right(self):
        # 左侧重复出两层：左命中，右仍未命中，且不能因此判通过
        verdict = probe.judge_regions([{"rect": LEFT}, {"rect": LEFT}], SIZE)
        self.assertFalse(verdict["pass"])
        self.assertEqual(verdict["per_region"]["left"]["found"], 2)
        self.assertEqual(verdict["per_region"]["right"]["found"], 0)

    def test_merged_layer_fails(self):
        verdict = probe.judge_regions(
            [{"rect": SPAN, "contains": ["left", "right"]}], SIZE)
        self.assertFalse(verdict["pass"])
        self.assertTrue(verdict["merged_layers"])

    def test_spanning_layer_is_flagged_not_awarded(self):
        # 一层横跨两框但没标注目标：记跨框歧义，两个框都不算命中
        verdict = probe.judge_regions([{"rect": SPAN}], SIZE)
        self.assertFalse(verdict["pass"])
        self.assertTrue(verdict["spanning_layers"])
        self.assertEqual(verdict["per_region"]["left"]["found"], 0)

    def test_label_caught_fails(self):
        verdict = probe.judge_regions([{"rect": LEFT}, {"rect": LABEL}], SIZE)
        # LABEL 中心落在右框内，且大面积覆盖标签区、没有目标标注 → 夹带
        self.assertFalse(verdict["pass"])
        self.assertTrue(verdict["label_caught_layers"])

    def test_outside_layers_are_kept_but_not_scored(self):
        verdict = probe.judge_regions(
            [{"rect": LEFT}, {"rect": RIGHT}, {"rect": (100, 600, 300, 800)}], SIZE)
        self.assertTrue(verdict["pass"])
        self.assertEqual(verdict["outside_layers_kept"], 1)

    def test_summary_is_human_readable(self):
        verdict = probe.judge_regions([{"rect": LEFT}, {"rect": RIGHT}], SIZE)
        text = probe.summarize(verdict)
        self.assertIn("①", text)
        self.assertIn("②", text)
        self.assertIn("通过", text)


if __name__ == "__main__":
    unittest.main()