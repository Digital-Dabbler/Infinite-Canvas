"""RunningHub 面板显示规则 / size 字符串换算 / 中文标签 / 推荐标记（步骤②③④⑤层后端）。

矩阵覆盖本地快照里全部图片模型：任意格式组合下清理不报错、不越 schema；
size 字符串模型对每个合成比例都换算出合法 size。
"""
import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import main

REGISTRY = ROOT / "static" / "runninghub" / "models_registry.json"


def image_schema(**overrides):
    params = [
        {"fieldKey": "prompt", "type": "STRING", "required": True, "maxLength": 2000},
        {"fieldKey": "outputFormat", "type": "LIST", "defaultValue": "png", "options": [
            {"value": "jpeg", "description": "JPEG"},
            {"value": "png", "description": "PNG"},
            {"value": "webp", "description": "WEBP"},
            {"value": "gif", "description": "GIF"},
            {"value": "svg", "description": "SVG"},
        ]},
        {"fieldKey": "frameCount", "type": "INT", "defaultValue": 9, "min": 1, "max": 30, "step": 1},
        {"fieldKey": "frameDurationMs", "type": "INT", "defaultValue": 200, "min": 40, "max": 2000, "step": 10},
        {"fieldKey": "svgModel", "type": "LIST", "options": [{"value": "a"}, {"value": "b"}]},
        {"fieldKey": "svgReasoningEffort", "type": "LIST", "options": [{"value": "low"}, {"value": "high"}]},
        {"fieldKey": "outputCompression", "type": "INT", "defaultValue": 80, "min": 1, "max": 100, "step": 1},
        {"fieldKey": "background", "type": "LIST", "defaultValue": "auto", "options": [
            {"value": "auto", "description": "Auto"},
            {"value": "transparent", "description": "透明"},
            {"value": "opaque", "description": "不透明"},
        ]},
        {"fieldKey": "quality", "type": "LIST", "defaultValue": "high", "options": [
            {"value": v, "description": v} for v in ("auto", "low", "medium", "high", "xhigh", "max")
        ]},
        {"fieldKey": "size", "type": "STRING", "defaultValue": "auto", "maxLength": 32,
         "description": "输出尺寸。使用 auto，或 1024x1024 这类尺寸。宽和高都是 16 的倍数，宽高比在 1:3 到 3:1 之间。单边不超过 3840，总像素在 655360 到 8294400 之间。不传按 auto。"},
    ]
    return {"output_type": "image", "params": params, **overrides}


class VisibilityCleanupTests(unittest.TestCase):
    def setUp(self):
        self.params = image_schema()["params"]

    def test_jpeg_drops_gif_svg_and_transparent(self):
        result = main.runninghub_image_model_params(self.params, {
            "outputFormat": "jpeg", "frameCount": 9, "frameDurationMs": 200,
            "svgModel": "a", "outputCompression": 80, "background": "transparent",
        })
        self.assertEqual(result.get("outputFormat"), "jpeg")
        self.assertEqual(result.get("outputCompression"), 80)
        for key in ("frameCount", "frameDurationMs", "svgModel", "background"):
            self.assertNotIn(key, result)

    def test_gif_keeps_frames_but_drops_transparent(self):
        result = main.runninghub_image_model_params(self.params, {
            "outputFormat": "gif", "frameCount": 9, "frameDurationMs": 200, "background": "transparent",
        })
        self.assertEqual(result["frameCount"], 9)
        self.assertEqual(result["frameDurationMs"], 200)
        # 官方文档：透明背景只支持 png / webp，GIF 不能带透明。
        self.assertNotIn("background", result)

    def test_png_keeps_transparent_but_not_frames(self):
        result = main.runninghub_image_model_params(self.params, {
            "outputFormat": "png", "frameCount": 9, "background": "transparent",
        })
        self.assertEqual(result["background"], "transparent")
        self.assertNotIn("frameCount", result)

    def test_default_format_applies_when_not_sent(self):
        result = main.runninghub_image_model_params(self.params, {"frameCount": 9})
        self.assertNotIn("frameCount", result)

    def test_svg_keeps_svg_fields_and_drops_frames(self):
        result = main.runninghub_image_model_params(self.params, {
            "outputFormat": "svg", "svgModel": "b", "svgReasoningEffort": "high", "frameCount": 9,
        })
        self.assertEqual(result["svgModel"], "b")
        self.assertEqual(result["svgReasoningEffort"], "high")
        self.assertNotIn("frameCount", result)

    def test_unknown_param_still_rejected(self):
        with self.assertRaises(main.HTTPException):
            main.runninghub_image_model_params(self.params, {"nope": 1})


class CapabilityDisplayTests(unittest.TestCase):
    def setUp(self):
        self.cap = main.public_runninghub_model_capabilities(image_schema(), provider={})

    def test_quality_and_background_labels_are_chinese(self):
        fields = {f["key"]: f for f in self.cap["fields"]}
        quality = {o["value"]: o["label"] for o in fields["quality"]["options"]}
        self.assertEqual(quality, {"auto": "自动", "low": "低", "medium": "中等", "high": "高", "xhigh": "极高", "max": "最大"})
        background = {o["value"]: o["label"] for o in fields["background"]["options"]}
        self.assertEqual(background["auto"], "自动")

    def test_visible_when_and_alpha_metadata(self):
        fields = {f["key"]: f for f in self.cap["fields"]}
        self.assertEqual(fields["frameCount"]["visible_when"], {"field": "outputformat", "values": ["gif"]})
        self.assertEqual(fields["outputCompression"]["visible_when"]["values"], ["jpeg", "jpg", "webp"])
        self.assertEqual(fields["background"]["alpha_formats"], ["png", "webp"])
        self.assertEqual(self.cap["display"]["format_field"], "outputFormat")

    def test_size_string_display_metadata(self):
        display = self.cap["display"]
        self.assertEqual(display["size_string"]["multiple"], 16)
        self.assertEqual(display["size_string"]["max_edge"], 3840)
        self.assertEqual(display["size_string"]["min_total_pixels"], 655360)
        self.assertEqual(display["size_string"]["max_total_pixels"], 8294400)
        self.assertEqual(display["resolution_mode"], "adaptive")
        self.assertEqual(len(display["ratio_grid"]), 15)
        self.assertEqual(display["gif_ratios"], ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16"])
        # GIF 单帧上限表随能力下发：帧数 → 方形单帧边长（官方表）。
        self.assertEqual(display["gif_frame_limits"], [[9, 960], [10, 896], [11, 864], [12, 816], [16, 720]])

    def test_models_with_real_ratio_field_get_no_synthesis(self):
        schema = image_schema()
        schema["params"] = [p for p in schema["params"] if p["fieldKey"] != "size"]
        schema["params"].append({"fieldKey": "aspectRatio", "type": "LIST", "options": [{"value": "1:1"}]})
        cap = main.public_runninghub_model_capabilities(schema, provider={})
        self.assertNotIn("size_string", cap.get("display", {}))


class SizeStringConversionTests(unittest.TestCase):
    def setUp(self):
        self.field = next(p for p in image_schema()["params"] if p["fieldKey"] == "size")
        self.krea = {
            "fieldKey": "size", "type": "STRING", "defaultValue": "1024*1024", "maxLength": 11,
            "description": "输出尺寸，格式为宽*高，例如 1024*1024。单边 256 到 4096，总像素不超过约 422 万。上游按输出百万像素计费。",
        }

    def _assert_legal(self, text, multiple=16, max_edge=3840, low=655360, high=8294400):
        match = re.fullmatch(r"(\d+)x(\d+)", text)
        self.assertIsNotNone(match, text)
        width, height = int(match.group(1)), int(match.group(2))
        self.assertEqual(width % multiple, 0)
        self.assertEqual(height % multiple, 0)
        self.assertLessEqual(max(width, height), max_edge)
        self.assertGreaterEqual(width * height, low)
        self.assertLessEqual(width * height, high)
        self.assertGreaterEqual(width / height, 1 / 3)
        self.assertLessEqual(width / height, 3)

    def test_adaptive_ratio_returns_auto(self):
        for ratio in ("", "auto", "adaptive", "source"):
            self.assertEqual(main.runninghub_size_string_for_request(self.field, ratio), "auto")

    def test_square_and_wide_are_legal(self):
        self._assert_legal(main.runninghub_size_string_for_request(self.field, "1:1"))
        self._assert_legal(main.runninghub_size_string_for_request(self.field, "16:9"))
        self._assert_legal(main.runninghub_size_string_for_request(self.field, "9:16"))
        self._assert_legal(main.runninghub_size_string_for_request(self.field, "21:9"))

    def test_krea_separator_and_default_budget(self):
        self.assertEqual(main.runninghub_size_string_for_request(self.krea, "1:1"), "1024*1024")
        wide = main.runninghub_size_string_for_request(self.krea, "16:9")
        match = re.fullmatch(r"(\d+)\*(\d+)", wide)
        self.assertIsNotNone(match, wide)
        width, height = int(match.group(1)), int(match.group(2))
        self.assertLessEqual(max(width, height), 4096)
        self.assertGreaterEqual(min(width, height), 256)
        self.assertLessEqual(width * height, 4220000)

    def test_unparseable_ratio_falls_back(self):
        self.assertEqual(main.runninghub_size_string_for_request(self.field, "nonsense"), "auto")


class RegistryMatrixTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.registry = json.loads(REGISTRY.read_text(encoding="utf-8"))
        cls.image_defs = [d for d in cls.registry.get("models", []) if str(d.get("output_type") or "").lower() == "image"]

    def test_snapshot_has_image_models(self):
        self.assertGreaterEqual(len(self.image_defs), 100)

    def test_every_format_combination_cleans_without_error(self):
        checked = 0
        for model_def in self.image_defs:
            params = model_def.get("params") or []
            format_field = next(
                (p for p in params if re.search(r"(^|_)(output)?format|imageformat|fileformat", str(p.get("fieldKey") or ""), re.I)),
                None,
            )
            formats = [str(o.get("value")) for o in (format_field or {}).get("options") or [] if isinstance(o, dict)] or [""]
            keys = [str(p.get("fieldKey") or "") for p in params if p.get("fieldKey")]
            for fmt in formats:
                values = {key: (fmt if key == (format_field or {}).get("fieldKey") else None) for key in keys}
                values = {k: v for k, v in values.items() if v is not None}
                # 给每个非媒体字段塞一个 schema 默认值或首选项，模拟面板全量提交
                for p in params:
                    key = str(p.get("fieldKey") or "")
                    if not key or key in values or str(p.get("type") or "").upper() in {"IMAGE", "VIDEO", "AUDIO", "STRING"}:
                        continue
                    options = p.get("options") or []
                    if options:
                        values[key] = options[0].get("value") if isinstance(options[0], dict) else options[0]
                    elif p.get("defaultValue") is not None:
                        values[key] = p["defaultValue"]
                result = main.runninghub_image_model_params(params, values)
                self.assertLessEqual(set(result), set(keys))
                checked += 1
        self.assertGreater(checked, 100)

    def test_size_string_models_convert_every_grid_ratio_legally(self):
        checked = 0
        for model_def in self.image_defs:
            cap = main.public_runninghub_model_capabilities(model_def, provider={})
            display = cap.get("display") or {}
            if not display.get("size_string"):
                continue
            field = next(f for f in cap["fields"] if f["key"].lower() == "size")
            constraints = display["size_string"]
            for ratio in display.get("ratio_grid", []) + display.get("gif_ratios", []):
                text = main.runninghub_size_string_for_request(field, ratio)
                separator = constraints.get("separator") or "x"
                match = re.fullmatch(r"(\d+)" + re.escape(separator) + r"(\d+)", text)
                self.assertIsNotNone(match, f"{model_def.get('endpoint')} {ratio} -> {text}")
                width, height = int(match.group(1)), int(match.group(2))
                multiple = constraints.get("multiple") or 1
                self.assertEqual(width % multiple, 0)
                self.assertEqual(height % multiple, 0)
                if constraints.get("max_edge"):
                    self.assertLessEqual(max(width, height), constraints["max_edge"])
                if constraints.get("min_edge"):
                    self.assertGreaterEqual(min(width, height), constraints["min_edge"])
                if constraints.get("max_total_pixels"):
                    self.assertLessEqual(width * height, constraints["max_total_pixels"])
                if constraints.get("min_total_pixels"):
                    self.assertGreaterEqual(width * height, constraints["min_total_pixels"])
                checked += 1
        self.assertGreater(checked, 0)

    def test_capabilities_never_leak_credentials(self):
        for model_def in self.image_defs[:40]:
            cap = main.public_runninghub_model_capabilities(model_def, provider={})
            blob = json.dumps(cap, ensure_ascii=False).lower()
            for banned in ("api_key", "authorization", "cookie", "secret"):
                self.assertNotIn(banned, blob)


class RecommendedFlagTests(unittest.TestCase):
    def test_public_provider_exposes_recommended_ids_only(self):
        provider = {
            "id": "runninghub",
            "image_models": ["a/x", "b/y"],
            "model_overrides": {"a/x": {"recommended": True}, "b/y": {"recommended": False}, "c/z": {"recommended": True}},
        }
        item = main.public_provider(provider)
        self.assertEqual(item["recommended_models"], ["a/x"])


if __name__ == "__main__":
    unittest.main()
