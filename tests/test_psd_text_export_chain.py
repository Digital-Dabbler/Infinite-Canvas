# -*- coding: utf-8 -*-
"""导出整链隔离测试：临时副本里跑真实 build_canvas_psd_file，确认文字层真的进了 PSD。"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROBE = ROOT / "tests" / "p5" / "export_chain_probe.py"


class ExportChainTest(unittest.TestCase):
    maxDiff = None

    def run_probe(self, mode: str = "mapped") -> dict:
        self.assertTrue(PROBE.is_file(), "export_chain_probe.py 缺失")
        with tempfile.TemporaryDirectory(prefix="p5-export-chain-") as temp:
            base = Path(temp)
            for name in ("main.py", "psd_layers.py", "psd_writer.py",
                         "runninghub_cost_book.py", "runninghub_pricing.py"):
                shutil.copy2(ROOT / name, base / name)
            shutil.copytree(ROOT / "canvas_agent", base / "canvas_agent",
                            ignore=shutil.ignore_patterns("__pycache__"))
            shutil.copytree(ROOT / "tools", base / "tools",
                            ignore=shutil.ignore_patterns("__pycache__"))
            (base / "tests" / "p5").mkdir(parents=True)
            shutil.copy2(PROBE, base / "tests" / "p5" / PROBE.name)
            env = {
                "PATH": os.environ.get("PATH", ""),
                "SYSTEMROOT": os.environ.get("SYSTEMROOT", ""),
                "USERPROFILE": temp, "HOME": temp, "TEMP": temp, "TMP": temp,
                "PYTHONDONTWRITEBYTECODE": "1",
            }
            completed = subprocess.run(
                [sys.executable, "-B", str(base / "tests" / "p5" / PROBE.name), mode],
                cwd=temp, env=env, capture_output=True, text=True, timeout=300,
                encoding="utf-8", errors="replace",
            )
        self.assertEqual(completed.returncode, 0,
                         f"stdout={completed.stdout[-1200:]}\nstderr={completed.stderr[-2000:]}")
        lines = [l[len("RESULT_JSON:"):] for l in completed.stdout.splitlines() if l.startswith("RESULT_JSON:")]
        self.assertEqual(len(lines), 1, completed.stdout[-1200:])
        return json.loads(lines[0])

    def test_exported_psd_contains_hidden_text_layers(self):
        result = self.run_probe()
        # 背景 + 原像素层 + 两行识别文字（15 / 12）
        self.assertEqual(result["layer_count"], 4)
        self.assertEqual(result["ty_sh_layers"], 2)
        self.assertEqual(result["hidden_layers"], 2)
        self.assertEqual(result["canvas"], [600, 400])
        # 导出回报的层数必须与实际写入一致
        self.assertEqual(result["layer_count_reported"], result["layer_count"])
        self.assertEqual(result["text_layers_reported"], 2)
        self.assertEqual(result["text_skipped_reported"], 0)

    def test_export_stays_reasonable_size(self):
        result = self.run_probe()
        # 600×400、四层：合并预览 960KB + 两个全画布层各 960KB + 两个裁剪后的文字层
        # （当前未做 RLE 压缩，这是已知体积缺口的量化基线）
        self.assertLess(result["bytes"], 600 * 400 * 4 * 4)
        self.assertGreater(result["bytes"], 600 * 400 * 4)


    def test_legacy_entry_without_canvas_box_is_reported_skipped(self):
        result = self.run_probe("legacy")
        # 旧结果没有画布坐标：不生成文字层，但必须如实回报被跳过的条数
        self.assertEqual(result["layer_count"], 2)
        self.assertEqual(result["ty_sh_layers"], 0)
        self.assertEqual(result["text_layers_reported"], 0)
        self.assertEqual(result["text_skipped_reported"], 1)


if __name__ == "__main__":
    unittest.main()