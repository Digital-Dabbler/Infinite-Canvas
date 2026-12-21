# -*- coding: utf-8 -*-
"""质量度量工具的离线测试：合成已知真值，验证四个指标的方向性。"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools import psd_quality_metrics as qm  # noqa: E402

BG = (18, 24, 45)
ORANGE = (245, 100, 45)
BLUE = (81, 178, 243)
WHITE = (245, 245, 245)

LEFT = (100, 100, 300, 300)     # 目标一（框：x0,y0,x1,y1）
RIGHT = (700, 100, 900, 300)    # 目标二
EYE = (130, 130, 160, 160)      # 目标一的白色眼睛


def wh(box):
    """框坐标 → 工具要求的 (x, y, w, h)。"""
    return [box[0], box[1], box[2] - box[0], box[3] - box[1]]

OBJECTS = [
    {"name": "left", "color": ORANGE, "tolerance": 30, "box": [80, 80, 320, 320]},
    {"name": "right", "color": ORANGE, "tolerance": 30, "box": [680, 80, 920, 320]},
    {"name": "eye", "color": WHITE, "tolerance": 12, "box": [120, 120, 170, 170], "strict_color": True},
]


def make_source(path: Path) -> None:
    image = Image.new("RGB", (1000, 400), BG)
    draw = ImageDraw.Draw(image)
    draw.rectangle(LEFT, fill=ORANGE)
    draw.rectangle(RIGHT, fill=ORANGE)
    draw.ellipse(EYE, fill=WHITE)
    image.save(path)


def crop_layer(source: Path, rect, path: Path, include_eye: bool = True) -> None:
    """按框裁出图层；include_eye=False 时把白色眼睛抠成透明，模拟"丢零件"。"""
    image = Image.open(source).convert("RGBA")
    layer = image.crop(rect)
    if not include_eye:
        px = layer.load()
        for y in range(layer.height):
            for x in range(layer.width):
                r, g, b, a = px[x, y]
                if r > 200 and g > 200 and b > 200:
                    px[x, y] = (0, 0, 0, 0)
    layer.save(path)


class MetricTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name)
        self.source = self.base / "source.png"
        make_source(self.source)

    def tearDown(self):
        self.temp.cleanup()

    def test_good_layers_score_high(self):
        left = self.base / "left.png"
        right = self.base / "right.png"
        crop_layer(self.source, LEFT, left)
        crop_layer(self.source, RIGHT, right)
        report = qm.evaluate(self.source, [
            {"name": "left", "path": str(left), "rect": wh(LEFT)},
            {"name": "right", "path": str(right), "rect": wh(RIGHT)},
        ], OBJECTS)
        left_obj = next(o for o in report["objects"] if o["name"] == "left")
        right_obj = next(o for o in report["objects"] if o["name"] == "right")
        self.assertGreater(left_obj["recall"], 0.97)
        self.assertGreater(right_obj["recall"], 0.97)
        self.assertLess(left_obj["spill"], 0.01)
        self.assertGreater(left_obj["iou"], 0.95)

    def test_spill_detected_when_layer_contains_neighbor(self):
        wide = self.base / "wide.png"
        image = Image.open(self.source).convert("RGBA")
        wide_img = image.crop((90, 90, 920, 320))  # 把右边目标一起框进来
        wide_img.save(wide)
        report = qm.evaluate(self.source, [
            {"name": "left", "path": str(wide), "rect": [90, 90, 830 - 90, 320 - 90]},
        ], [OBJECTS[0], {"name": "right", "color": ORANGE, "tolerance": 30, "box": [680, 80, 920, 320]}])
        left_obj = next(o for o in report["objects"] if o["name"] == "left")
        self.assertGreater(left_obj["spill"], 0.3)

    def test_missing_eye_drops_recall(self):
        no_eye = self.base / "noeye.png"
        crop_layer(self.source, LEFT, no_eye, include_eye=False)
        report = qm.evaluate(self.source, [
            {"name": "left", "path": str(no_eye), "rect": wh(LEFT)},
        ], OBJECTS)
        eye = next(o for o in report["objects"] if o["name"] == "eye")
        self.assertLess(eye["recall"], 0.1)

    def test_residual_detects_not_removed(self):
        clean = self.base / "base-clean.png"
        dirty = self.base / "base-dirty.png"
        make_source(clean)  # 什么都没删：目标颜色还在
        image = Image.new("RGB", (1000, 400), BG)
        image.save(dirty)   # 全部擦掉
        dirty_report = qm.residual_check(self.source, dirty, [OBJECTS[0]])
        clean_report = qm.residual_check(self.source, clean, [OBJECTS[0]])
        self.assertLess(dirty_report[0]["residual"], 0.01)
        self.assertGreater(clean_report[0]["residual"], 0.95)


class CliTest(unittest.TestCase):
    def test_cli_writes_report(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "s.png"
            make_source(source)
            layer = base / "l.png"
            crop_layer(source, LEFT, layer)
            spec = base / "spec.json"
            spec.write_text(json.dumps({"image": str(source), "objects": [OBJECTS[0]]}), encoding="utf-8")
            layers = base / "layers.json"
            layers.write_text(json.dumps([{"name": "left", "path": str(layer), "rect": wh(LEFT)}]), encoding="utf-8")
            out = base / "out.json"
            code = qm.main([str(spec), str(layers), str(out)])
            self.assertEqual(code, 0)
            report = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(report["objects"][0]["name"], "left")


if __name__ == "__main__":
    unittest.main()

class PartColorTest(unittest.TestCase):
    """零件被拆掉、又被鱼身颜色糊住时，必须判成没保留。"""

    def test_eye_painted_over_is_detected(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "s.png"
            make_source(source)
            painted = base / "painted.png"
            layer = Image.open(source).convert("RGBA").crop(LEFT)
            ImageDraw.Draw(layer).ellipse((30, 30, 60, 60), fill=ORANGE + (255,))
            layer.save(painted)
            report = qm.evaluate(source, [{"name": "left", "path": str(painted), "rect": wh(LEFT)}], OBJECTS)
            eye = next(o for o in report["objects"] if o["name"] == "eye")
            self.assertLess(eye["recall"], 0.1)
            self.assertTrue(eye["part"])
            self.assertIsNone(eye["spill"])

    def test_transparent_hole_counts_as_missing(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "s.png"
            make_source(source)
            holed = base / "holed.png"
            crop_layer(source, LEFT, holed, include_eye=False)
            report = qm.evaluate(source, [{"name": "left", "path": str(holed), "rect": wh(LEFT)}], OBJECTS)
            eye = next(o for o in report["objects"] if o["name"] == "eye")
            self.assertLess(eye["recall"], 0.1)

class PatchMetricTest(unittest.TestCase):
    """补丁检测：干净底图应接近 0，明显的矩形补丁必须被测出来。"""

    BOX = {"name": "hole", "rect": [200, 200, 200, 200]}

    def _base(self, temp: Path, patch: bool = False, delta: int = 0) -> Path:
        image = Image.new("RGB", (800, 800), (26, 24, 48))
        if patch:
            draw = ImageDraw.Draw(image)
            draw.rectangle((200, 200, 400, 400),
                           fill=(26 + delta, 24 + delta, 48 + delta))
        path = temp / ("patched.png" if patch else "clean.png")
        image.save(path)
        return path

    def test_clean_base_has_no_seam(self):
        with tempfile.TemporaryDirectory() as temp:
            base = self._base(Path(temp))
            row = qm.patch_metrics(base, [self.BOX])[0]
            self.assertLessEqual(row["step"], 2)
            self.assertLessEqual(row["boundary_step"], 2)

    def test_obvious_patch_is_detected(self):
        with tempfile.TemporaryDirectory() as temp:
            base = self._base(Path(temp), patch=True, delta=-14)
            row = qm.patch_metrics(base, [self.BOX], edge_band=3)[0]
            self.assertGreaterEqual(row["step"], 8)
            self.assertGreaterEqual(row["boundary_step"], 6)

    def test_blurred_patch_lowers_texture(self):
        with tempfile.TemporaryDirectory() as temp:
            image = Image.new("RGB", (800, 800), (26, 24, 48))
            draw = ImageDraw.Draw(image)
            for x in range(150, 450, 6):
                draw.line((x, 150, x + 3, 450), fill=(60, 70, 110))
            patch = image.copy()
            from PIL import ImageFilter as _F
            blurred = patch.crop((200, 200, 400, 400)).filter(_F.GaussianBlur(6))
            patch.paste(blurred, (200, 200))
            path = Path(temp) / "blurred.png"
            patch.save(path)
            row = qm.patch_metrics(path, [self.BOX])[0]
            self.assertIsNotNone(row["texture_ratio"])
            self.assertLess(row["texture_ratio"], 0.7)
