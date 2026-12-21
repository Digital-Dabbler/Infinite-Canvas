# -*- coding: utf-8 -*-
"""导出侧可编辑文字层：规格生成 + 写入 PSD（离线，不联网、不涉及计费）。"""
from __future__ import annotations

import io
import sys
import unittest
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import psd_layers  # noqa: E402
import psd_writer  # noqa: E402
from tools import psd_text_layer_probe as probe  # noqa: E402

FONT_LATIN = Path("C:/Windows/Fonts/arial.ttf")
FONT_CJK = Path("C:/Windows/Fonts/msyh.ttc")


def recognition_payload(text="15", lines=None, box=("200", "300", "320", "360")):
    layer = {
        "size": "1295x810",
        "textRecognition": {
            "text": text,
            "lines": lines if lines is not None else [{
                "runs": [{"text": text, "style": {"font_size": "40", "foreground_color": "#FFF2DC"}}],
                "bounding_box": {"absolute": list(box)},
            }],
        },
        "zindex": 1,
    }
    return {"results": [{"size": "1295x810", "zindex": 0}, layer]}


def pixel_layer(color=(20, 30, 50, 255), size=(400, 300)):
    buffer = io.BytesIO()
    Image.new("RGBA", size, color).save(buffer, format="PNG")
    return {"png_bytes": buffer.getvalue(), "x": 0, "y": 0,
            "w": size[0], "h": size[1], "name": "背景", "visible": True}


class SpecTest(unittest.TestCase):
    def test_boxes_are_scaled_to_canvas_space(self):
        parsed = psd_layers.parse_text_recognition(recognition_payload(), 1600, 1000)
        entry = parsed["entries"][0]
        # 输出画布 1295x810 → 画布 1600x1000：按比例换算
        self.assertAlmostEqual(entry["boxCanvas"][0], 200 * 1600 / 1295, places=1)
        self.assertAlmostEqual(entry["boxCanvas"][1], 300 * 1000 / 810, places=1)
        self.assertEqual(parsed["outputSize"], [1295.0, 810.0])
        self.assertEqual(parsed["canvasSize"], [1600.0, 1000.0])

    def test_each_line_becomes_its_own_layer(self):
        lines = [
            {"runs": [{"text": "15", "style": {"font_size": "40"}}],
             "bounding_box": {"absolute": ["200", "300", "320", "360"]}},
            {"runs": [{"text": "12", "style": {"font_size": "40"}}],
             "bounding_box": {"absolute": ["200", "400", "320", "460"]}},
        ]
        parsed = psd_layers.parse_text_recognition(recognition_payload(text="15\n12", lines=lines), 1600, 1000)
        specs = psd_layers.build_text_layer_specs({"textRecognition": parsed}, 1600, 1000)
        self.assertEqual(len(specs), 2)
        self.assertEqual([s["text_spec"]["text"] for s in specs], ["15", "12"])
        self.assertTrue(all(s["visible"] is False for s in specs))
        self.assertTrue(specs[0]["text_spec"]["y"] < specs[1]["text_spec"]["y"])

    def test_missing_box_canvas_is_skipped_not_guessed(self):
        parsed = psd_layers.parse_text_recognition(recognition_payload(), 0, 0)
        self.assertNotIn("boxCanvas", parsed["entries"][0])
        self.assertEqual(psd_layers.build_text_layer_specs({"textRecognition": parsed}, 1600, 1000), [])

    def test_cjk_text_uses_yahei_font(self):
        if not FONT_CJK.is_file():
            self.skipTest("微软雅黑不可用")
        parsed = psd_layers.parse_text_recognition(recognition_payload(text="标题"), 1600, 1000)
        spec = psd_layers.build_text_layer_specs({"textRecognition": parsed}, 1600, 1000)[0]
        self.assertEqual(spec["text_spec"]["font_name"], "MicrosoftYaHei")
        self.assertEqual(spec["name"][:3], "文字：")

    def test_merge_places_text_above_matching_layer(self):
        specs = [{"text": "0"}, {"text": "1"}, {"text": "2"}]
        text_layers = [{"sourceIndex": 1, "name": "文字：x"}]
        merged = psd_layers.merge_text_layer_specs(specs, text_layers)
        self.assertEqual([s.get("text") or s.get("name") for s in merged], ["0", "1", "文字：x", "2"])
        self.assertNotIn("sourceIndex", merged[2])

    def test_merge_appends_when_source_missing(self):
        merged = psd_layers.merge_text_layer_specs([{"text": "0"}],
                                                   [{"sourceIndex": 99, "name": "文字：x"}])
        self.assertEqual([s.get("name") for s in merged], [None, "文字：x"])


class WriteTest(unittest.TestCase):
    @unittest.skipUnless(FONT_LATIN.is_file(), "Arial 不可用")
    def test_psd_contains_hidden_editable_text_layer(self):
        specs = [pixel_layer(), {
            "name": "文字：15", "visible": False,
            "text_spec": {"text": "15", "size": 40, "rgb": (255, 242, 220),
                          "x": 60, "y": 220, "font_path": str(FONT_LATIN),
                          "font_name": "ArialMT"},
        }]
        data = psd_writer.build_psd(400, 300, specs)
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "out.psd"
            path.write_bytes(data)
            parsed = probe.parse_psd(path)
        self.assertEqual(len(parsed["layers"]), 2)
        text_layer = parsed["layers"][1]
        keys = [info["key"] for info in text_layer["infos"]]
        self.assertIn(b"TySh", keys)
        tysh = next(info["data"] for info in text_layer["infos"] if info["key"] == b"TySh")
        self.assertIn("15".encode("utf-16-be"), tysh)
        self.assertEqual(len(tysh) % 2, 0)
        # bit1(0x02) = 隐藏（bit0 是透明度保护，写错 PS 里仍可见）
        self.assertEqual(text_layer["blend"][10] & 2, 2)

    def test_preview_ignores_hidden_text_layer(self):
        base = pixel_layer()
        texty = {
            "name": "文字", "visible": False,
            "text_spec": {"text": "X", "size": 30, "rgb": (255, 0, 0),
                          "x": 20, "y": 120, "font_path": str(FONT_LATIN),
                          "font_name": "ArialMT"},
        }
        with_text = psd_writer.build_psd(400, 300, [base, dict(texty)])
        without = psd_writer.build_psd(400, 300, [base])
        # 隐藏文字层不进合并预览：解码后的合并像素应完全一致
        import tempfile
        from tools.psd_text_layer_probe import parse_psd
        with tempfile.TemporaryDirectory() as tmp:
            a, b = Path(tmp) / "a.psd", Path(tmp) / "b.psd"
            a.write_bytes(with_text)
            b.write_bytes(without)
            self.assertEqual(parse_psd(a)["image_data"], parse_psd(b)["image_data"])

    def test_missing_font_skips_text_layer_instead_of_failing(self):
        specs = [pixel_layer(), {
            "name": "文字", "visible": False,
            "text_spec": {"text": "X", "size": 30, "rgb": (255, 255, 255),
                          "x": 10, "y": 100, "font_path": "C:/nope/missing.ttf"},
        }]
        data = psd_writer.build_psd(400, 300, specs)
        self.assertGreater(len(data), 1000)


if __name__ == "__main__":
    unittest.main()

class FitTest(unittest.TestCase):
    @unittest.skipUnless(FONT_LATIN.is_file(), "Arial 不可用")
    def test_long_text_shrinks_to_fit_box_width(self):
        # 窄框 + 长文字：字号必须被压到框宽内
        line = {"runs": [{"text": "WIDE TEXT SAMPLE", "style": {"font_size": "80"}}],
                "bounding_box": {"absolute": ["100", "100", "200", "180"]}}
        parsed = psd_layers.parse_text_recognition(
            recognition_payload(text="WIDE TEXT SAMPLE", lines=[line]), 1600, 1000)
        spec = psd_layers.build_text_layer_specs({"textRecognition": parsed}, 1600, 1000)[0]
        from PIL import ImageFont
        box = parsed["entries"][0]["lines"][0]["boxCanvas"]
        max_width = box[2] - box[0]
        font = ImageFont.truetype(str(FONT_LATIN), int(round(spec["text_spec"]["size"])))
        self.assertLessEqual(font.getlength("WIDE TEXT SAMPLE"), max_width + 2)
        # 相对原字号确实被压缩了（80 输出像素 × 1000/810 ≈ 98.8）
        self.assertLess(spec["text_spec"]["size"], 98.7)

    def test_short_text_keeps_recognized_size(self):
        line = {"runs": [{"text": "15", "style": {"font_size": "40"}}],
                "bounding_box": {"absolute": ["200", "300", "320", "360"]}}
        parsed = psd_layers.parse_text_recognition(
            recognition_payload(text="15", lines=[line]), 1600, 1000)
        spec = psd_layers.build_text_layer_specs({"textRecognition": parsed}, 1600, 1000)[0]
        # 40 输出像素 × (1000/810) ≈ 49.4，框高足够，不应被压缩
        self.assertAlmostEqual(spec["text_spec"]["size"], 49.38, places=1)

class StyleTest(unittest.TestCase):
    @unittest.skipUnless(FONT_LATIN.is_file(), "Arial 不可用")
    def test_bold_flag_reaches_tysh(self):
        from tools.psd_text_layer_writer import apply_spec_to_template
        plain = apply_spec_to_template("X", size=40, bold=None)
        bold = apply_spec_to_template("X", size=40, bold=True)
        self.assertIn(b"/FauxBold false", plain)
        self.assertIn(b"/FauxBold true", bold)
        italic = apply_spec_to_template("X", size=40, italic=True)
        self.assertIn(b"/FauxItalic true", italic)

    @unittest.skipUnless(FONT_LATIN.is_file(), "Arial 不可用")
    def test_bold_render_uses_bold_face(self):
        from tools.psd_text_layer_probe import render_text_layer
        regular = render_text_layer("BOLD", font_path=FONT_LATIN, size_px=40, rgb=(255, 255, 255),
                                    baseline=(20, 80), canvas=(400, 120))
        bold = render_text_layer("BOLD", font_path=FONT_LATIN, size_px=40, rgb=(255, 255, 255),
                                 baseline=(20, 80), canvas=(400, 120), bold=True)
        r_bbox, b_bbox = regular.getchannel("A").getbbox(), bold.getchannel("A").getbbox()
        self.assertNotEqual(r_bbox, b_bbox)  # 换成粗体字形后墨迹范围会变

    @unittest.skipUnless(FONT_LATIN.is_file(), "Arial 不可用")
    def test_italic_render_is_sheared(self):
        from tools.psd_text_layer_probe import render_text_layer
        regular = render_text_layer("I", font_path=FONT_LATIN, size_px=60, rgb=(255, 255, 255),
                                    baseline=(60, 90), canvas=(400, 160))
        italic = render_text_layer("I", font_path=FONT_LATIN, size_px=60, rgb=(255, 255, 255),
                                   baseline=(60, 90), canvas=(400, 160), italic=True)
        self.assertNotEqual(regular.getchannel("A").getbbox(), italic.getchannel("A").getbbox())

    def test_style_flags_flow_into_spec(self):
        line = {"runs": [{"text": "X", "style": {"font_size": "40", "bold": True, "italic": True}}],
                "bounding_box": {"absolute": ["200", "300", "320", "360"]}}
        parsed = psd_layers.parse_text_recognition(
            recognition_payload(text="X", lines=[line]), 1600, 1000)
        spec = psd_layers.build_text_layer_specs({"textRecognition": parsed}, 1600, 1000)[0]
        self.assertIs(spec["text_spec"]["bold"], True)
        self.assertIs(spec["text_spec"]["italic"], True)

    def test_style_false_is_not_forced(self):
        line = {"runs": [{"text": "X", "style": {"font_size": "40", "bold": False}}],
                "bounding_box": {"absolute": ["200", "300", "320", "360"]}}
        parsed = psd_layers.parse_text_recognition(
            recognition_payload(text="X", lines=[line]), 1600, 1000)
        spec = psd_layers.build_text_layer_specs({"textRecognition": parsed}, 1600, 1000)[0]
        self.assertIsNone(spec["text_spec"]["bold"])

class StatsTest(unittest.TestCase):
    def test_counts_built_and_skipped(self):
        parsed = psd_layers.parse_text_recognition(recognition_payload(), 1600, 1000)
        stats = psd_layers.text_spec_stats({"textRecognition": parsed}, 1600, 1000)
        self.assertEqual(stats["built"], 1)
        self.assertEqual(stats["noCanvasBox"], 0)
        self.assertEqual(stats["noFont"], 0)

    def test_legacy_entry_counts_as_no_canvas_box(self):
        parsed = psd_layers.parse_text_recognition(recognition_payload(), 0, 0)
        self.assertNotIn("boxCanvas", parsed["entries"][0])
        stats = psd_layers.text_spec_stats({"textRecognition": parsed}, 1600, 1000)
        self.assertEqual(stats["built"], 0)
        self.assertEqual(stats["noCanvasBox"], 1)
        self.assertEqual(stats["noFont"], 0)

    def test_missing_font_is_counted_separately(self):
        parsed = psd_layers.parse_text_recognition(recognition_payload(), 1600, 1000)
        original = psd_layers.PSD_TEXT_FONT_LATIN
        try:
            psd_layers.PSD_TEXT_FONT_LATIN = "C:/definitely/not/here.ttf"
            stats = psd_layers.text_spec_stats({"textRecognition": parsed}, 1600, 1000)
        finally:
            psd_layers.PSD_TEXT_FONT_LATIN = original
        self.assertEqual(stats["built"], 0)
        self.assertEqual(stats["noCanvasBox"], 0)
        self.assertEqual(stats["noFont"], 1)

class MultiBoxSameTextTest(unittest.TestCase):
    def test_same_text_at_different_places_kept_separately(self):
        payload = {"results": [
            {"size": "1295x810", "zindex": 0},
            {"size": "1295x810", "zindex": 1, "textRecognition": {"text": "10", "lines": [
                {"runs": [{"text": "10", "style": {"font_size": "40"}}],
                 "bounding_box": {"absolute": ["200", "300", "260", "360"]}}]}},
            {"size": "1084x967", "zindex": 2, "textRecognition": {"text": "10", "lines": [
                {"runs": [{"text": "10", "style": {"font_size": "40"}}],
                 "bounding_box": {"absolute": ["900", "300", "960", "360"]}}]}},
        ]}
        parsed = psd_layers.parse_text_recognition(payload, 1600, 1000)
        self.assertEqual(len(parsed["entries"]), 2)
        self.assertEqual(len({tuple(e["boxCanvas"]) for e in parsed["entries"]}), 2)
        specs = psd_layers.build_text_layer_specs({"textRecognition": parsed}, 1600, 1000)
        self.assertEqual([s["text_spec"]["text"] for s in specs], ["10", "10"])
        self.assertNotEqual(specs[0]["text_spec"]["x"], specs[1]["text_spec"]["x"])

    def test_same_text_same_place_still_deduped(self):
        line = {"runs": [{"text": "10", "style": {"font_size": "40"}}],
                "bounding_box": {"absolute": ["200", "300", "260", "360"]}}
        payload = {"results": [
            {"size": "1295x810"},
            {"size": "1295x810", "textRecognition": {"text": "10", "lines": [line]}},
            {"size": "1295x810", "textRecognition": {"text": "10", "lines": [line]}},
        ]}
        parsed = psd_layers.parse_text_recognition(payload, 1600, 1000)
        self.assertEqual(len(parsed["entries"]), 1)
