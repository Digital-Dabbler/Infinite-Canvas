"""扩图浮窗的编辑目标不变量：改数值框 / 改比例后，cropState 必须仍然带着 nodeId 与 imageIndex。

回归背景（2026-11-20）：手填四边外补或选择固定比例时，applyOutpaintPadInputs /
applyOutpaintRatioPreset 曾整体重建 cropState 且只写 x/y/w/h，丢掉 nodeId/imageIndex。
画面上的扩图框看着一切正常，但 currentEditImage() 找不到节点，点「运行扩图」时
runImageOutpaint 在守卫处静默 return，表现为按钮完全没反应；只拖把手时只改字段、
不重建对象，因此拖拽路径一直正常。
"""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS_SOURCE = (ROOT / "static" / "js" / "smart-canvas.js").read_text(encoding="utf-8")


def extract_js_function(source: str, name: str) -> str:
    start = source.index(f"function {name}(")
    depth = 0
    j = source.index("{", start)
    while True:
        char = source[j]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                break
        j += 1
    return source[start:j + 1]


class CanvasOutpaintEditorTargetTests(unittest.TestCase):
    def run_editor(self, calls: list) -> dict:
        """在 node 里用最小桩跑真实的数值编辑函数，返回调用前后的 cropState。"""
        js = "\n".join([
            "var imageEditMode = 'outpaint';",
            "var outpaintUnit = 'pixel';",
            "var outpaintRatioPreset = 'free';",
            "var OUTPAINT_RATIO_PRESETS = {'1:1':[1,1],'3:2':[3,2]};",
            "var cropState = {nodeId:'node-1', imageIndex:2, x:0, y:0, w:900, h:600};",
            "var document = {getElementById: id => (id === 'cropImage'"
            " ? {naturalWidth:1600, naturalHeight:1200} : {value:'20'})};",
            "var cropBounds = () => ({w:900, h:600});",
            "var outpaintDisplayScale = () => ({x:2, y:2});",
            "var outpaintPadsNatural = () => ({left:0, right:0, top:0, bottom:0});",
            "var clampOutpaint = () => {};",
            "var renderCropBox = () => {};",
            "const snapshots = {before: {...cropState}};",
            extract_js_function(JS_SOURCE, "outpaintPadInputNatural"),
            extract_js_function(JS_SOURCE, "outpaintNearest"),
            extract_js_function(JS_SOURCE, "outpaintRatioPadInputPads"),
            extract_js_function(JS_SOURCE, "applyOutpaintPadInputs"),
            extract_js_function(JS_SOURCE, "applyOutpaintRatioPreset"),
        ] + [
            "snapshots[" + json.dumps(name) + "] = (() => { " + code + " return {...cropState}; })();"
            for name, code in calls
        ] + [
            "require('fs').writeFileSync(process.argv[2], JSON.stringify(snapshots));",
        ])
        with tempfile.TemporaryDirectory() as tmp:
            js_path = Path(tmp) / "outpaint-target.js"
            out_path = Path(tmp) / "out.json"
            js_path.write_text(js, encoding="utf-8")
            subprocess.run(["node", str(js_path), str(out_path)], check=True)
            return json.loads(out_path.read_text(encoding="utf-8"))

    def test_pad_input_keeps_editor_target(self):
        snapshots = self.run_editor([("afterPadInput", "applyOutpaintPadInputs('left');")])
        before = snapshots["before"]
        after = snapshots["afterPadInput"]
        self.assertEqual(before["nodeId"], "node-1")
        self.assertEqual(after["nodeId"], before["nodeId"], "改四边数值后 nodeId 丢失 → 运行扩图静默失效")
        self.assertEqual(after["imageIndex"], before["imageIndex"], "改四边数值后 imageIndex 丢失")
        # 几何仍必须按输入更新（pixel 单位、显示缩放 2 倍 → 900 + 2*20/2 = 920）。
        self.assertEqual(after["w"], 920)
        self.assertEqual(after["h"], 620)
        self.assertEqual(after["x"], 10)
        self.assertEqual(after["y"], 10)

    def test_ratio_preset_keeps_editor_target(self):
        snapshots = self.run_editor([("afterRatio", "applyOutpaintRatioPreset('1:1');")])
        before = snapshots["before"]
        after = snapshots["afterRatio"]
        self.assertEqual(after["nodeId"], before["nodeId"], "改比例后 nodeId 丢失 → 运行扩图静默失效")
        self.assertEqual(after["imageIndex"], before["imageIndex"], "改比例后 imageIndex 丢失")
        # 1600x1200 补成 1:1 → 1600x1600，宽度不变、上下各补 200；显示缩放 2 倍。
        self.assertEqual(after["w"], 900)
        self.assertEqual(after["h"], 600 + 400 / 2)

    def test_pad_input_then_ratio_preset_keeps_target(self):
        snapshots = self.run_editor([
            ("afterPadInput", "applyOutpaintPadInputs('right');"),
            ("afterRatio", "applyOutpaintRatioPreset('3:2');"),
        ])
        self.assertEqual(snapshots["afterPadInput"]["nodeId"], "node-1")
        self.assertEqual(snapshots["afterRatio"]["nodeId"], "node-1")
        self.assertEqual(snapshots["afterRatio"]["imageIndex"], 2)

    def test_run_outpaint_warns_when_editor_target_is_missing(self):
        source = extract_js_function(JS_SOURCE, "runImageOutpaint")
        self.assertIn("console.warn('[outpaint] 缺少编辑目标", source)
        self.assertLess(source.index("if(!node || !image)"), source.index("if(!img?.naturalWidth"))


if __name__ == "__main__":
    unittest.main()