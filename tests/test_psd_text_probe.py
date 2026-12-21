# -*- coding: utf-8 -*-
"""P5 第一轮离线文字判定测试：只使用合成内容，不联网、不导入生产服务。"""

from __future__ import annotations

import contextlib
import io
import json
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools import psd_text_probe_offline as probe  # noqa: E402


class ContentJudgmentTest(unittest.TestCase):
    """W03：正文精确、空白差异、大小写、干扰项及混合返回分别记录。"""

    def test_w03_exact_and_surrounding_whitespace_are_distinct(self):
        exact = probe.classify_text("JACKPOT")
        self.assertEqual(exact["category"], "exact")
        self.assertTrue(exact["exact_match"])
        self.assertFalse(exact["distractor_present"])

        padded = probe.classify_text("  JACKPOT\n")
        self.assertEqual(padded["category"], "surrounding_whitespace")
        self.assertFalse(padded["exact_match"])
        self.assertTrue(padded["trim_only_match"])
        self.assertFalse(padded["distractor_present"])

    def test_w03_case_punctuation_and_whitespace_changes_do_not_become_exact(self):
        case = probe.classify_text("jackpot")
        self.assertEqual(case["category"], "case_mismatch")
        self.assertTrue(case["case_mismatch_only"])
        self.assertFalse(case["exact_match"])
        for value in ("JACK POT", "JACKPOT!", "JACKPOTS", "JACKPOT\nSECOND LINE"):
            result = probe.classify_text(value)
            self.assertFalse(result["exact_match"], value)
            self.assertFalse(result["trim_only_match"], value)

    def test_w03_wrong_upper_number_is_distractor_not_title(self):
        wrong = probe.classify_text("16,347,963")
        self.assertEqual(wrong["category"], "distractor")
        self.assertTrue(wrong["distractor_present"])
        self.assertFalse(wrong["exact_match"])
        self.assertFalse(wrong["contains_expected"])

    def test_w03_title_and_distractor_coexist_without_erasing_either_flag(self):
        both = probe.classify_text("JACKPOT 16,347,963")
        self.assertEqual(both["category"], "mixed_text")
        self.assertFalse(both["exact_match"])
        self.assertTrue(both["contains_expected"])
        self.assertTrue(both["distractor_present"])
        self.assertTrue(both["both_present"])

        summary = probe.score_text_items([
            {"text": "JACKPOT", "url": "/assets/a.png"},
            {"text": "16,347,963"},
        ])
        self.assertTrue(summary["exact_match"])
        self.assertTrue(summary["distractor_present"])
        self.assertEqual(summary["exact_count"], 1)
        self.assertEqual(summary["distractor_only_count"], 1)
        self.assertEqual(summary["verdict"], "exact_with_distractor")

    def test_w03_classifier_does_not_mutate_or_return_raw_text(self):
        source = {"text": "JACKPOT", "url": "/private/address.png"}
        before = json.dumps(source, ensure_ascii=False)
        result = probe.judge_text_observation([{"text": source["text"], "box": [300, 55, 500, 95], "space": "output_pixels"}])
        self.assertEqual(json.dumps(source, ensure_ascii=False), before)
        self.assertNotIn("JACKPOT", json.dumps(result, ensure_ascii=False))
        self.assertNotIn("/private/address.png", json.dumps(result, ensure_ascii=False))


class PositionJudgmentTest(unittest.TestCase):
    """W04/W05：单位、比例、边界与失败反例。"""

    def test_w04_fixed_800x500_boxes_map_to_original_t5_and_x3(self):
        target = probe.map_box_output_pixels_to_source([300, 55, 500, 95], (800, 500), probe.SOURCE_SIZE)
        distractor = probe.map_box_output_pixels_to_source([300, 15, 500, 45], (800, 500), probe.SOURCE_SIZE)
        for got, expected in zip(target, probe.T5):
            self.assertLessEqual(abs(got - expected), 1)
        for got, expected in zip(distractor, probe.X3):
            self.assertLessEqual(abs(got - expected), 1)
        self.assertEqual(target, (600.0, 110.0, 1000.0, 190.0))
        self.assertEqual(distractor, (600.0, 30.0, 1000.0, 90.0))
        mapped = probe.map_text_box([300, 55, 500, 95], output_size=(800, 500), source_size=probe.SOURCE_SIZE, space="output_pixels")
        self.assertEqual(mapped["status"], "ok")
        self.assertEqual(mapped["center"], (800.0, 150.0))
        # 已经换算到原图的框不可再乘一次倍率。
        self.assertEqual(probe.map_box_output_pixels_to_source(probe.T5, probe.SOURCE_SIZE, probe.SOURCE_SIZE), (600.0, 110.0, 1000.0, 190.0))

    def test_w05_text_right_position_wrong_does_not_pass(self):
        for box in ([300, 15, 500, 45], [20, 20, 120, 70]):
            result = probe.judge_text_observation([
                {"text": "JACKPOT", "box": box, "space": "output_pixels", "kind": "text"},
            ])
            self.assertTrue(result["content"]["exact_match"])
            self.assertFalse(result["targeted_extraction_pass"])
            self.assertIn(result["position"]["status"], {"inside_distractor", "outside_target"})

    def test_w05_position_right_text_wrong_does_not_pass(self):
        cases = [
            ("NOT THE TITLE", "no_title_candidate"),
            ("jackpot", "inside_target"),
            ("  JACKPOT ", "inside_target"),
        ]
        for text, expected_position in cases:
            result = probe.judge_text_observation([
                {"text": text, "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text"},
            ])
            self.assertFalse(result["targeted_extraction_pass"], text)
            self.assertEqual(result["position"]["status"], expected_position, text)

    def test_w05_cross_zone_and_distractor_overlap_fail_even_with_exact_text(self):
        for box in ([300, 15, 500, 80], [300, 40, 500, 100]):
            result = probe.judge_text_observation([
                {"text": "JACKPOT", "box": box, "space": "output_pixels", "kind": "text"},
            ])
            self.assertFalse(result["targeted_extraction_pass"], box)
            self.assertEqual(result["position"]["status"], "cross_zone", box)
        distractor_only = probe.judge_text_observation([
            {"text": "16,347,963", "box": [300, 15, 500, 45], "space": "output_pixels", "kind": "text"},
        ])
        self.assertFalse(distractor_only["targeted_extraction_pass"])
        self.assertEqual(distractor_only["position"]["status"], "no_title_candidate")

    def test_w05_missing_unit_element_box_and_bad_time_for_position_all_block(self):
        base = {"text": "JACKPOT", "box": [300, 55, 500, 95]}
        missing = probe.judge_text_observation([{**base, "kind": "text"}])
        self.assertEqual(missing["position"]["status"], "space_unknown")
        unsupported = probe.judge_text_observation([{**base, "space": "object_local", "kind": "text"}])
        self.assertEqual(unsupported["position"]["status"], "unsupported_space")
        element = probe.judge_text_observation([{**base, "space": "output_pixels", "kind": "element"}])
        self.assertEqual(element["position"]["status"], "element_box_only")
        missing_box = probe.judge_text_observation([{"text": "JACKPOT", "space": "output_pixels", "kind": "text"}])
        self.assertEqual(missing_box["position"]["status"], "missing_box")
        for result in (missing, unsupported, element, missing_box):
            self.assertFalse(result["targeted_extraction_pass"])

    def test_w05_exact_title_inside_target_passes_only_without_distractor_or_conflict(self):
        good = probe.judge_text_observation([
            {"text": "JACKPOT", "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text"},
        ])
        self.assertTrue(good["targeted_extraction_pass"])
        self.assertEqual(good["position"]["status"], "inside_target")
        self.assertEqual(good["content"]["verdict"], "exact")

        with_distractor = probe.judge_text_observation([
            {"text": "JACKPOT", "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text"},
            {"text": "16,347,963", "box": [300, 15, 500, 45], "space": "output_pixels", "kind": "text"},
        ])
        self.assertFalse(with_distractor["targeted_extraction_pass"])
        self.assertTrue(with_distractor["content"]["distractor_present"])

        ambiguous = probe.judge_text_observation([
            {"text": "JACKPOT", "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text"},
            {"text": "JACKPOT", "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text"},
        ])
        self.assertFalse(ambiguous["targeted_extraction_pass"])
        self.assertEqual(ambiguous["position"]["status"], "multiple_candidates")


class StructureAndPrivacyTest(unittest.TestCase):
    """W06–W08：结构可见性、未返回与空列表区别、脱敏及零网络。"""

    def test_w06_top_level_nested_mixed_and_no_url_text_counts(self):
        top = probe.summarize_result_structure({
            "results": [
                {"text": "JACKPOT", "url": "/assets/a.png"},
                {"text": "16,347,963"},
            ],
        })
        self.assertEqual(top["container_state"], "seen_text_present")
        self.assertEqual(top["containers"][0]["path"], "results")
        self.assertEqual(top["entries_with_nonempty_text"], 2)
        self.assertEqual(top["entries_with_nonempty_text_without_url"], 1)
        self.assertEqual(top["entries_with_text_and_url"], 1)

        nested = probe.summarize_result_structure({"data": {"results": [{"text": "JACKPOT"}]}})
        self.assertEqual(nested["containers"][0]["path"], "data.results")
        self.assertEqual(nested["entries_with_nonempty_text_without_url"], 1)
        other = probe.summarize_result_structure({"result": {"layers": [{"text": "JACKPOT", "url": "/assets/a.png"}]}})
        self.assertEqual(other["containers"][0]["path"], "result.layers")
        root_list = probe.summarize_result_structure([{"text": "JACKPOT"}])
        self.assertEqual(root_list["containers"][0]["path"], "$")
        self.assertEqual(root_list["container_state"], "seen_text_present")

    def test_w06_missing_container_empty_list_empty_text_and_description_only_are_distinct(self):
        absent = probe.summarize_result_structure({})
        empty = probe.summarize_result_structure({"results": []})
        no_field = probe.summarize_result_structure({"results": [{"description": "descriptive prose only"}]})
        blank = probe.summarize_result_structure({"results": [{"text": "   "}]})
        nontext = probe.summarize_result_structure({"results": [{"text": {"nested": "not a string"}}]})
        self.assertEqual(absent["container_state"], "not_seen")
        self.assertEqual(empty["container_state"], "empty")
        self.assertEqual(no_field["container_state"], "seen_no_text_field")
        self.assertEqual(no_field["entries_only_description"], 1)
        self.assertEqual(blank["container_state"], "seen_text_empty")
        self.assertEqual(blank["entries_with_text_field"], 1)
        self.assertEqual(blank["entries_with_nonempty_text"], 0)
        self.assertEqual(nontext["container_state"], "seen_text_nonstring")
        self.assertTrue(probe.summarize_result_structure({"results": [{"text": "这是合成正文"}]})["entries_with_nonempty_text"])

    def test_w07_sensitive_values_keys_urls_and_exceptions_never_echo(self):
        marker = "SYNTHETIC_MARKER_9f3c"
        raw = {
            "results": [
                {"text": marker + "_TEXT", "url": "/assets/" + marker + "_URL.png", marker + "_KEY": marker},
                {"description": marker + "_DESC", "font": marker + "_FONT"},
            ],
            "outer_" + marker: marker,
        }
        summary = probe.summarize_result_structure(raw)
        dumped = json.dumps(summary, ensure_ascii=False)
        self.assertNotIn(marker, dumped)
        self.assertNotIn("/assets/", dumped)
        self.assertNotIn("text", [key for key in summary if key.startswith("outer")])
        self.assertGreaterEqual(summary["other_fields_ignored"], 1)

        evaluated = probe.judge_text_observation([
            {"text": marker + " JACKPOT", "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text"},
        ])
        self.assertNotIn(marker, json.dumps(evaluated, ensure_ascii=False))
        exception = ValueError("Bearer " + marker + " https://example.invalid/?token=" + marker)
        safe = probe.safe_error_summary(exception)
        self.assertEqual(safe["error_type"], "ValueError")
        self.assertNotIn(marker, json.dumps(safe, ensure_ascii=False))
        self.assertNotIn("example.invalid", json.dumps(safe, ensure_ascii=False))

    def test_w07_cli_outputs_are_sanitized_for_structure_and_evaluation(self):
        marker = "CLI_SYNTHETIC_MARKER_7e2d"
        raw = {"results": [{"text": marker, "url": "/assets/" + marker + ".png", marker + "_key": marker}]}
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            raw_path, report_path = base / "raw.json", base / "report.json"
            raw_path.write_text(json.dumps(raw), encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = probe.main(["structure", "--input", str(raw_path), "--output", str(report_path)])
            self.assertEqual(code, 0)
            self.assertNotIn(marker, out.getvalue() + err.getvalue())
            self.assertNotIn(marker, report_path.read_text(encoding="utf-8"))
            self.assertEqual(json.loads(report_path.read_text(encoding="utf-8"))["container_state"], "seen_text_present")

            eval_in = base / "observation.json"
            eval_in.write_text(json.dumps({"observations": [
                {"text": "JACKPOT", "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text", "note": marker},
            ]}), encoding="utf-8")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = probe.main(["evaluate", "--input", str(eval_in)])
            self.assertEqual(code, 0)
            self.assertNotIn(marker, out.getvalue())
            self.assertTrue(json.loads(out.getvalue())["targeted_extraction_pass"])

    def test_w08_network_is_disabled_and_reverse_check_blocks_attempt(self):
        with mock.patch("socket.socket", side_effect=AssertionError("NETWORK_GUARD")):
            with self.assertRaisesRegex(AssertionError, "NETWORK_GUARD"):
                socket.socket()  # 反向验证拦截确实生效。
            report = probe.judge_text_observation([
                {"text": "JACKPOT", "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text"},
            ])
            self.assertTrue(report["targeted_extraction_pass"])
            summary = probe.summarize_result_structure({"results": [{"text": "JACKPOT"}]})
            self.assertEqual(summary["container_state"], "seen_text_present")

    def test_w08_cli_reads_only_fixture_and_writes_only_requested_output(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            fixture = base / "fixture.json"
            output = base / "result.json"
            fixture.write_text(json.dumps({"observations": [{"text": "JACKPOT", "box": [300, 55, 500, 95], "space": "output_pixels", "kind": "text"}]}), encoding="utf-8")
            seen_reads, seen_writes = [], []
            real_read, real_write = Path.read_text, Path.write_text

            def guarded_read(self, *args, **kwargs):
                seen_reads.append(self.resolve())
                return real_read(self, *args, **kwargs)

            def guarded_write(self, *args, **kwargs):
                seen_writes.append(self.resolve())
                return real_write(self, *args, **kwargs)

            with mock.patch.object(Path, "read_text", guarded_read), mock.patch.object(Path, "write_text", guarded_write), contextlib.redirect_stdout(io.StringIO()):
                code = probe.main(["evaluate", "--input", str(fixture), "--output", str(output)])
            self.assertEqual(code, 0)
            self.assertEqual(seen_reads, [fixture.resolve()])
            self.assertEqual(seen_writes, [output.resolve()])
            self.assertEqual(json.loads(real_read(output, encoding="utf-8"))["targeted_extraction_pass"], True)
        source = (ROOT / "tools" / "psd_text_probe_offline.py").read_text(encoding="utf-8")
        for forbidden in ("import requests", "import httpx", "import socket", "from socket", "urllib.request", "main.py", "psd_layers"):
            self.assertNotIn(forbidden, source, forbidden)


class RealShapeTest(unittest.TestCase):
    """按 F2 真实回包结构（已脱敏）验证摘要器能看见嵌套识别文本。"""

    def _payload(self, text="JACKPOT"):
        return {
            "results": [
                {"url": "/assets/base.png", "outputType": "png", "text": None, "size": "1295x810", "background": "opaque", "zindex": 0},
                {"url": "/assets/layer.png", "outputType": "png", "text": None, "size": "1084x967",
                 "boundingBox": {"absolute": [530, 18, 762, 225], "normalized": [409, 22, 588, 278]},
                 "textRecognition": {"text": text, "lines": [{"runs": [{"text": text, "style": {"font_size": 39.9}}],
                                                              "bounding_box": {"absolute": ["566", "100", "730", "148"]}}]},
                 "zindex": 1},
            ]
        }

    def test_nested_text_recognition_counts_as_text(self):
        summary = probe.summarize_result_structure(self._payload())
        self.assertEqual(summary["container_state"], "seen_text_present")
        self.assertEqual(summary["entries_with_nonempty_text"], 1)
        self.assertEqual(summary["entries_with_text_and_url"], 1)

    def test_top_level_null_text_alone_is_still_empty(self):
        payload = self._payload()
        del payload["results"][1]["textRecognition"]
        summary = probe.summarize_result_structure(payload)
        self.assertEqual(summary["container_state"], "seen_text_empty")
        self.assertEqual(summary["entries_with_nonempty_text"], 0)

    def test_string_coordinates_are_accepted_by_judge(self):
        payload = self._payload()
        line = payload["results"][1]["textRecognition"]["lines"][0]
        result = probe.judge_text_observation(
            [{"text": line["runs"][0]["text"], "box": [float(v) for v in line["bounding_box"]["absolute"]],
              "space": "output_pixels", "kind": "text"}],
            output_size=(1295, 810),
        )
        self.assertTrue(result["targeted_extraction_pass"])


if __name__ == "__main__":
    unittest.main()
