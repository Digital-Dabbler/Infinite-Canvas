"""画布级「最近一次生成参数」记忆的落盘契约。

用户的要求：新建节点复刻最后一次生成使用的模型与参数（文生图只复刻文生图）。
这份记忆原来只存在浏览器内存里，刷新或重开画布就丢了，新节点会退回默认模型，
所以必须随画布落盘。这里锁定三件事：

1. 服务端 canvas_fields 操作接受并原样保存 generationSettingsMemory；
2. 旧版本遗留的臃肿条目（整份 runSettings）会被裁到当前需要的键，异常数据不报错；
3. 前端保存时会把它算进画布差异，并在加载时兜底初始化。
"""

import ast
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAIN = (ROOT / "main.py").read_text(encoding="utf-8")
SMART = (ROOT / "static" / "js" / "smart-canvas.js").read_text(encoding="utf-8").replace("\r\n", "\n")


def _extract(source, name):
    anchor = source.index("def " + name)
    start = source.index('"""', anchor)
    end = source.index('"""', start + 3) + 3
    block_end = source.index("\ndef ", end)
    return source[anchor:block_end]


class CanvasFieldsWhitelistTests(unittest.TestCase):
    def setUp(self):
        body = _extract(MAIN, "apply_canvas_node_operation")
        match = re.search(r'elif kind == "canvas_fields":(.*?)elif kind in \{', body, re.S)
        self.assertIsNotNone(match, "没找到 canvas_fields 分支")
        self.branch = match.group(1)

    def test_generation_settings_memory_is_accepted(self):
        self.assertIn('"generationSettingsMemory"', self.branch, "记忆字段必须在白名单里，否则保存时被丢掉")

    def test_memory_is_normalized_before_saving(self):
        self.assertIn("normalize_canvas_generation_settings_memory", self.branch)

    def test_load_initialises_missing_memory(self):
        self.assertIn("emptyCanvasGenerationSettingsMemory()", SMART)


class MemoryNormalizeTests(unittest.TestCase):
    def _run(self, value):
        source = _extract(MAIN, "normalize_canvas_generation_settings_memory")
        namespace = {"CANVAS_GENERATION_SETTINGS_MEMORY_VERSION": 1}
        exec(compile(source, "<mem>", "exec"), namespace)
        return namespace["normalize_canvas_generation_settings_memory"](value)

    def test_trims_legacy_bloat_and_keeps_current_keys(self):
        got = self._run({
            "version": 1,
            "contexts": {
                "api:image::text": {
                    "engine": "api", "apiKind": "image", "provider_id": "runninghub",
                    "model": "gpt-image-2.0/text-to-image-channel-low-price",
                    "ratio": "4:5", "resolution": "1k", "quality": "medium",
                    "imageModelParams": {"outputFormat": "jpeg"},
                    # 旧版本多存的历史/临时字段，应被裁掉
                    "msCustomModel": "", "videoTempShLinks": [], "promptH": 124,
                },
            },
        })
        self.assertEqual(1, got["version"])
        item = got["contexts"]["api:image::text"]
        self.assertEqual("gpt-image-2.0/text-to-image-channel-low-price", item["model"])
        self.assertEqual("4:5", item["ratio"])
        self.assertEqual("1k", item["resolution"])
        self.assertEqual({"outputFormat": "jpeg"}, item["imageModelParams"])
        for dropped in ("msCustomModel", "videoTempShLinks", "promptH"):
            self.assertNotIn(dropped, item)

    def test_bad_shape_never_raises(self):
        for bad in (None, [], "x", 42):
            with self.subTest(bad=bad):
                got = self._run(bad)
                self.assertEqual({"version": 1, "contexts": {}}, got)

    def test_contexts_with_bad_entries_are_dropped(self):
        got = self._run({"version": 1, "contexts": {"a": "not-a-dict", "b": {}}})
        self.assertEqual({}, got["contexts"])


class FrontendSaveTests(unittest.TestCase):
    def test_memory_travels_with_canvas_diff(self):
        start = SMART.index("async function saveCanvasOperations")
        body = SMART[start:SMART.index("\nasync function ", start + 10)]
        self.assertIn("storageCanvas.generationSettingsMemory", body, "保存时要按差异提交记忆")
        self.assertIn("canvas_fields", body)

    def test_save_writes_live_memory_into_canvas(self):
        start = SMART.index("async function saveCanvas(")
        body = SMART[start:SMART.index("\nasync function ", start + 10)]
        self.assertIn("canvas.generationSettingsMemory = canvasGenerationSettingsMemorySnapshot()", body)

    def test_restoring_memory_marks_canvas_dirty(self):
        start = SMART.index("function restoreSmartGenerationSettingsMemory")
        body = SMART[start:SMART.index("\nfunction ", start + 10)]
        self.assertIn("rememberCanvasSettingsAfterMemoryRestore()", body, "恢复记忆后要继续保存，否则快照会覆盖记忆")


if __name__ == "__main__":
    unittest.main()
