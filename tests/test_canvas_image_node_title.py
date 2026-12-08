"""图片生成节点标题契约测试。

标题不再固定成「图片生成」，而是跟随当前显示的那张图：

- 上传 / 素材图用图片名（去掉扩展名）；
- 模型生成的图名字是 online_xxx 这类系统名，换成人能读的「生成时间 · 第几张」；
- 没有图时仍回落到「图片生成」。

这里把真实函数从 smart-canvas.js 里切出来，用 node 跑行为断言，避免只测字符串。
"""

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "static" / "js" / "smart-canvas.js"


def _extract_rule_functions():
    """切出 SYSTEM_IMAGE_NAME_RE / imageBatchTimeLabel / imageNodeTitleLabel 三段。"""
    source = SCRIPT.read_text(encoding="utf-8")
    start = source.index("const SYSTEM_IMAGE_NAME_RE")
    anchor = source.index("function imageNodeTitleLabel", start)
    end = source.index("\n}\n", anchor) + 3
    return source[start:end]


class ImageNodeTitleRuleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = SCRIPT.read_text(encoding="utf-8")

    def _run_cases(self, cases):
        node = shutil.which("node")
        if not node:
            self.skipTest("找不到 node，跳过行为断言")
        harness = _extract_rule_functions() + "\n" + (
            "const cases = " + json.dumps(cases, ensure_ascii=False) + ";\n"
            "console.log(JSON.stringify(cases.map(c => imageNodeTitleLabel(c.node))));\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "title-check.js"
            script.write_text(harness, encoding="utf-8")
            env = dict(os.environ, TZ="UTC")
            result = subprocess.run(
                [node, str(script)], capture_output=True, text=True, encoding="utf-8", env=env
            )
        self.assertEqual(0, result.returncode, result.stderr)
        return json.loads(result.stdout)

    def test_uploaded_image_uses_its_own_name(self):
        got = self._run_cases([
            {"node": {"activeImageIndex": 0, "images": [{"name": "海边日落.png", "url": "/assets/a/海边日落.png"}]}},
        ])
        self.assertEqual(["海边日落"], got)

    def test_generated_image_uses_time_and_position(self):
        stamp = 1791565746661
        got = self._run_cases([
            {"node": {"activeImageIndex": 0, "images": [
                {"name": "online_45bf4a72c1.png", "url": "/assets/output/online_45bf4a72c1.png", "canvasBatchStartedAt": stamp},
            ]}},
            {"node": {"activeImageIndex": 1, "images": [
                {"name": "online_aaaaaaaaaa.png", "canvasBatchStartedAt": stamp},
                {"name": "online_bbbbbbbbbb.png", "canvasBatchStartedAt": stamp},
                {"name": "online_cccccccccc.png", "canvasBatchStartedAt": stamp},
            ]}},
        ])
        self.assertRegex(got[0], r"^\d{2}:\d{2}$", "单张生成图应显示生成时间")
        self.assertRegex(got[1], r"^\d{2}:\d{2} · 2/3$", "多张时应带上第几张")
        self.assertEqual(got[0], got[1].split(" · ")[0], "同一批图应共用同一个时间")

    def test_camera_like_names_are_not_mistaken_for_system_names(self):
        got = self._run_cases([
            {"node": {"activeImageIndex": 0, "images": [{"name": "IMG_2041.JPG", "url": "/assets/a/IMG_2041.JPG"}]}},
        ])
        self.assertEqual(["IMG_2041"], got)

    def test_hash_only_name_falls_back_to_time(self):
        got = self._run_cases([
            {"node": {"activeImageIndex": 0, "images": [
                {"url": "/assets/output/9f8e7d6c5b4a3210.png", "canvasBatchStartedAt": 1791565746661},
            ]}},
        ])
        self.assertRegex(got[0], r"^\d{2}:\d{2}$")

    def test_empty_node_keeps_the_old_label(self):
        got = self._run_cases([
            {"node": {"activeImageIndex": 0, "images": []}},
        ])
        self.assertEqual(["图片生成"], got)

    def test_active_index_is_clamped(self):
        got = self._run_cases([
            {"node": {"activeImageIndex": 9, "images": [{"name": "a.png"}, {"name": "b.png"}]}},
        ])
        self.assertEqual(["b"], got)


class ImageNodeTitleWiringTests(unittest.TestCase):
    """派生标题必须真的接到渲染与各条任务回写路径上。"""

    @classmethod
    def setUpClass(cls):
        cls.source = SCRIPT.read_text(encoding="utf-8")

    def test_render_refreshes_title_from_active_image(self):
        self.assertIn("if(isSmartImageGenerationNode(node) && imgs.length) node.title = imageNodeTitleLabel(node);", self.source)
        self.assertIn("isSmartImageGenerationNode(node) ? (node.title || '图片生成')", self.source)

    def test_generation_paths_no_longer_reset_to_constant(self):
        self.assertNotIn(
            "node.title = isSmartVideoGenerationNode(node) ? '视频生成' : '图片生成';",
            self.source,
            "生成完成后把标题写死会盖掉图片名",
        )
        self.assertGreaterEqual(self.source.count("imageNodeTitleLabel("), 6, "标题赋值点没有全部接上派生逻辑")

    def test_creation_of_empty_node_still_defaults_to_generation_label(self):
        self.assertIn("title:isVideo ? '视频生成' : '图片生成', images:[], activeImageIndex:0", self.source)


if __name__ == "__main__":
    unittest.main()