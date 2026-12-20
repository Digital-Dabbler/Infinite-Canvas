# -*- coding: utf-8 -*-
"""F1 实际 PSD 任务函数隔离副本验收：只在临时目录导入 main，全程假网络。"""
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
PROBE = ROOT / "tests" / "p5" / "f1_task_copy_probe.py"
MARKER = "SYNTHETIC_F1_COPY_MARKER_91b7"


class F1TaskCopyIsolationTest(unittest.TestCase):
    maxDiff = None

    def run_copy(self, scenario):
        self.assertTrue(PROBE.is_file(), "f1_task_copy_probe.py missing")
        with tempfile.TemporaryDirectory(prefix="p5-f1-copy-") as temp:
            base = Path(temp)
            for name in ("main.py", "psd_layers.py", "psd_writer.py", "runninghub_cost_book.py", "runninghub_pricing.py"):
                shutil.copy2(ROOT / name, base / name)
            shutil.copytree(ROOT / "canvas_agent", base / "canvas_agent", ignore=shutil.ignore_patterns("__pycache__"))
            (base / "tools").mkdir()
            shutil.copy2(ROOT / "tools" / "psd_text_probe_offline.py", base / "tools" / "psd_text_probe_offline.py")
            shutil.copy2(ROOT / "tests" / "p5" / "f1_observation_isolated.py", base / "f1_observation_isolated.py")
            shutil.copy2(PROBE, base / "f1_task_copy_probe.py")
            env = {
                "PATH": os.environ.get("PATH", ""),
                "SYSTEMROOT": os.environ.get("SYSTEMROOT", ""),
                "USERPROFILE": temp, "HOME": temp, "TEMP": temp, "TMP": temp,
                "PYTHONDONTWRITEBYTECODE": "1",
            }
            completed = subprocess.run(
                [sys.executable, "-B", str(base / "f1_task_copy_probe.py"), scenario],
                cwd=temp, env=env, capture_output=True, text=True, timeout=60, encoding="utf-8", errors="replace",
            )
        self.assertEqual(completed.returncode, 0, f"stdout={completed.stdout[-1200:]}\nstderr={completed.stderr[-3000:]}")
        self.assertNotIn(MARKER, completed.stdout)
        self.assertNotIn(MARKER, completed.stderr)
        lines = [line[len("RESULT_JSON:"):] for line in completed.stdout.splitlines() if line.startswith("RESULT_JSON:")]
        self.assertEqual(len(lines), 1, completed.stdout[-1200:])
        return json.loads(lines[0])

    def test_task_copy_approved_task_switches_and_observes_before_parser(self):
        result = self.run_copy("approved")
        self.assertTrue(result["main_module_isolated"])
        self.assertEqual(result["submitted_count"], 1)
        self.assertEqual(result["submitted"][0]["textRecognition"], "true")
        self.assertEqual(result["baseline_same_except_switch"], True)
        self.assertEqual(len(result["observed_success"]), 1)
        self.assertEqual(result["observed_success"][0]["observed"], True)
        self.assertEqual(result["observed_success"][0]["structure"]["entries_with_nonempty_text_without_url"], 1)
        self.assertEqual(result["stored_layers"], ["/mock/stored-layer-0.png"])
        self.assertEqual(result["finalized_layer_count"], 1)
        self.assertEqual(result["task_statuses"][-1], "succeeded")
        self.assertEqual(result["observer"], {"enabled": True, "request_claimed": True, "observed": True, "error_observed": False})
        self.assertFalse(result["fake_network_called"])
        self.assertNotIn(MARKER, json.dumps(result, ensure_ascii=False))
        self.assertNotIn("JACKPOT", json.dumps(result, ensure_ascii=False))

    def test_task_copy_ordinary_task_remains_closed_without_observing(self):
        result = self.run_copy("ordinary")
        self.assertEqual(result["submitted_count"], 1)
        self.assertEqual(result["submitted"][0]["textRecognition"], "false")
        self.assertEqual(result["observed_success"], [])
        self.assertEqual(result["finalized_layer_count"], 1)
        self.assertEqual(result["observer"]["request_claimed"], False)
        self.assertFalse(result["fake_network_called"])

    def test_task_copy_deactivated_observer_returns_closed_request(self):
        result = self.run_copy("deactivated")
        self.assertEqual(result["submitted_count"], 1)
        self.assertEqual(result["submitted"][0]["textRecognition"], "false")
        self.assertEqual(result["observed_success"], [])
        self.assertEqual(result["observer"]["enabled"], False)
        self.assertFalse(result["observer"]["request_claimed"])

    def test_task_copy_error_is_redacted_and_observer_terminal(self):
        result = self.run_copy("error")
        self.assertEqual(result["submitted_count"], 1)
        self.assertEqual(result["submitted"][0]["textRecognition"], "true")
        self.assertEqual(len(result["observed_errors"]), 1)
        self.assertEqual(result["observed_errors"][0], {"observed": True, "error_type": "RuntimeError", "message": "<redacted>"})
        self.assertEqual(result["task_statuses"][-1], "failed")
        self.assertEqual(result["failed_error"], "upstream_failed")
        self.assertEqual(result["finalized_error"], "upstream_failed")
        self.assertEqual(result["stored_layers"], [])
        self.assertEqual(result["observer"]["error_observed"], True)
        self.assertFalse(result["fake_network_called"])
        self.assertNotIn(MARKER, json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
