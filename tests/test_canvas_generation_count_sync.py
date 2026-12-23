"""生成数量（张数）与估价、提交的一致性契约。

现象一：新建节点时底栏「生成数量」显示 1 张，估价却按 2 张报价（0.07 而不是 0.035）；
点 2 仍然不变，点 3 才变成 3 张的价，点回 1 才对上。

根因：底栏数字读内存里的 settings，估价（runningHubRunPriceSpec）和真正提交
（runApiGeneration）读节点自己保存的 runSettings——两套状态没有同步，谁也不是唯一真相。

现象二（同一结构的另一面）：界面显示 2 张，实际只提交并产出一张、日志只有一条。
服务端每张图一个任务、一条日志，所以「1 张结果 + 1 条历史」意味着提交时就是 1 张，
也就是界面显示和节点参数不一致。

本测试锁定修复后的五条不变量：

1. 张数只有一个真相源：smartSettingsForNode 只认节点自己保存的 count，缺省 1 张；
2. 新建节点不继承「最近一次生成」记忆里的张数，恒为 1；
3. 换平台/换模型复刻参数时，不再把记忆里的 count 带回来；
4. 底栏显示与隐藏都从同一来源推导，切换/新建节点后强制回显；
5. RunningHub 应用/工作流不参与张数，控件隐藏；老画布把标准模型存成
   engine='runninghub' 时，估价仍要把张数交给后端。
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SMART = (ROOT / "static" / "js" / "smart-canvas.js").read_text(encoding="utf-8").replace("\r\n", "\n")


def _function_body(name):
    # 顶层函数按「下一个行首 function」截断：源码里有模板字符串与花括号字面量，数括号不可靠。
    start = SMART.index("function " + name)
    end = SMART.find("\nfunction ", start + 10)
    return SMART[start:end if end != -1 else len(SMART)]


def _extract_balanced(name):
    """按花括号配平切出函数体（仅用于不含字符串内花括号的纯函数）。"""
    anchor = SMART.index("function " + name)
    depth = 0
    for index in range(anchor, len(SMART)):
        char = SMART[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return SMART[anchor:index + 1]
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


class SingleSourceOfTruthTests(unittest.TestCase):
    def test_node_settings_decide_the_count(self):
        body = _function_body("smartSettingsForNode")
        self.assertIn(
            "base.count = Math.max(1, Math.min(8, Number(nodeSettings.count) || 1));",
            body,
            "张数只能来自节点自己保存的参数，不能顺手读画布默认或最近记忆",
        )

    def test_count_behaviour(self):
        body = _extract_balanced("smartSettingsForNode")
        harness = (
            "function cloneSmartSettings(source={}){ return JSON.parse(JSON.stringify(source || {})); }\n"
            "function recentSmartSettingsForMode(){ return {count:2, model:'recent'}; }\n"
            "function normalizeSmartVideoModeSettings(target){ return target; }\n"
            "var canvasDefaultSmartSettings = {count:3, model:'canvas'};\n"
            "var initialSmartSettings = {count:1};\n"
            + body + "\n"
            "console.log(JSON.stringify([\n"
            "  smartSettingsForNode({runSettings:{apiKind:'image', model:'m', count:5}}).count,\n"
            "  smartSettingsForNode({runSettings:{apiKind:'image', model:'m'}}).count,\n"
            "  smartSettingsForNode({runSettings:{}}).count,\n"
            "  smartSettingsForNode(null).count,\n"
            "  smartSettingsForNode({runSettings:{count:99}}).count,\n"
            "]));\n"
        )
        self.assertEqual(
            [5, 1, 1, 1, 8],
            _run_js(harness),
            "节点没写过张数时必须按 1 张，画布默认 3 张/记忆 2 张都不许顶上来；上限仍是 8",
        )

    def test_explicit_node_count_survives_recall(self):
        body = _function_body("smartSettingsForNode")
        # nodeSettings 仍然参与合并（模型/尺寸等要复刻），只是 count 被单独收敛。
        self.assertIn("...nodeSettings", body)


class NewNodeStartsAtOneTests(unittest.TestCase):
    def test_new_node_does_not_inherit_count(self):
        body = _function_body("createMediaGenerationNode")
        self.assertIn("node.runSettings.count = 1;", body, "新建节点一律 1 张起步")

    def test_new_node_still_reuses_model_params(self):
        body = _function_body("createMediaGenerationNode")
        self.assertIn("recentSmartSettingsForMode(recallKey)", body, "除张数外的参数仍按最近一次生成复刻")


class RecallDoesNotLeakCountTests(unittest.TestCase):
    def test_platform_or_model_switch_keeps_current_count(self):
        body = _function_body("applyRecentSmartSettingsForCurrentMode")
        self.assertIn("delete recalled.count;", body, "换平台/换模型不能把记忆里的张数带回来")

    def test_recall_still_keeps_platform_model(self):
        body = _function_body("applyRecentSmartSettingsForCurrentMode")
        for field in ("recalled.engine", "recalled.provider_id", "recalled.model"):
            self.assertIn("delete " + field + ";", body)


class ComposerToolbarTests(unittest.TestCase):
    def _toolbar_harness(self):
        # 函数之间用换行拼接：截取时会带上相邻函数的行注释，直接相连会把下一个 function 注释掉。
        functions = "\n".join(
            _function_body(name)
            for name in (
                "composerEffectiveSettings",
                "composerRunCount",
                "composerCountApplies",
                "renderComposerToolbar",
            )
        )
        return (
            "let nodeSettings = {engine:'api', apiKind:'image', provider_id:'runninghub', count:2};\n"
            "let settings = {engine:'api', apiKind:'image', provider_id:'runninghub', count:1};\n"
            "function activeComposerNode(){ return {id:'n1'}; }\n"
            "function smartSettingsForNode(){ return {...nodeSettings}; }\n"
            "function runningHubSelectedModel(){ return nodeSettings.rhCapability === 'model' ? 'rh-model' : ''; }\n"
            "const cache = {\n"
            "  composerCountValue: {textContent:''},\n"
            "  composerCountControl: {style:{}, classes:new Set(['pinned']), classList:{remove(...names){ names.forEach(n => cache.composerCountControl.classes.delete(n)); }}},\n"
            "};\n"
            "globalThis.document = {\n"
            "  getElementById: id => cache[id] || null,\n"
            "  querySelectorAll: () => [],\n"
            "};\n"
            + functions + "\n"
            "function snap(){ return {value:cache.composerCountValue.textContent, display:cache.composerCountControl.style.display || '', pinned:cache.composerCountControl.classes.has('pinned')}; }\n"
            "renderComposerToolbar();\n"
            "const shown = snap();\n"
            "nodeSettings = {engine:'runninghub', rhCapability:'app'};\n"
            "renderComposerToolbar();\n"
            "const appMode = snap();\n"
            "nodeSettings = {engine:'runninghub', rhCapability:'model'};\n"
            "renderComposerToolbar();\n"
            "const modelMode = snap();\n"
            "console.log(JSON.stringify({shown, appMode, modelMode, settingsCount:settings.count}));\n"
        )

    def test_display_follows_the_node_not_the_memory(self):
        got = _run_js(self._toolbar_harness())
        self.assertEqual(
            "2", got["shown"]["value"],
            "节点上是 2 张、内存里还是 1 张时，底栏必须显示 2（否则就是用户看到的『显示 1 张、按 2 张报价』）",
        )
        self.assertEqual(1, got["settingsCount"], "显示只读不写：渲染不应改动内存设置")

    def test_hiding_toggles_with_capability(self):
        got = _run_js(self._toolbar_harness())
        self.assertEqual("none", got["appMode"]["display"], "应用/工作流的张数不生效，控件要隐藏")
        self.assertFalse(got["appMode"]["pinned"], "隐藏时顺手收起被钉住的弹层")
        self.assertEqual("", got["modelMode"]["display"], "回到标准模型要重新显示张数")

    def test_toolbar_reads_the_same_source(self):
        body = _function_body("renderComposerToolbar")
        self.assertIn("composerRunCount(source)", body, "底栏张数必须与估价/提交同源")
        self.assertNotIn("Number(settings.count", body, "不许再直接读内存设置")
        source = _function_body("composerEffectiveSettings")
        self.assertIn("smartSettingsForNode(node)", source, "有绑定节点时以节点参数为准")
        self.assertIn(": settings", source, "没有绑定节点时才退回内存设置")

    def test_toolbar_resyncs_when_node_switches(self):
        body = _function_body("updateComposer")
        self.assertIn("renderComposerToolbar();", body, "切换/新建节点后 settings 被替换，底栏必须重画")

    def test_hidden_for_runninghub_app_and_workflow(self):
        body = _function_body("composerCountApplies")
        self.assertIn("engine", body)
        self.assertIn("runningHubSelectedModel", body, "只有标准模型才按张数计费/提交")
        self.assertIn("return true;", body, "其它平台维持原行为（本轮只隐藏应用/工作流的张数）")

    def test_hidden_via_inline_display(self):
        body = _function_body("renderComposerToolbar")
        self.assertIn("countCtrl.style.display", body, ".smart-control 自带 display，hidden 属性压不住")


class RunningHubSubmissionCountTests(unittest.TestCase):
    def test_legacy_model_engine_prices_by_count(self):
        body = _function_body("runningHubRunPriceSpec")
        self.assertIn("if(ref.kind === 'model'){", body)
        self.assertIn("quantity:String(count)", body, "标准模型的估价必须把张数交给后端")

    def test_expected_pending_count_matches_submission(self):
        body = _function_body("runGeneration")
        self.assertIn(
            "runningHubSelectedModel(runSettings) ? Math.max(1, Math.min(8, Number(runSettings.count || 1))) : 1",
            body,
            "标准模型按张数提交多个任务，节点占位数不能写死 1",
        )


if __name__ == "__main__":
    unittest.main()
