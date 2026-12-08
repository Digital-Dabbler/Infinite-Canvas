"""画布助手面板 UI 契约测试。

这里只锁结构契约，防止那两类线上事故回归：

1. 上游报错被当成普通消息塞进气泡，整条铺满面板；
2. 每次工具调用都新建一张虚线卡，连续操作把消息区撑成流水账。

具体观感（间距、对比度）仍以浏览器截图验收为准，不在单测里断言像素。
"""

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class CanvasAgentUiContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = (ROOT / "static" / "smart-canvas.html").read_text(encoding="utf-8")
        cls.js = (ROOT / "static" / "js" / "canvas-agent.js").read_text(encoding="utf-8")
        cls.css = (ROOT / "static" / "css" / "canvas-agent.css").read_text(encoding="utf-8")

    # --- 头部 -------------------------------------------------------------
    def test_header_has_brand_mark_and_status_line(self):
        self.assertIn('class="ca-mark"', self.html)
        self.assertIn('class="ca-sub"', self.html)
        self.assertIn('id="caSubtitle"', self.html)

    def test_model_chip_is_not_squeezed_out_by_toolbar(self):
        self.assertIn('id="caModelLabel"', self.html)
        self.assertIn("#caModel { flex-shrink: 0;", self.css)
        self.assertIn(".ca-tool-text span { flex: 0 0 auto;", self.css)

    def test_settings_button_keeps_name_without_crowding_toolbar(self):
        self.assertIn('aria-label="创作设置"', self.html)
        self.assertNotIn("<span>创作设置</span>", self.html)

    # --- 工具活动 ---------------------------------------------------------
    def test_tool_calls_are_grouped_rows_not_dashed_cards(self):
        self.assertIn("'ca-acts'", self.js)
        self.assertIn("function ensureActGroup", self.js)
        self.assertNotIn("dashed", self.css)

    def test_tool_detail_is_collapsed_until_expanded(self):
        self.assertIn('<div class="ca-tool-body" hidden></div>', self.js)
        self.assertIn("function toggleToolCard", self.js)

    # --- 错误 -------------------------------------------------------------
    def test_provider_failure_uses_error_card_not_raw_bubble(self):
        self.assertNotIn("appendMessage('error'", self.js)
        self.assertIn("function appendError", self.js)
        self.assertIn('data-ca-action="models"', self.js)
        self.assertIn('data-ca-action="retry"', self.js)
        self.assertIn('data-ca-action="raw"', self.js)
        # 旧选择器会把错误气泡重新拉成整行红条，必须保持删除。
        self.assertNotIn(".ca-msg-error .ca-bubble", self.css)
        self.assertIn(".ca-error-card", self.css)

    # --- 正文 -------------------------------------------------------------
    def test_assistant_markdown_is_rendered_as_dom(self):
        self.assertIn("function renderRichText", self.js)
        self.assertIn("function appendInline", self.js)
        self.assertIn("ca-md-h", self.css)

    # --- 历史对话 ---------------------------------------------------------
    def test_history_rows_expose_manual_archive(self):
        self.assertIn("ca-pop-archive", self.js)
        self.assertIn("function archiveHistory", self.js)
        self.assertIn("/archive`", self.js)
        self.assertIn(".ca-pop-archive", self.css)
        # 当前对话不能被归档，按钮只出现在非当前行。
        self.assertIn("if (!item.active) {", self.js)


if __name__ == "__main__":
    unittest.main()