# -*- coding: utf-8 -*-
"""P5 F1 隔离观察验收（W09）：只做本地模拟，不联网、不调用生产任务入口。"""

from __future__ import annotations

import copy
import json
import socket
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests" / "p5"))

import psd_layers  # noqa: E402
from f1_observation_isolated import F1Observer, ObservationRefused  # noqa: E402


APPROVED_TASK = "mock-f1-approved-task"
PROMPT = "仅提取顶部绿色横幅中央的白色英文标题，保留原位，不提取上方数字。"


def base_builder(*args, **kwargs):
    return psd_layers.build_layer_body(*args, **kwargs)


class F1IsolationTest(unittest.TestCase):
    def test_w09_default_request_remains_closed_and_only_target_switches(self):
        baseline = psd_layers.build_layer_body(
            "/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        )
        self.assertEqual(baseline["textRecognition"], "false")
        observer = F1Observer(approved_task_id=APPROVED_TASK)
        ordinary = observer.build_body(
            base_builder, task_id="mock-ordinary-task",
            image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        )
        self.assertEqual(ordinary, baseline)
        self.assertFalse(observer.snapshot()["request_claimed"])

        experimental = observer.build_body(
            base_builder, task_id=APPROVED_TASK,
            image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        )
        self.assertEqual(experimental["textRecognition"], "true")
        self.assertEqual(set(experimental), set(baseline))
        self.assertEqual(
            {key: value for key, value in experimental.items() if key != "textRecognition"},
            {key: value for key, value in baseline.items() if key != "textRecognition"},
        )
        self.assertTrue(observer.snapshot()["request_claimed"])

    def test_w09_duplicate_trigger_is_refused_before_a_second_transport(self):
        observer = F1Observer(approved_task_id=APPROVED_TASK)
        transport = []
        transport.append(observer.build_body(
            base_builder, task_id=APPROVED_TASK,
            image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        ))
        with self.assertRaisesRegex(ObservationRefused, "duplicate_request"):
            observer.build_body(
                base_builder, task_id=APPROVED_TASK,
                image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
            )
        self.assertEqual(len(transport), 1)
        self.assertEqual(transport[0]["textRecognition"], "true")

        raw = {"results": [{"text": "JACKPOT"}]}
        summary = observer.observe_success(APPROVED_TASK, raw)
        self.assertTrue(summary["observed"])
        with self.assertRaisesRegex(ObservationRefused, "already_observed"):
            observer.observe_success(APPROVED_TASK, raw)
        self.assertFalse(observer.snapshot()["error_observed"])

    def test_w09_unapproved_task_cannot_claim_or_observe(self):
        observer = F1Observer(approved_task_id=APPROVED_TASK)
        with self.assertRaisesRegex(ObservationRefused, "request_not_claimed"):
            observer.observe_success(APPROVED_TASK, {"results": [{"text": "JACKPOT"}]})
        with self.assertRaisesRegex(ObservationRefused, "task_not_approved"):
            observer.observe_success("mock-ordinary-task", {"results": [{"text": "JACKPOT"}]})
        with self.assertRaisesRegex(ObservationRefused, "task_not_approved"):
            observer.observe_error("mock-ordinary-task", RuntimeError("secret"))
        self.assertFalse(observer.snapshot()["observed"])

    def test_w09_text_without_url_is_seen_before_parser_and_never_echoed(self):
        marker = "F1_SYNTHETIC_MARKER_2b7e"
        raw = {
            "results": [
                {"url": "/mock/layer.png", "text": "JACKPOT", "size": "1600x1000", "background": "opaque"},
                {"text": "16,347,963"},
                {"description": marker + "_DESC", marker + "_KEY": marker},
            ],
        }
        before = copy.deepcopy(raw)
        observer = F1Observer(approved_task_id=APPROVED_TASK)
        observer.build_body(
            base_builder, task_id=APPROVED_TASK,
            image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        )
        summary = observer.observe_success(APPROVED_TASK, raw)
        dumped = json.dumps(summary, ensure_ascii=False)
        for secret in (marker, "JACKPOT", "16,347,963", "/mock/layer.png", APPROVED_TASK):
            self.assertNotIn(secret, dumped)
        structure = summary["structure"]
        self.assertEqual(structure["container_state"], "seen_text_present")
        self.assertEqual(structure["entries_with_nonempty_text"], 2)
        self.assertEqual(structure["entries_with_nonempty_text_without_url"], 1)
        self.assertEqual(structure["entries_with_text_and_url"], 1)
        self.assertEqual(structure["entries_only_description"], 1)
        self.assertGreaterEqual(structure["other_fields_ignored"], 1)

        # 普通解析发生在观察之后，只得到有 URL 的图片层；这证明需要 F1 的独立观察点。
        parsed = psd_layers.parse_layer_decomposition_results(raw, 1600, 1000, id_seed="f1")
        self.assertEqual(len(parsed["layers"]), 1)
        self.assertEqual(parsed["layers"][0]["url"], "/mock/layer.png")
        self.assertNotIn("text", parsed["layers"][0])
        self.assertEqual(raw, before)
        self.assertTrue(observer.snapshot()["observed"])

    def test_w09_error_messages_and_builder_failures_are_redacted(self):
        marker = "F1_SECRET_TOKEN_5d1a"
        observer = F1Observer(approved_task_id=APPROVED_TASK)
        observer.build_body(
            base_builder, task_id=APPROVED_TASK,
            image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        )
        error = RuntimeError("Bearer " + marker + " https://example.invalid/?token=" + marker)
        summary = observer.observe_error(APPROVED_TASK, error)
        self.assertEqual(summary, {"observed": True, "error_type": "RuntimeError", "message": "<redacted>"})
        self.assertNotIn(marker, json.dumps(summary, ensure_ascii=False))
        with self.assertRaisesRegex(ObservationRefused, "already_observed"):
            observer.observe_success(APPROVED_TASK, {"results": [{"text": "JACKPOT"}]})

        def failing_builder(*args, **kwargs):
            raise RuntimeError("Bearer " + marker + " https://example.invalid")

        second = F1Observer(approved_task_id=APPROVED_TASK)
        with self.assertRaises(ObservationRefused) as captured:
            second.build_body(
                failing_builder, task_id=APPROVED_TASK,
                image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
            )
        self.assertEqual(str(captured.exception), "base_builder_failed")
        self.assertNotIn(marker, str(captured.exception))
        self.assertFalse(second.snapshot()["request_claimed"])

    def test_w09_deactivate_restores_closed_request_and_refuses_observation(self):
        observer = F1Observer(approved_task_id=APPROVED_TASK)
        observer.deactivate()
        self.assertFalse(observer.snapshot()["enabled"])
        baseline = psd_layers.build_layer_body(
            "/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        )
        after = observer.build_body(
            base_builder, task_id=APPROVED_TASK,
            image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        )
        self.assertEqual(after, baseline)
        self.assertFalse(observer.snapshot()["request_claimed"])
        with self.assertRaisesRegex(ObservationRefused, "observer_disabled"):
            observer.observe_success(APPROVED_TASK, {"results": [{"text": "JACKPOT"}]})

        second = F1Observer(approved_task_id=APPROVED_TASK)
        second.build_body(
            base_builder, task_id=APPROVED_TASK,
            image_url="/mock/source.png", prompt=PROMPT, resolution="1k", max_images=2,
        )
        second.deactivate()
        second.deactivate()  # 幂等；停用后不能再次观察。
        with self.assertRaisesRegex(ObservationRefused, "observer_disabled"):
            second.observe_success(APPROVED_TASK, {"results": [{"text": "JACKPOT"}]})

    def test_w09_mismatched_target_is_rejected(self):
        with self.assertRaisesRegex(ObservationRefused, "target_mismatch"):
            F1Observer(approved_task_id=APPROVED_TASK, target_task_id="another-task")
        with self.assertRaises(ValueError):
            F1Observer(approved_task_id="")

    def test_w09_simulated_flow_with_network_guard_observes_before_parse(self):
        calls = []
        submitted, completed = [], []

        def fake_upload(source_url):
            calls.append("upload")
            return "mock-uploaded-source"

        def fake_submit(body):
            calls.append("submit")
            submitted.append(body)
            return "mock-upstream-task"

        def fake_wait(upstream_id):
            calls.append("wait")
            return {
                "results": [
                    {"url": "/mock/layer.png", "text": "JACKPOT", "size": "1600x1000", "background": "opaque"},
                    {"text": "16,347,963"},
                ],
            }

        observer = F1Observer(approved_task_id=APPROVED_TASK)
        with mock.patch("socket.socket", side_effect=AssertionError("NETWORK_GUARD")):
            with self.assertRaisesRegex(AssertionError, "NETWORK_GUARD"):
                socket.socket()  # 反向验证隔离测试期间外联会被拦截。
            uploaded = fake_upload("/mock/source.png")
            body = observer.build_body(
                base_builder, task_id=APPROVED_TASK,
                image_url=uploaded, prompt=PROMPT, resolution="1k", max_images=2,
            )
            upstream = fake_submit(body)
            raw = fake_wait(upstream)
            observed = observer.observe_success(APPROVED_TASK, raw)
            parsed = psd_layers.parse_layer_decomposition_results(raw, 1600, 1000, id_seed="flow")
            completed.append(len(parsed.get("layers") or []))
        self.assertEqual(calls, ["upload", "submit", "wait"])
        self.assertEqual(len(submitted), 1)
        self.assertTrue(submitted[0]["textRecognition"] == "true")
        self.assertTrue(observed["observed"])
        self.assertEqual(observed["structure"]["entries_with_nonempty_text_without_url"], 1)
        self.assertEqual(completed, [1])
        with self.assertRaisesRegex(ObservationRefused, "already_observed"):
            observer.observe_success(APPROVED_TASK, raw)

    def test_w09_module_is_isolated_and_not_wired_into_production(self):
        source = (ROOT / "tests" / "p5" / "f1_observation_isolated.py").read_text(encoding="utf-8")
        for forbidden in ("import socket", "from socket", "import requests", "import httpx", "urllib", "import main", "from main", "psd_layers", "psd_writer", "aiohttp"):
            self.assertNotIn(forbidden, source, forbidden)
        for name in ("main.py", "psd_layers.py", "psd_writer.py", "static/js/smart-canvas.js", "static/smart-canvas.html"):
            production = (ROOT / name).read_text(encoding="utf-8")
            self.assertNotIn("f1_observation_isolated", production, name)
            self.assertNotIn("F1Observer", production, name)


if __name__ == "__main__":
    unittest.main()
