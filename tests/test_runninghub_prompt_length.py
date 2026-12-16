import asyncio
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main


class RunningHubPromptLengthTests(unittest.TestCase):
    def _params(self, **extra):
        field = {"fieldKey": "prompt", "type": "STRING", "required": True}
        field.update(extra)
        return [field, {"fieldKey": "aspectRatio", "type": "LIST", "options": [{"value": "1:1"}]}]

    def _field(self, **extra):
        return main.runninghub_prompt_field(self._params(**extra))

    def test_prompt_field_is_resolved_from_schema(self):
        field = self._field(maxLength=2000)

        self.assertIsNotNone(field)
        self.assertEqual(main.runninghub_field_max_length(field), 2000)

    def test_prompt_field_accepts_common_aliases(self):
        for key in ("text", "positive", "promptText"):
            with self.subTest(key=key):
                params = [{"fieldKey": key, "type": "TEXT", "maxLength": 512}]
                field = main.runninghub_prompt_field(params)

                self.assertEqual(main.runninghub_field_max_length(field), 512)

    def test_missing_or_invalid_max_length_is_treated_as_unlimited(self):
        self.assertEqual(main.runninghub_field_max_length(None), 0)
        self.assertEqual(main.runninghub_field_max_length({"maxLength": "abc"}), 0)
        self.assertEqual(main.runninghub_field_max_length({"maxLength": -5}), 0)
        self.assertEqual(main.runninghub_field_max_length({"maxLength": 0}), 0)

    def test_prompt_at_limit_passes(self):
        detail = main.runninghub_ensure_prompt_length(self._field(maxLength=2000), "a" * 2000, "seedream-v5-pro/text-to-image")

        self.assertEqual(detail, 2000)

    def test_prompt_over_limit_raises_actionable_400(self):
        with self.assertRaises(main.HTTPException) as ctx:
            main.runninghub_ensure_prompt_length(self._field(maxLength=2000), "a" * 6073, "seedream-v5-pro/text-to-image")

        detail = str(ctx.exception.detail)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("提示词上限是 2000 字", detail)
        self.assertIn("6073", detail)
        self.assertIn("超出 4073 字", detail)
        self.assertIn("拆成多个提示词节点", detail)

    def test_field_without_declared_limit_never_blocks(self):
        self.assertEqual(main.runninghub_ensure_prompt_length({"fieldKey": "prompt"}, "a" * 9000), 0)

    def test_upstream_1007_is_translated_for_prompt_field(self):
        raw = {
            "taskId": "",
            "status": "",
            "errorCode": "1007",
            "errorMessage": "field 'prompt' length 6073 is greater than the maximum length 2000",
            "results": None,
        }

        detail = main.runninghub_prompt_payload_error(raw)

        self.assertIn("提示词上限是 2000 字", detail)
        self.assertIn("6073", detail)
        self.assertNotIn("errorCode", detail)

    def test_upstream_1007_is_translated_for_other_fields(self):
        raw = {"code": 1007, "msg": "field 'aspectRatio' length 4 is greater than the maximum length 3"}

        detail = main.runninghub_prompt_payload_error(raw)

        self.assertIn("aspectRatio", detail)
        self.assertIn("上限 3", detail)

    def test_unrelated_payload_errors_are_left_alone(self):
        self.assertEqual(main.runninghub_prompt_payload_error({"errorMessage": "insufficient balance"}), "")
        self.assertEqual(main.runninghub_prompt_payload_error({"errorMessage": "field 'prompt' is required"}), "")
        self.assertEqual(main.runninghub_prompt_payload_error("not a dict"), "")

    def test_friendly_detail_replaces_raw_1007_json(self):
        raw = ("{'taskId': '', 'status': '', 'errorCode': '1007', "
               "\"errorMessage\": \"field 'prompt' length 6073 is greater than the maximum length 2000\"}")

        detail = main.friendly_image_error_detail(raw, model="seedream-v5-pro/text-to-image")

        self.assertIn("提示词上限是 2000 字", detail)
        self.assertIn("6073", detail)
        self.assertNotIn("errorCode", detail)

    def test_non_runninghub_provider_skips_capability_lookup(self):
        result = asyncio.run(
            main.ensure_runninghub_prompt_capability(
                {"id": "openai", "name": "OpenAI", "protocol": "openai"},
                "gpt-image-2",
                "a" * 6000,
            )
        )

        self.assertEqual(result, 0)


class RunningHubPromptLimitSourcesTests(unittest.TestCase):
    """提示词上限只来自两处：快照声明和管理员显式钉死；上游报错不再被学习。"""

    MODEL = "seedream-v5-pro/text-to-image"

    def _provider(self, overrides=None, profile_id="legacy-shared"):
        provider = {"id": "runninghub", "_api_profile_id": profile_id}
        if overrides is not None:
            provider["model_overrides"] = overrides
        return provider

    def _params(self, max_length=5000):
        return [
            {"fieldKey": "prompt", "type": "STRING", "required": True, "maxLength": max_length},
            {"fieldKey": "aspectRatio", "type": "LIST", "options": [{"value": "1:1"}]},
        ]

    def test_prompt_field_prefers_prompt_over_other_long_text_fields(self):
        params = [
            {"fieldKey": "positivePrompt", "type": "STRING", "maxLength": 5000},
            {"fieldKey": "prompt", "type": "STRING", "maxLength": 2000},
            {"fieldKey": "text", "type": "STRING", "maxLength": 9000},
        ]

        field = main.runninghub_prompt_field(params)

        self.assertEqual(main.runninghub_field_max_length(field), 2000)

    def test_upstream_rejection_is_translated_but_not_learned(self):
        provider = self._provider()
        raw = {"errorMessage": "field 'prompt' length 3085 is greater than the maximum length 2000"}
        field = main.runninghub_prompt_field(self._params(5000))

        detail = main.runninghub_prompt_payload_error(raw, provider, self.MODEL)

        self.assertIn("提示词上限是 2000 字", detail)
        self.assertIn(self.MODEL, detail)
        # 拦截线不因一次报错漂移：仍然只按快照声明的 5000 预检。
        self.assertEqual(main.runninghub_ensure_prompt_length(field, "a" * 3085, self.MODEL, provider), 5000)
        self.assertFalse(hasattr(main, "RUNNINGHUB_PROMPT_LIMIT_CACHE"))
        self.assertFalse(hasattr(main, "runninghub_learn_prompt_limit"))

    def test_pinned_limit_overrides_snapshot_declaration(self):
        provider = self._provider({self.MODEL: {"prompt_limit": 2000}})
        field = main.runninghub_prompt_field(self._params(5000))

        with self.assertRaises(main.HTTPException) as ctx:
            main.runninghub_ensure_prompt_length(field, "a" * 3085, self.MODEL, provider)

        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("提示词上限是 2000 字", str(ctx.exception.detail))

    def test_pinned_limit_is_scoped_to_its_model(self):
        provider = self._provider({self.MODEL: {"prompt_limit": 2000}})
        other = main.runninghub_prompt_field(self._params(5000))

        self.assertEqual(main.runninghub_prompt_limit_override(provider, "seedream-v4/text-to-image"), 0)
        self.assertEqual(main.runninghub_ensure_prompt_length(other, "a" * 3085, "seedream-v4/text-to-image", provider), 5000)

    def test_capability_reports_pinned_limit(self):
        provider = self._provider({self.MODEL: {"prompt_limit": 2000}})
        model_def = {"name_en": self.MODEL, "output_type": "image", "params": self._params(5000)}

        capability = main.public_runninghub_model_capabilities(model_def, provider, self.MODEL)
        prompt_field = next(field for field in capability["fields"] if field["key"] == "prompt")

        self.assertEqual(prompt_field["maxLength"], 2000)

    def test_capability_keeps_snapshot_value_without_pin(self):
        provider = self._provider({})
        model_def = {"name_en": self.MODEL, "output_type": "image", "params": self._params(800)}

        capability = main.public_runninghub_model_capabilities(model_def, provider, self.MODEL)
        prompt_field = next(field for field in capability["fields"] if field["key"] == "prompt")

        self.assertEqual(prompt_field["maxLength"], 800)

    def test_hidden_false_tombstone_is_dropped_by_normalizer(self):
        normalized = main.normalize_model_overrides({self.MODEL: {"prompt_limit": 0, "recommended": False}})

        self.assertEqual(normalized, {self.MODEL: {"recommended": False}})


class RunningHubSnapshotWiringTests(unittest.TestCase):
    """清单、体检、钉死三者必须读同一份事实：本地快照 + 管理员覆盖。"""

    MODEL = "seedream-v5-pro/text-to-image"

    def test_model_list_comes_from_snapshot_plus_live_chat_models(self):
        import asyncio
        from unittest.mock import patch

        class FakeResponse:
            status_code = 200
            text = '{"data": [{"id": "openai/gpt-6.1-sol"}]}'

            def json(self):
                return {"data": [{"id": "openai/gpt-6.1-sol"}]}

        class FakeClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc, traceback):
                return False

            async def get(self, url, **kwargs):
                return FakeResponse()

        main.RUNNINGHUB_MODEL_REGISTRY_CACHE.clear()
        with patch.object(main.httpx, "AsyncClient", return_value=FakeClient()):
            items, meta = asyncio.run(main.fetch_runninghub_model_registry(include_meta=True))
        main.RUNNINGHUB_MODEL_REGISTRY_CACHE.clear()

        snapshot = main.load_runninghub_registry_snapshot()
        self.assertTrue(items)
        self.assertGreater(len(items), len(snapshot))
        self.assertEqual(meta.get("source"), "local")
        self.assertTrue(meta.get("snapshot_mtime"))
        self.assertIn(
            "openai/gpt-6.1-sol",
            [main.runninghub_model_id(item) for item in items],
        )

    def test_large_pixel_models_get_legal_dimensions_for_every_ratio(self):
        item = next(
            row for row in main.load_runninghub_registry_snapshot()
            if main.runninghub_model_id(row) == self.MODEL
        )
        constraints = main.runninghub_size_constraint({}, self.MODEL, item)

        for ratio in ("1:1", "4:3", "3:4", "16:9", "9:16", "21:9"):
            with self.subTest(ratio=ratio):
                width, height = main.runninghub_size_pair_for_ratio(constraints, ratio)
                area = width * height
                self.assertGreaterEqual(area, constraints["min_total_pixels"])
                self.assertLessEqual(area, constraints["max_total_pixels"])
                numerator, denominator = (float(part) for part in ratio.split(":"))
                self.assertAlmostEqual(width / height, numerator / denominator, places=2)

    def test_request_values_pin_gate_field_so_pixels_are_used(self):
        item = next(
            row for row in main.load_runninghub_registry_snapshot()
            if main.runninghub_model_id(row) == self.MODEL
        )

        values, pair = main.runninghub_size_values_for_request({}, self.MODEL, item, "3:4")

        self.assertEqual(values.get("resolution"), "empty")
        self.assertEqual((values.get("width"), values.get("height")), (pair["width"], pair["height"]))
        self.assertAlmostEqual(pair["width"] / pair["height"], 0.75, places=2)

    def test_health_report_skips_models_the_admin_hid(self):
        provider = {"id": "runninghub", "model_overrides": {self.MODEL: {"enabled": False}}}

        report = main.runninghub_model_health_report(provider, None, "image")

        self.assertNotIn(self.MODEL, [row["model"] for row in report["models"]])

    def test_health_report_flags_models_without_field_descriptions(self):
        report = main.runninghub_model_health_report({}, None, "image")

        self.assertGreater(report["counts"]["models"], 0)
        self.assertEqual(
            report["counts"]["vague_params"],
            len([row for row in report["models"] if "vague_params" in row["issues"]]),
        )

    def test_manually_pinned_description_replaces_snapshot_text(self):
        provider = {"id": "runninghub", "model_overrides": {self.MODEL: {"details": {"prompt": "写清楚你要的画面"}}}}
        model_def = {"name_en": self.MODEL, "output_type": "image", "params": [{"fieldKey": "prompt", "type": "STRING"}]}

        capability = main.public_runninghub_model_capabilities(model_def, provider, self.MODEL)
        prompt_field = next(field for field in capability["fields"] if field["key"] == "prompt")

        self.assertEqual(prompt_field["description"], "写清楚你要的画面")
        self.assertEqual(prompt_field["description_source"], "configured")


if __name__ == "__main__":
    unittest.main()