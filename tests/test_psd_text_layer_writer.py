# -*- coding: utf-8 -*-
"""P5-C 自组装写出器测试：不依赖外部模板 PSD，也不依赖 Photoshop。"""
from __future__ import annotations

import io
import struct
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools import psd_text_layer_probe as probe  # noqa: E402
from tools import psd_text_layer_writer as writer  # noqa: E402


def sample_png(size=(800, 500)) -> bytes:
    image = Image.new("RGBA", size, (20, 30, 50, 255))
    draw = ImageDraw.Draw(image)
    draw.rectangle([0, 0, 60, 60], fill=(255, 0, 0, 255))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


class TemplateConstantTest(unittest.TestCase):
    def test_embedded_template_is_a_text_layer_setting(self):
        self.assertEqual(len(writer.TEMPLATE_TYSH), 9868)
        self.assertEqual(len(writer.TEMPLATE_TYSH) % 2, 0)
        self.assertIn("JACKPOT".encode("utf-16-be"), writer.TEMPLATE_TYSH)
        self.assertIn(b"TxLr", writer.TEMPLATE_TYSH)
        self.assertNotIn(b"Txt2", writer.TEMPLATE_TYSH)


class BuildDocumentTest(unittest.TestCase):
    def _build(self, **kwargs):
        # 用 TemporaryDirectory 托管，避免在仓库根目录留下临时产物
        temp = tempfile.TemporaryDirectory(prefix="p5c-writer-")
        self.addCleanup(temp.cleanup)
        out = Path(temp.name) / "doc.psd"
        info = writer.build_text_layer_psd(out, 800, 500, layers=kwargs["layers"])
        return out, info

    def test_builds_image_and_text_layers(self):
        out, info = self._build(layers=[
            {"kind": "image", "png_bytes": sample_png(), "x": 0, "y": 0, "w": 800, "h": 500, "name": "背景"},
            {"kind": "text", "text": "可编辑标题", "size": 60, "rgb": (255, 210, 60),
             "position": (80, 300), "font_path": "C:/Windows/Fonts/msyh.ttc",
             "font_name": "MicrosoftYaHei", "name": "标题"},
        ])
        self.assertEqual(info["layers"], ["image", "text"])
        parsed = probe.parse_psd(out)
        self.assertEqual(len(parsed["layers"]), 2)
        self.assertEqual((parsed["width"], parsed["height"]), (800, 500))
        text_layer = parsed["layers"][1]
        keys = [info["key"] for info in text_layer["infos"]]
        self.assertIn(b"TySh", keys)
        tysh = next(info["data"] for info in text_layer["infos"] if info["key"] == b"TySh")
        self.assertIn("可编辑标题".encode("utf-16-be"), tysh)
        self.assertIn("MicrosoftYaHei".encode("utf-16-be"), tysh)
        self.assertEqual(len(tysh) % 2, 0)
        self.assertEqual(len(parsed["image_data"]), 2 + 800 * 500 * 4)
        out.unlink()

    def test_image_layer_keeps_pixel_content(self):
        out, _ = self._build(layers=[
            {"kind": "image", "png_bytes": sample_png(), "x": 0, "y": 0, "w": 800, "h": 500, "name": "背景"},
        ])
        parsed = probe.parse_psd(out)
        blob = parsed["channel_blobs"][0][0]  # 通道 -1（透明度）
        self.assertEqual(blob[:2], b"\x00\x00")  # 压缩方式 0
        self.assertEqual(blob[2], 255)           # 左上角不透明
        out.unlink()

    def test_invisible_layer_sets_hidden_flag(self):
        out, _ = self._build(layers=[
            {"kind": "image", "png_bytes": sample_png(), "x": 0, "y": 0, "w": 800, "h": 500,
             "name": "隐藏层", "visible": False},
        ])
        parsed = probe.parse_psd(out)
        layer = parsed["layers"][0]
        flags = layer["blend"][10]  # 4s sig + 4s key + opacity + clip + flags
        self.assertEqual(flags & 2, 2)
        out.unlink()

    def test_rejects_wrong_template_text(self):
        original = writer.TEMPLATE_TYSH
        try:
            writer.TEMPLATE_TYSH = b"not a template"
            with self.assertRaises((RuntimeError, struct.error)):
                writer.build_text_layer_psd(Path(tempfile.gettempdir()) / "p5c-invalid.psd", 100, 100, layers=[
                    {"kind": "text", "text": "A", "size": 20, "rgb": (255, 255, 255),
                     "position": (10, 20), "font_path": "C:/Windows/Fonts/arial.ttf"},
                ])
        finally:
            writer.TEMPLATE_TYSH = original


class CropTest(unittest.TestCase):
    def _build_text_only(self):
        temp = tempfile.TemporaryDirectory(prefix="p5c-crop-")
        self.addCleanup(temp.cleanup)
        out = Path(temp.name) / "text.psd"
        writer.build_text_layer_psd(out, 400, 300, layers=[
            {"kind": "text", "text": "HI", "size": 60, "rgb": (255, 255, 255),
             "position": (40, 180), "font_path": "C:/Windows/Fonts/arial.ttf",
             "font_name": "ArialMT", "name": "文字"},
        ])
        return out

    def test_text_layer_rect_matches_glyph_bounds(self):
        out = self._build_text_only()
        parsed = probe.parse_psd(out)
        layer = parsed["layers"][0]
        top, left, bottom, right = layer["rect"]
        self.assertLess(right - left, 400)
        self.assertLess(bottom - top, 300)
        self.assertGreater(right - left, 0)
        for cid, length in layer["chans"]:
            self.assertEqual(length, 2 + (right - left) * (bottom - top))

    def test_cropped_document_is_smaller(self):
        out = self._build_text_only()
        cropped = out.stat().st_size
        self.assertLess(cropped, 400 * 300 * 4 + 200000)


class ImageCropTest(unittest.TestCase):
    def test_image_layer_rect_matches_visible_content(self):
        image = Image.new("RGBA", (800, 500), (0, 0, 0, 0))
        draw = ImageDraw.Draw(image)
        draw.rectangle([100, 80, 180, 150], fill=(255, 0, 0, 255))
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")

        temp = tempfile.TemporaryDirectory(prefix="p5c-imgcrop-")
        self.addCleanup(temp.cleanup)
        out = Path(temp.name) / "image.psd"
        writer.build_text_layer_psd(out, 800, 500, layers=[
            {"kind": "image", "png_bytes": buffer.getvalue(), "x": 0, "y": 0, "w": 800, "h": 500, "name": "内容"},
        ])
        parsed = probe.parse_psd(out)
        layer = parsed["layers"][0]
        top, left, bottom, right = layer["rect"]
        self.assertEqual((left, top, right, bottom), (100, 80, 181, 151))
        for _cid, length in layer["chans"]:
            self.assertEqual(length, 2 + (right - left) * (bottom - top))
        # 合并预览恒为整幅画布（800*500*4），图层数据已裁到内容范围
        self.assertLess(out.stat().st_size, 800 * 500 * 4 + 100_000)


if __name__ == "__main__":
    unittest.main()