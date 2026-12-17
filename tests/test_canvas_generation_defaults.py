"""图片生成面板默认参数的契约测试。

用户要求：生成节点的默认参数一律跟随模型官方值，不再保留人为设定。

1. 新选模型的分辨率/比例/质量/尺寸读模型说明书里的默认值，不按「1K 更便宜」之类的偏好硬选；
2. 曾经把历史画布里的 2K 强行降成 1K 的迁移已移除，用户选过的值不再被改；
3. size 字符串模型（如 GPT Image 2.5）说明书里没有比例字段，面板不再合成比例网格与「自适应」；
4. 复用规则保留：新建节点复刻最近一次生成参数，文生图只复刻文生图、图生图只复刻图生图，
   换模型时取不到同类型记录就回到新模型的官方默认值。

前三条用 node 跑真实函数的行为断言；第四条同时锁行为与接线。
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SMART = ROOT / "static" / "js" / "smart-canvas.js"
RH_RULES = ROOT / "static" / "js" / "rh-model-names.js"


def _normalized(path):
    return path.read_text(encoding="utf-8").replace("\r\n", "\n")


def _extract(source, name):
    """按花括号配平切出一个函数（含 const 声明的同名函数亦可）。"""
    anchor = source.index("function " + name)
    depth = 0
    for index in range(anchor, len(source)):
        char = source[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return source[anchor:index + 1]
    raise AssertionError("没能切出 " + name)


def _node():
    node = shutil.which("node")
    if not node:
        raise unittest.SkipTest("找不到 node，跳过行为断言")
    return node


def _run_js(harness):
    with tempfile.TemporaryDirectory() as tmp:
        script = Path(tmp) / "check.js"
        script.write_text(harness, encoding="utf-8")
        result = subprocess.run(
            [_node(), str(script)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=dict(os.environ),
        )
    if result.returncode != 0:
        raise AssertionError(result.stderr)
    return json.loads(result.stdout)


SMART_SOURCE = _normalized(SMART)


class CapabilityDefaultTests(unittest.TestCase):
    """applyImageCapabilityDefaultsTo：换模型后参数回到官方默认值。"""

    def _harness(self, target, fields):
        body = _extract(SMART_SOURCE, "applyImageCapabilityDefaultsTo")
        stub = (
            "function videoCapabilityField(capability, ...names){"
            " return (capability.fields || []).find(f => names.includes(f.key)) || null; }\n"
            "function videoCapabilityOptions(field){ return (field && field.options) || []; }\n"
            "function imageRatioSettingValue(value){ return String(value || ''); }\n"
            "function isAdaptiveImageAspectValue(value){"
            " return ['', 'empty', 'auto', 'adaptive', 'source', 'keep_ratio'].includes(String(value || '').toLowerCase()); }\n"
            "function imageCapabilityExtraFields(capability){"
            " return (capability.fields || []).filter(f => !['aspectRatio','aspect_ratio','ratio','resolution','size','width','height','quality'].includes(f.key)); }\n"
            "function imageCapabilityTypedValue(field, value){ return value; }\n"
        )
        return stub + body + "\n" + (
            "const target = " + json.dumps(target, ensure_ascii=False) + ";\n"
            "const capability = { discovered: true, fields: " + json.dumps(fields, ensure_ascii=False) + " };\n"
            "applyImageCapabilityDefaultsTo(target, capability, 'runninghub::m');\n"
            "console.log(JSON.stringify(target));\n"
        )

    def test_ratio_and_quality_follow_declared_defaults(self):
        got = _run_js(self._harness(
            {"ratio": "16:9", "resolution": "4k", "quality": "max", "imageModelParams": {"frameCount": 9}},
            [
                {"key": "aspectRatio", "type": "LIST", "default": "1:1", "options": [{"value": "1:1"}, {"value": "16:9"}]},
                {"key": "resolution", "type": "LIST", "default": "2k", "options": [{"value": "1k"}, {"value": "2k"}]},
                {"key": "quality", "type": "LIST", "default": "high", "options": [{"value": "high"}, {"value": "max"}]},
            ],
        ))
        self.assertEqual("1:1", got["ratio"], "比例要回到说明书默认值，不能沿用上一个模型的选择")
        self.assertEqual("2k", got["resolution"], "分辨率要回到说明书默认值")
        self.assertEqual("high", got["quality"], "质量要回到说明书默认值")
        self.assertEqual({}, got["imageModelParams"], "换模型必须清掉旧模型的额外参数")

    def test_missing_default_falls_back_to_first_option(self):
        # 说明书没写默认值时：分辨率取第一个可选项；比例为非必填时上游接受“不指定”，保持方块兜底。
        got = _run_js(self._harness(
            {"ratio": "", "resolution": "", "quality": ""},
            [
                {"key": "aspectRatio", "type": "LIST", "options": [{"value": "3:2"}, {"value": "2:3"}]},
                {"key": "resolution", "type": "LIST", "options": [{"value": "4k"}, {"value": "2k"}]},
            ],
        ))
        self.assertEqual("4k", got["resolution"])
        self.assertEqual("square", got["ratio"], "可选比例为空的模型不该被迫选一个比例")
        required = _run_js(self._harness(
            {"ratio": "", "resolution": "", "quality": ""},
            [{"key": "aspectRatio", "type": "LIST", "required": True, "options": [{"value": "3:2"}, {"value": "2:3"}]}],
        ))
        self.assertEqual("3:2", required["ratio"], "必填且无默认值的比例才退回第一个选项")

    def test_no_resolution_field_clears_instead_of_inventing_one(self):
        # 旧值 2k 取自一个已有分辨率字段的模型，所以这里要先清空，模拟“刚换到没有该字段的模型”。
        got = _run_js(self._harness(
            {"ratio": "", "resolution": "", "imageCapabilitySize": ""},
            [{"key": "size", "type": "STRING", "default": "auto"}],
        ))
        self.assertEqual("", got["resolution"], "模型没有分辨率字段时不能自己造一个档位")
        self.assertEqual("auto", got["imageCapabilitySize"], "尺寸档要跟随说明书默认值")
        # 调用方（setDynamicSetting）在换模型时已把旧模型的数值清空，两者合起来才不会留下假档位。
        start = SMART_SOURCE.index("function setDynamicSetting")
        body = SMART_SOURCE[start:SMART_SOURCE.index("\nfunction ", start + 10)]
        self.assertIn("if(imageModelKey && modelChanged){", body)
        self.assertIn("settings.resolution = ''", body)


class FreshResolutionTests(unittest.TestCase):
    def test_fresh_resolution_prefers_declared_default(self):
        body = _extract(SMART_SOURCE, "smartFreshImageResolution")
        harness = (
            "function videoCapabilityField(cap, ...names){"
            " return (cap && cap.fields || []).find(f => names.includes(f.key)) || null; }\n"
            "function videoCapabilityOptions(field){ return (field && field.options) || []; }\n"
            "const caps = {\n"
            "  a: {fields:[{key:'resolution',default:'2k',options:[{value:'1k'},{value:'2k'},{value:'4k'}]}]},\n"
            "  b: {fields:[{key:'resolution',options:[{value:'4k'},{value:'2k'}]}]},\n"
            "  c: {fields:[]},\n"
            "};\n"
            "let current = null, model = '';\n"
            "function imageModelCapabilityFor(p, m){\n"
            "  if(m === 'a') return caps.a; if(m === 'b') return caps.b; return caps.c;\n"
            "}\n"
            + body + "\n"
            "console.log(JSON.stringify([\n"
            "  smartFreshImageResolution({provider_id:'p', model:'a'}),\n"
            "  smartFreshImageResolution({provider_id:'p', model:'b'}),\n"
            "  smartFreshImageResolution({provider_id:'p', model:'c'}),\n"
            "]));\n"
        )
        got = _run_js(harness)
        self.assertEqual(["2k", "4k", "1k"], got, "有默认值用默认值，没有就用第一个选项，都拿不到才暂留 1k")


class RemovedOverridesTests(unittest.TestCase):
    def test_forced_1k_migration_is_gone(self):
        self.assertNotIn("migrateStoredImageResolutionDefault", SMART_SOURCE, "强行把历史 2K 降成 1K 的迁移必须移除")
        self.assertNotIn("resolutionDefaultMigrated", SMART_SOURCE)

    def test_gpt_auto_size_shortcut_is_gone(self):
        start = SMART_SOURCE.index("function defaultSmartApiResolution")
        body = SMART_SOURCE[start:SMART_SOURCE.index("\n}", start)]
        self.assertNotIn("isGptImageAutoSizeModel", body, "默认分辨率不再按模型名硬编码 2K")

    def test_size_string_models_render_no_synthetic_ratio(self):
        self.assertNotIn("smart.ratioAuto", SMART_SOURCE, "size 字符串模型不再渲染合成的「自适应」")
        start = SMART_SOURCE.index("function renderFlatCapabilitySections")
        body = SMART_SOURCE[start:SMART_SOURCE.index("\nfunction ", start + 10)]
        synth = body.index("if(synth.synthesized){")
        self.assertNotIn("data-smart-param=\"ratio\"", body[synth:synth + 400], "合成分支里不能再渲染比例按钮")
        self.assertNotIn("data-smart-param=\"resolution\"", body[synth:synth + 400])


class CustomPixelSizeTests(unittest.TestCase):
    def test_flat_panel_has_no_fake_resolution_option_and_exposes_size_input(self):
        body = _extract(SMART_SOURCE, "renderFlatCapabilitySections")
        self.assertNotIn(
            "options.unshift({value:'', label:tr('smart.customSize')})",
            body,
            "分辨率不能再塞一个不对应 size 的假「自定义尺寸」档位",
        )
        self.assertIn('data-param="customPixelWidth"', body, "自由 size 字段要有独立的宽高输入框")
        self.assertIn('data-param="customPixelHeight"', body, "自由 size 字段要有独立的宽高输入框")
        self.assertIn('<span class="inline-divider">x</span>', body, "宽高之间用乘号相连")

    def test_set_dynamic_setting_marks_explicit_pixels_and_clears_on_preset(self):
        start = SMART_SOURCE.index("function setDynamicSetting")
        body = SMART_SOURCE[start:SMART_SOURCE.index("\nfunction ", start + 10)]
        self.assertIn("if(key === 'customSize' || key === 'customPixelWidth' || key === 'customPixelHeight'){", body)
        self.assertIn("'__custom_dimensions__'", body)
        self.assertIn(
            "if(key === 'resolution' && String(value || '') !== '__custom_dimensions__') restoreCustomPixelContext();",
            body,
            "改回分辨率档位时必须清掉自定义像素",
        )

    def test_run_api_generation_submits_typed_pixels(self):
        start = SMART_SOURCE.index("async function runApiGeneration")
        body = SMART_SOURCE[start:SMART_SOURCE.index("\nasync function ", start + 10)]
        self.assertIn("hasCustomPixels ? customPixels : ''", body)
        self.assertIn("resolution:(hasCustomPixels", body)

    def test_size_string_models_render_adaptive_resolution(self):
        # RunningHub 官方注册表：2.6 的 size 默认 auto，官方画布显示为「分辨率：自适应」。
        body = _extract(SMART_SOURCE, "renderFlatCapabilitySections")
        self.assertIn("tr('smart.sizeAdaptive')", body)
        self.assertIn("data-smart-param=\"imageCapabilitySize\" data-smart-value=", body)

    def test_clearing_custom_size_restores_previous_tiers(self):
        start = SMART_SOURCE.index("function setDynamicSetting")
        body = SMART_SOURCE[start:SMART_SOURCE.index("\nfunction ", start + 10)]
        self.assertIn("settings.customSizeBefore", body)
        self.assertIn("settings.resolutionBeforeCustom", body)
        self.assertIn("if(key === 'imageCapabilitySize') restoreCustomPixelContext()", body)
        self.assertIn("if(key === 'customPixelWidth' || key === 'customPixelHeight')", body)
        self.assertIn("settings.customSize = w && h ? `${w}x${h}` : ''", body)


class AdaptiveRatioTests(unittest.TestCase):
    def test_adaptive_ratio_becomes_empty_request_value(self):
        # 面板里的「自适应」必须真的让请求不发送 aspectRatio，而不是只改显示。
        body = _extract(SMART_SOURCE, "imageAspectValueForRun")
        harness = (
            "function isAdaptiveImageAspectValue(value){"
            " return ['', 'empty', 'auto', 'adaptive', 'source', 'keep_ratio'].includes(String(value || '').trim().toLowerCase()); }\n"
            + body + "\n"
            "console.log(JSON.stringify([\n"
            "  imageAspectValueForRun({ratio:'auto'}),\n"
            "  imageAspectValueForRun({ratio:'wide'}),\n"
            "  imageAspectValueForRun({ratio:'custom', customRatio:'4:3'}),\n"
            "]));\n"
        )
        self.assertEqual(["", "16:9", "4:3"], _run_js(harness))


class ReuseRuleTests(unittest.TestCase):
    """保留的设定：复刻最近一次生成参数，文生图/图生图分开，换模型回归官方默认。"""

    def test_rh_image_input_mode_ignores_display_name(self):
        names = subprocess.run(
            [_node(), "-e",
             "const n=require(" + json.dumps(str(RH_RULES).replace("\\", "\\\\")) + ");"
             "const out=["
             "['nano-banana-pro/text-to-image-official-stable',{}],"
             "['nano-banana-pro/edit-official-stable',{}],"
             "['nano banana 3/image edit/stable-token',{}],"
             "['krea-v3/edit',{}],"
             "['nano-banana-pro/text-to-image-official-stable',{'nano-banana-pro/text-to-image-official-stable':'全能图片PRO-图生图-官方稳定版'}],"
             "].map(([id,custom])=>n.imageInputMode(n.display(id,custom)));"
             "console.log(JSON.stringify(out));"],
            capture_output=True, text=True, encoding="utf-8", env=dict(os.environ),
        )
        self.assertEqual(0, names.returncode, names.stderr)
        got = json.loads(names.stdout)
        self.assertEqual(
            ["text", "reference", "reference", "reference", "text"], got,
            "生成方式只认模型 ID：显示名被写成另一种任务也不能影响复用规则",
        )

    def test_mode_key_splits_text_and_reference_for_rh(self):
        body = _extract(SMART_SOURCE, "recentSmartSettingsModeKey")
        self.assertIn("smartImageInputMode", body, "键里必须带上生成方式")

    def test_switching_model_reapplies_same_kind_recent(self):
        start = SMART_SOURCE.index("function setDynamicSetting")
        body = SMART_SOURCE[start:SMART_SOURCE.index("\nfunction ", start + 10)]
        block = body[body.index("if(imageModelKey && modelChanged){"):]
        self.assertIn("applyRecentSmartSettingsForCurrentMode(pending)", block, "换模型要先取同类型最近参数")
        self.assertIn("settings.imageModelParams = {}", block, "换模型必须清掉旧模型的额外参数")
        # 点选同一行（想换同组另一档）不能被复用步骤覆盖回旧值，否则表现为「点了没反应」。
        self.assertIn("String(value || '') !== String(settings.model || '')", body)


if __name__ == "__main__":
    unittest.main()
