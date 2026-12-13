"""RunningHub 生图模型菜单的接线断言。

菜单按节点输入图硬过滤（无图只列文生图、有图只列图生图/编辑），
并通过 RhModelNames.compatibleGroups 与同一份任务推断规则收敛。
纯函数行为在 tests/test_rh_frontend_rules.js 里跑；这里锁定 smart-canvas.js
确实调用了这些入口、键盘/清除交互与提示文案已接上。
"""
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SMART_CANVAS_JS = (ROOT / "static" / "js" / "smart-canvas.js").read_text(encoding="utf-8")
I18N_JS = (ROOT / "static" / "js" / "i18n" / "smart-canvas.js").read_text(encoding="utf-8")


class ModelMenuWiringTests(unittest.TestCase):
    def _function_body(self, name):
        start = SMART_CANVAS_JS.index(f"function {name}")
        end = SMART_CANVAS_JS.find("\nfunction ", start + 10)
        return SMART_CANVAS_JS[start:end if end != -1 else len(SMART_CANVAS_JS)]

    def test_menu_filters_models_by_current_input(self):
        body = self._function_body("renderModelControl")
        self.assertIn("rh.compatibleGroups(", body)
        self.assertIn("rhInputReferenceImages()", body)
        self.assertIn("rh-model-row", body)
        self.assertIn("rh-model-context", body)

    def test_menu_excludes_tools_and_marks_deprecated_models(self):
        self.assertIn("rh.menuEligible", SMART_CANVAS_JS)
        body = self._function_body("renderModelControl")
        self.assertIn("is-deprecated", body)
        self.assertIn("smart.modelDeprecated", body)

    def test_model_selection_converges_when_input_mode_changes(self):
        body = self._function_body("syncRhImageModelForCurrentInputs")
        self.assertIn("rhImageModelsForCurrentInputs", body)
        self.assertIn("settings.model = nextModel", body)
        self.assertIn("modelSwitched", SMART_CANVAS_JS)

    def test_reference_changes_resync_the_model(self):
        body = self._function_body("renderInputThumbsRow")
        self.assertIn("syncRhModelForRefs(node)", body)

    def test_menu_has_keyboard_and_clear_affordances(self):
        self.assertIn("data-rh-model-filter-clear", SMART_CANVAS_JS)
        self.assertIn("event.key === 'ArrowDown'", SMART_CANVAS_JS)
        self.assertIn("event.key === 'Escape'", SMART_CANVAS_JS)

    def test_task_context_copy_is_localized(self):
        for key in (
            "smart.modelContextText",
            "smart.modelContextImage",
            "smart.modelFilterEmpty",
            "smart.modelFilterClear",
            "smart.modelDeprecated",
            "smart.modelSwitchedText",
            "smart.modelSwitchedImage",
        ):
            with self.subTest(key=key):
                self.assertIn(f'"{key}"', I18N_JS)


if __name__ == "__main__":
    unittest.main()
