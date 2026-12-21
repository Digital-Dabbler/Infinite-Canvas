# -*- coding: utf-8 -*-
"""识别文字开关与回写的隔离任务链测试：临时副本 + 假网络，不花费用。"""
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
PROBE = ROOT / "tests" / "p5" / "text_task_copy_probe.py"


class TextTaskCopyTest(unittest.TestCase):
    maxDiff = None

    def run_scenario(self, scenario: str):
        self.assertTrue(PROBE.is_file(), "text_task_copy_probe.py missing")
        with tempfile.TemporaryDirectory(prefix="p5-text-copy-") as temp:
            base = Path(temp)
            for name in ("main.py", "psd_layers.py", "psd_writer.py",
                         "runninghub_cost_book.py", "runninghub_pricing.py"):
                shutil.copy2(ROOT / name, base / name)
            shutil.copytree(ROOT / "canvas_agent", base / "canvas_agent",
                            ignore=shutil.ignore_patterns("__pycache__"))
            shutil.copy2(PROBE, base / "text_task_copy_probe.py")
            env = {
                "PATH": os.environ.get("PATH", ""),
                "SYSTEMROOT": os.environ.get("SYSTEMROOT", ""),
                "USERPROFILE": temp, "HOME": temp, "TEMP": temp, "TMP": temp,
                "PYTHONDONTWRITEBYTECODE": "1",
            }
            completed = subprocess.run(
                [sys.executable, "-B", str(base / "text_task_copy_probe.py"), scenario],
                cwd=temp, env=env, capture_output=True, text=True, timeout=120,
                encoding="utf-8", errors="replace",
            )
        self.assertEqual(completed.returncode, 0,
                         f"stdout={completed.stdout[-1200:]}\nstderr={completed.stderr[-2000:]}")
        lines = [l[len("RESULT_JSON:"):] for l in completed.stdout.splitlines() if l.startswith("RESULT_JSON:")]
        self.assertEqual(len(lines), 1, completed.stdout[-1200:])
        return json.loads(lines[0])

    def test_default_off_keeps_request_and_node_unchanged(self):
        result = self.run_scenario("off")
        self.assertEqual(result["submitted_count"], 1)
        self.assertEqual(result["text_recognition_sent"], "false")
        self.assertFalse(result["psd_has_text"])
        self.assertEqual(result["psd_text_entries"], 0)
        self.assertEqual(result["layer_count"], 2)

    def test_enabled_sends_true_and_persists_text(self):
        result = self.run_scenario("on")
        self.assertEqual(result["submitted_count"], 1)
        self.assertEqual(result["text_recognition_sent"], "true")
        self.assertTrue(result["psd_has_text"])
        self.assertEqual(result["psd_text_entries"], 1)
        self.assertEqual(result["psd_first_text"], "JACKPOT")
        self.assertEqual(result["layer_count"], 2)

    def test_enabled_but_no_text_returns_absent_field(self):
        result = self.run_scenario("empty")
        self.assertEqual(result["text_recognition_sent"], "true")
        self.assertFalse(result["psd_has_text"])
        self.assertEqual(result["layer_count"], 2)


if __name__ == "__main__":
    unittest.main()