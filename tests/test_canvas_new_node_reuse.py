"""新建节点参数复刻的回归测试：旧记忆不许覆盖刚复刻好的参数。

现象：新建生成节点时面板总是显示某个旧模型（如 Dola Seedream 5.0 Flash），
即使用户最后一次用的是别的模型。

根因：新建节点时先按规则复刻「最近一次生成参数」，紧接着 updateComposer
又调用了"恢复该节点自己的记忆"，而画布里更早的旧记录会覆盖复刻结果。

本测试锁定修复后的三件事：
1. 新建节点带着复刻结果进入面板时，不再恢复旧记忆；
2. 打开已有节点（没有复刻过）仍然恢复它自己的记忆；
3. 复刻只换参数，不换平台和模型。
"""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SMART = (ROOT / "static" / "js" / "smart-canvas.js").read_text(encoding="utf-8").replace("\r\n", "\n")


def _function_body(name):
    # 按「下一个行首 function」截断：代码里有 '{' 字面量和模板字符串，数花括号不可靠。
    start = SMART.index("function " + name)
    end = SMART.find("\nfunction ", start + 10)
    return SMART[start:end if end != -1 else len(SMART)]


class NewNodeReuseTests(unittest.TestCase):
    def test_new_node_keeps_reused_params(self):
        body = _function_body("updateComposer")
        self.assertIn(
            "restoreSmartGenerationSettingsMemory(subject, {onlyWhenUnrestored:true})",
            body,
            "新建节点的参数是刚复刻好的，不能再被旧记忆覆盖",
        )

    def test_restore_skips_nodes_that_already_have_params(self):
        body = _function_body("restoreSmartGenerationSettingsMemory")
        self.assertIn("options.onlyWhenUnrestored && node.settingsMemoryContextKey", body)

    def test_existing_node_still_restores_its_memory(self):
        body = _function_body("renderInputThumbsRow")
        self.assertIn("restoreSmartGenerationSettingsMemory(node)", body, "已有节点切回来时仍要恢复自己的记忆")

    def test_reuse_keeps_current_model_and_provider(self):
        body = _function_body("applyRecentSmartSettingsForCurrentMode")
        for field in ("recalled.provider_id", "recalled.model", "recalled.engine"):
            self.assertIn(f"delete {field}", body, f"复刻不应覆盖 {field.split('.')[1]}")

    def test_new_node_seeds_last_params_at_creation(self):
        body = _function_body("createMediaGenerationNode")
        self.assertIn("recentSmartSettingsForMode(recallKey)", body, "新建节点应在创建时直接带上最近一次同类参数")
        self.assertIn("node.settingsMemoryContextKey = smartGenerationSettingsContextKey(node, node.runSettings, [])", body)

    def test_fallback_convergence_does_not_poison_memory(self):
        body = _function_body("renderApiParams")
        self.assertIn("settings._fallbackConverged = true", body, "兜底选第一个模型必须打标记")
        persist = _function_body("persistActiveSmartSettings")
        self.assertIn("if(!settings._fallbackConverged){", persist, "带兜底标记时不许写记忆")
        setter = _function_body("setDynamicSetting")
        self.assertIn("delete settings._fallbackConverged", setter, "用户主动改参数要解除标记")

    def test_recent_memory_healed_from_run_logs_on_load(self):
        seed = _function_body("seedRecentSettingsFromRunLogs")
        self.assertIn("log.status !== 'success'", seed, "只认真正生成成功的日志")
        self.assertIn("if(seen.has(key)) continue;", seed, "每种方式只取最后一次生成")
        load = _function_body("loadCanvas(")
        self.assertIn("seedRecentSettingsFromRunLogs();", load, "打开画布时要用日志校正被污染的记忆")


if __name__ == "__main__":
    unittest.main()
