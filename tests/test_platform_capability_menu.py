"""平台下拉 RunningHub 二级菜单（标准模型/应用/工作流）的接线断言。

能力开关入口已从底部参数栏移进平台菜单的 RunningHub 二级菜单；
这里锁定：平台下拉是自绘菜单、二级三个能力齐全且复用旧开关逻辑、
底部不再渲染能力开关按钮、弹层展开态与越界翻转有实现。
"""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS = (ROOT / "static" / "js" / "smart-canvas.js").read_text(encoding="utf-8")
HTML = (ROOT / "static" / "smart-canvas.html").read_text(encoding="utf-8")
CSS = (ROOT / "static" / "css" / "smart-canvas.css").read_text(encoding="utf-8")
I18N = (ROOT / "static" / "js" / "i18n" / "smart-canvas.js").read_text(encoding="utf-8")


def function_body(name):
    start = JS.index(f"function {name}")
    end = JS.find("\nfunction ", start + 10)
    return JS[start:end if end != -1 else len(JS)]


class PlatformCapabilityMenuTests(unittest.TestCase):
    def test_platform_picker_is_custom_menu_not_native_select(self):
        self.assertNotIn('<select id="engineSelect"', HTML)
        self.assertIn('id="platformControl"', HTML)
        self.assertIn('id="engineSelectMenu"', HTML)
        self.assertIn('class="engine-select platform-picker-btn"', HTML)

    def test_runninghub_row_exposes_three_capabilities(self):
        body = function_body("composerPlatformMenuHtml")
        self.assertIn("['model','app','workflow'].map", body)
        self.assertIn('data-platform-capability="', body)
        self.assertIn('platform-submenu', body)
        self.assertIn('runningHubCapabilityAvailable(kind', body)
        self.assertIn('smart.rhCapabilityNotConfigured', body)

    def test_submenu_click_reuses_old_capability_switch(self):
        body = function_body("bindPlatformPicker")
        self.assertIn("setDynamicSetting('rhCapability', btn.dataset.platformCapability)", body)
        self.assertIn('applyComposerEngineSelection(btn.dataset.platformValue)', body)
        self.assertIn('submenu-closed', body)
        switch_body = function_body("setDynamicSetting")
        self.assertIn('switchRunningHubCapability(value)', switch_body)

    def test_bottom_bar_no_longer_renders_capability_pill(self):
        self.assertNotIn('function renderRhCapabilityControl', JS)
        for name in ('renderApiParams', 'renderApiVideoParams', 'renderRunningHubParams'):
            with self.subTest(render=name):
                self.assertNotIn('renderRhCapabilityControl', function_body(name))

    def test_main_row_keeps_last_capability_with_fallback(self):
        body = function_body("applyComposerEngineSelection")
        self.assertIn('runningHubCapabilityAvailable(capability, requestedApiKind)', body)

    def test_open_state_survives_rerender_and_popovers_flip(self):
        sync_body = function_body("syncComposerEngineSelect")
        self.assertIn('wasPinned', sync_body)
        self.assertIn('submenu-open', sync_body)
        place_body = function_body("placePlatformPopovers")
        self.assertIn('submenu-left', place_body)
        self.assertIn('popover-up', place_body)
        for selector in ('.platform-submenu', '.platform-item.submenu-left', '.platform-control.popover-up'):
            with self.subTest(selector=selector):
                self.assertIn(selector, CSS)

    def test_capability_labels_localized(self):
        for key in (
            'smart.rhCapabilityModel',
            'smart.rhCapabilityApp',
            'smart.rhCapabilityWorkflow',
            'smart.rhCapabilityNotConfigured',
            'smart.notConfigured',
        ):
            with self.subTest(key=key):
                self.assertIn(f'"{key}"', I18N)


if __name__ == '__main__':
    unittest.main()
