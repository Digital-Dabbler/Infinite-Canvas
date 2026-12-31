"""Nano Banana 3 接入契约（官方文档 inputConfigJson → 注册表 → 能力结构）。

覆盖四条端点：文生图、图像编辑、SVG 分层、放大。生成面板用的是前三条；
放大走图片节点工具栏，这里只校验注册表与能力字段，不检查菜单。
"""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import main

REGISTRY = ROOT / "static" / "runninghub" / "models_registry.json"
MODELS = {
    "nano banana 3/text to Image/stable-token": "google/nano-banana-3/text-to-image",
    "nano banana 3/image edit/stable-token": "google/nano-banana-3/edit",
    "nano banana 3/SVG Layering/stable-token": "google/nano-banana-3/svg-layering",
    "nano banana 3/upscale/stable-token": "google/nano-banana-3/upsample",
}


def registry_models():
    data = json.loads(REGISTRY.read_text(encoding="utf-8"))
    return {m.get("name_en"): m for m in data.get("models") or []}


class NanoBanana3RegistryTests(unittest.TestCase):
    def setUp(self):
        self.registry = registry_models()

    def test_registry_count_matches_entries(self):
        data = json.loads(REGISTRY.read_text(encoding="utf-8"))
        self.assertEqual(data["count"], len(data["models"]))

    def test_all_four_endpoints_exist_with_documented_endpoint(self):
        for name, endpoint in MODELS.items():
            with self.subTest(model=name):
                item = self.registry.get(name)
                self.assertIsNotNone(item, name)
                self.assertEqual(item["endpoint"], endpoint)
                self.assertEqual(item["output_type"], "image")

    def test_economy_routes(self):
        for kind, route in [('Edit','edit'),('Text-to-Image','text-to-image'),('SVG Layering','svg-layering'),('Upscale','upsample')]:
            model = self.registry[f'Nano Banana 3 {kind} Economy']
            self.assertEqual(model['endpoint'], 'google/nano-banana-3-economy/' + route)
        fields = {p['fieldKey'] for p in self.registry['Nano Banana 3 Edit Economy']['params']}
        self.assertTrue({'imageUrls','maskUrl','aspectRatio','resolution'} <= fields)
        self.assertTrue(main.runninghub_is_upscale_model('Nano Banana 3 Upscale Economy'))

    def test_text_to_image_params(self):
        cap = main.public_runninghub_model_capabilities(
            self.registry["nano banana 3/text to Image/stable-token"], provider={}
        )
        fields = {field["key"]: field for field in cap["fields"]}
        self.assertEqual(fields["prompt"]["maxLength"], 100000)
        aspect = [option["value"] for option in fields["aspectRatio"]["options"]]
        for ratio in ("1:1", "1:8", "8:1", "4:5", "5:4", "21:9"):
            self.assertIn(ratio, aspect)
        self.assertEqual([option["value"] for option in fields["resolution"]["options"]], ["1K", "2K", "4K", "8K"])
        self.assertEqual(fields["resolution"]["default"], "1K")
        self.assertEqual(fields["thinkingLevel"]["default"], "medium")
        self.assertEqual(fields["background"]["alpha_formats"], ["png", "webp"])

    def test_image_edit_fields_and_adaptive_ratio_default(self):
        model_def = self.registry["nano banana 3/image edit/stable-token"]
        cap = main.public_runninghub_model_capabilities(model_def, provider={})
        fields = {field["key"]: field for field in cap["fields"]}
        self.assertTrue(fields["imageUrls"]["multiple"])
        self.assertEqual(fields["imageUrls"]["maxInputNum"], 14)
        self.assertIn("maskUrl", fields)
        self.assertEqual(fields["aspectRatio"]["default"], "auto")
        self.assertIn("auto", [option["value"] for option in fields["aspectRatio"]["options"]])
        # 自适应比例必须表达为“不发送该字段”，不能把 auto 发给上游。
        body = {"prompt": "改一下"}
        main.runninghub_apply_image_aspect(body, model_def["params"], "auto", "auto")
        self.assertNotIn("aspectRatio", body)
        body2 = {"prompt": "改一下"}
        main.runninghub_apply_image_aspect(body2, model_def["params"], "1:1", "auto")
        self.assertEqual(body2["aspectRatio"], "1:1")

    def test_svg_layering_has_no_background_or_format(self):
        cap = main.public_runninghub_model_capabilities(
            self.registry["nano banana 3/SVG Layering/stable-token"], provider={}
        )
        fields = {field["key"]: field for field in cap["fields"]}
        self.assertIn("prompt", fields)
        self.assertIn("aspectRatio", fields)
        self.assertNotIn("background", fields)
        self.assertNotIn("outputFormat", fields)

    def test_upscale_fields(self):
        cap = main.public_runninghub_model_capabilities(
            self.registry["nano banana 3/upscale/stable-token"], provider={}
        )
        fields = {field["key"]: field for field in cap["fields"]}
        self.assertTrue(fields["imageUrls"]["required"])
        self.assertNotIn("prompt", fields)
        self.assertEqual([option["value"] for option in fields["resolution"]["options"]], ["2K", "4K", "8K"])

    def test_extra_params_are_accepted(self):
        model_def = self.registry["nano banana 3/text to Image/stable-token"]
        result = main.runninghub_image_model_params(model_def["params"], {
            "thinkingLevel": "high",
            "systemPrompt": "固定为水墨风格",
            "enableWebSearch": True,
            "enableImageSearch": False,
        })
        self.assertEqual(result["thinkingLevel"], "high")
        self.assertEqual(result["systemPrompt"], "固定为水墨风格")
        self.assertIs(result["enableWebSearch"], True)
        self.assertIs(result["enableImageSearch"], False)


class SvgOutputSupportTests(unittest.TestCase):
    def test_svg_urls_and_extensions_are_recognized(self):
        self.assertTrue(main.looks_like_generated_image_url("https://x.test/output/a.svg"))
        self.assertEqual(main.runninghub_output_ext("https://x.test/output/a.svg", "image/svg+xml"), "svg")
        self.assertEqual(main.runninghub_output_ext("https://x.test/output/a", "image/svg+xml"), "svg")


class UpscaleRoutingTests(unittest.TestCase):
    SOURCE = (ROOT / "main.py").read_text(encoding="utf-8")

    def test_upscale_models_are_recognized(self):
        self.assertTrue(main.runninghub_is_upscale_model("bytedance/jimeng-seed3-tilesr/image-upscale"))
        self.assertTrue(main.runninghub_is_upscale_model("nano banana 3/upscale/stable-token"))
        self.assertFalse(main.runninghub_is_upscale_model("nano banana 3/text to Image/stable-token"))

    def test_resolution_value_follows_model_options_case(self):
        jimeng = {"fieldKey": "resolution", "type": "LIST", "defaultValue": "4k",
                  "options": [{"value": "4k"}, {"value": "8k"}]}
        nb3 = {"fieldKey": "resolution", "type": "LIST", "defaultValue": "2K",
               "options": [{"value": "2K"}, {"value": "4K"}, {"value": "8K"}]}
        self.assertEqual(main.runninghub_upscale_resolution_value(jimeng, "4K"), "4k")
        self.assertEqual(main.runninghub_upscale_resolution_value(jimeng, "8K"), "8k")
        self.assertEqual(main.runninghub_upscale_resolution_value(nb3, "4k"), "4K")
        self.assertEqual(main.runninghub_upscale_resolution_value(nb3, "8k"), "8K")
        self.assertEqual(main.runninghub_upscale_resolution_value(nb3, ""), "2K")

    def test_request_branch_routes_runninghub_upscale(self):
        self.assertIn("generate_runninghub_upscale_image(", self.SOURCE)
        self.assertIn("runninghub_is_upscale_model(model)", self.SOURCE)
        self.assertIn("runninghub_prepare_jimeng_upscale_source(", self.SOURCE)


if __name__ == "__main__":
    unittest.main()
