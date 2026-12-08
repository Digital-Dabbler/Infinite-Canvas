"""图片生成面板分辨率默认值的契约测试。

用户要求默认从 2K 改成 1K。改动包含两部分：

1. 新画布 / 新面板默认 1K（settings 初始值、smartFreshImageResolution 优先 1K）；
2. 已经存成 2K 的旧画布和浏览器最近设置，在第一次打开时降一次到 1K，
   并在画布设置里留标记，之后用户主动选 2K 不会被再改回来。

第 2 点最容易写成「每次加载都降」，所以把真实函数从 smart-canvas.js 里切出来，
用 node 跑行为断言，而不是只核对字符串。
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
MIGRATION_NAME = "migrateStoredImageResolutionDefault"


def _normalized_source():
    return SCRIPT.read_text(encoding="utf-8").replace("\r\n", "\n")


def _extract_migration_function():
    """切出 migrateStoredImageResolutionDefault 整个函数体（按花括号配平）。"""
    source = _normalized_source()
    anchor = source.index("function " + MIGRATION_NAME)
    depth = 0
    for index in range(anchor, len(source)):
        char = source[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return source[anchor:index + 1]
    raise AssertionError("没能切出 " + MIGRATION_NAME)


class ResolutionDefaultMigrationTests(unittest.TestCase):
    def _run(self, scenarios):
        node = shutil.which("node")
        if not node:
            self.skipTest("找不到 node，跳过行为断言")
        prelude = (
            "var canvas = null;\n"
            "var settings = {};\n"
            "var canvasDefaultSmartSettings = {};\n"
            "var recentSmartSettingsByMode = {};\n"
            "var savedRecent = 0;\n"
            "function saveRecentSmartSettings(){ savedRecent += 1; }\n"
        )
        harness = prelude + _extract_migration_function() + "\n" + (
            "const scenarios = " + json.dumps(scenarios, ensure_ascii=False) + ";\n"
            "function clone(v){ return v == null ? v : JSON.parse(JSON.stringify(v)); }\n"
            "const out = scenarios.map(s => {\n"
            "  canvas = s.canvas ? clone(s.canvas) : null;\n"
            "  settings = clone(s.settings || {});\n"
            "  canvasDefaultSmartSettings = clone(s.defaultSettings || {});\n"
            "  recentSmartSettingsByMode = clone(s.recent || {});\n"
            "  savedRecent = 0;\n"
            "  const changed = " + MIGRATION_NAME + "();\n"
            "  return {\n"
            "    changed,\n"
            "    savedRecent,\n"
            "    stored: canvas && canvas.settings,\n"
            "    settings,\n"
            "    defaultSettings: canvasDefaultSmartSettings,\n"
            "    recent: recentSmartSettingsByMode,\n"
            "  };\n"
            "});\n"
            "console.log(JSON.stringify(out));\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "resolution-check.js"
            script.write_text(harness, encoding="utf-8")
            result = subprocess.run(
                [node, str(script)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=dict(os.environ),
            )
        self.assertEqual(0, result.returncode, result.stderr)
        return json.loads(result.stdout)

    def test_legacy_canvas_is_downgraded_once_and_marked(self):
        got = self._run([{
            "canvas": {"settings": {"resolution": "2k"}},
            "settings": {"resolution": "1k"},
            "defaultSettings": {"resolution": "1k"},
        }])[0]
        self.assertTrue(got["changed"], "第一次打开旧画布应执行降级")
        self.assertEqual("1k", got["stored"]["resolution"])
        self.assertTrue(got["stored"]["resolutionDefaultMigrated"], "画布上要留迁移标记")
        self.assertTrue(
            got["defaultSettings"]["resolutionDefaultMigrated"],
            "标记还要写进会被保存的设置副本，否则下次又降一次",
        )
        self.assertEqual("1k", got["settings"]["resolution"])

    def test_user_choice_survives_after_migration(self):
        got = self._run([
            {"canvas": {"settings": {"resolution": "2k"}}},
            {"canvas": {"settings": {"resolution": "2k", "resolutionDefaultMigrated": True}}},
        ])
        self.assertTrue(got[0]["changed"])
        self.assertFalse(got[1]["changed"], "已经迁移过的画布不能再降级")
        self.assertEqual("2k", got[1]["stored"]["resolution"], "用户主动选的 2K 必须保留")

    def test_recent_settings_cache_is_migrated_too(self):
        got = self._run([{
            "canvas": {"settings": {"resolution": "2k"}},
            "recent": {
                "image:runninghub:model-a": {"resolution": "2k"},
                "image:runninghub:model-b": {"resolution": "1k"},
            },
        }])[0]
        self.assertEqual("1k", got["recent"]["image:runninghub:model-a"]["resolution"])
        self.assertEqual("1k", got["recent"]["image:runninghub:model-b"]["resolution"], "已是 1k 的不变")
        self.assertEqual(1, got["savedRecent"], "改过最近设置要写回 localStorage")

    def test_canvas_without_legacy_value_is_left_alone(self):
        got = self._run([{
            "canvas": {"settings": {"resolution": "1k"}},
            "recent": {"image:runninghub:model-a": {"resolution": "4k"}},
        }])[0]
        self.assertFalse(got["changed"])
        self.assertEqual(0, got["savedRecent"])
        self.assertEqual("4k", got["recent"]["image:runninghub:model-a"]["resolution"])

    def test_missing_settings_does_not_throw(self):
        got = self._run([{"canvas": {}}, {"canvas": None}])
        self.assertEqual([False, False], [row["changed"] for row in got])


class ResolutionDefaultSourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = _normalized_source()

    def test_settings_default_is_one_k(self):
        match = re.search(r"let settings = \{[^}]*?resolution:\s*'([^']+)'", self.source, re.S)
        self.assertIsNotNone(match, "没找到 settings 初始块")
        self.assertEqual("1k", match.group(1))

    def test_fresh_panel_prefers_one_k_over_two_k(self):
        start = self.source.index("function smartFreshImageResolution")
        end = self.source.index("\n}", start)
        body = self.source[start:end]
        one = body.find("'1k'")
        two = body.find("'2k'")
        self.assertNotEqual(-1, one, "应显式寻找 1k 选项")
        self.assertNotEqual(-1, two, "仍需在只有 2k 的模型上回退")
        self.assertLess(one, two, "1k 的优先级必须高于 2k 回退")

    def test_gpt_auto_size_models_keep_two_k(self):
        start = self.source.index("function defaultSmartApiResolution")
        body = self.source[start:self.source.index("\n}", start)]
        self.assertIn("isGptImageAutoSizeModel", body)
        self.assertIn("'2k'", body, "GPT Image 自动尺寸模型不支持 1K，必须保持 2K")

    def test_migration_runs_once_per_canvas_during_load(self):
        call = "if(" + MIGRATION_NAME + "()) scheduleSave();"
        self.assertIn(call, self.source)
        call_index = self.source.index(call)
        load_index = self.source.rindex("loadRecentSmartSettings();", 0, call_index)
        self.assertLess(load_index, call_index, "迁移要在最近设置加载之后执行")
        function = _extract_migration_function()
        self.assertIn("resolutionDefaultMigrated = true", function, "标记必须写在迁移函数里")
        self.assertIn("=== true) return false", function, "已迁移的画布要直接跳过")


if __name__ == "__main__":
    unittest.main()