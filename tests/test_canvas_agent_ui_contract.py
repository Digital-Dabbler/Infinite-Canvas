"""画布助手面板 UI 契约测试。

这里只锁结构契约，防止那两类线上事故回归：

1. 上游报错被当成普通消息塞进气泡，整条铺满面板；
2. 每次工具调用都新建一张虚线卡，连续操作把消息区撑成流水账。

具体观感（间距、对比度）仍以浏览器截图验收为准，不在单测里断言像素。
"""

import re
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


class CanvasShellInitContractTests(unittest.TestCase):
    """画布外壳（smart-canvas-shell.js）初始化契约。

    这里锁的是 2026-12 的一次真实事故：助手面板从 iframe 改成同页组件后，
    HTML 里的 rhAgentFrame / rhAgentClose 被删除，但外壳脚本还在
    `document.getElementById('rhAgentClose').onclick = ...` —— 抛 TypeError 后
    IIFE 剩下的语句全部不执行：公告按钮、账户菜单没有事件，余额永远停在
    「余额加载中」。所以「脚本引用的 id 必须真实存在」必须由测试兜住。
    """

    # 由脚本动态创建、HTML 里本来就没有的节点；新增条目请写明原因。
    DYNAMIC_IDS: set = set()

    @classmethod
    def setUpClass(cls):
        cls.html = (ROOT / "static" / "smart-canvas.html").read_text(encoding="utf-8")
        cls.shell = (ROOT / "static" / "js" / "smart-canvas-shell.js").read_text(encoding="utf-8")
        cls.agent = (ROOT / "static" / "js" / "canvas-agent.js").read_text(encoding="utf-8")

    def test_every_get_element_by_id_target_exists_in_markup(self):
        ids = set(re.findall(r"""getElementById\(['"]([\w-]+)['"]\)""", self.shell))
        self.assertIn("rhBalanceText", ids, "id 提取失效，测试失去意义")
        missing = sorted(
            element_id for element_id in ids
            if element_id not in self.DYNAMIC_IDS
            and f'id="{element_id}"' not in self.html
        )
        self.assertEqual(
            [], missing,
            "smart-canvas-shell.js 引用了 HTML 中不存在的节点，初始化会在那里中断（余额卡在「余额加载中」）",
        )

    def test_agent_panel_has_a_single_owner(self):
        # 面板开合只由 canvas-agent.js 拥有；外壳再注册一次会让一次点击开→关互相抵消。
        self.assertIn("byId('rhAgentToggle')", self.agent)
        self.assertNotIn("registerSurfaceButton('agent'", self.shell)
        # 旧 iframe 通道必须保持删除，不能把 gpt-chat 嵌入再挂回来。
        self.assertNotIn("rhAgentFrame", self.shell)
        self.assertNotIn("gpt-chat.html?embed=canvas", self.shell)
        # 外壳只保留一个代理入口，供 Esc 与 surfaces 复用。
        self.assertIn("window.CanvasAgent", self.shell)

    def test_header_entrypoints_cannot_abort_the_rest_of_init(self):
        # 单个节点缺失只能影响自己：头部入口一律可选链绑定。
        for element_id in ("rhAnnouncementBtn", "rhAccountBtn", "rhBalanceBtn", "rhBalanceRefresh"):
            self.assertIn(
                f"getElementById('{element_id}')?.addEventListener",
                self.shell,
                f"{element_id} 的事件绑定必须容错，否则一个缺失节点会拖垮整段初始化",
            )


class CanvasAgentEntryBallTests(unittest.TestCase):
    """入口按钮是小球角色后，标记、动作与降级必须成套存在。

    小球靠 CSS 三组动画（呼吸 / 眨眼 / 观望）立住观感，任何一组被删掉，
    按钮就会退化成一颗静止的白点；移动端和“减少动态效果”也必须有对应结果。
    """

    @classmethod
    def setUpClass(cls):
        cls.html = (ROOT / "static" / "smart-canvas.html").read_text(encoding="utf-8")
        css = (ROOT / "static" / "css" / "smart-canvas-shell.css").read_text(encoding="utf-8")
        cls.css = css
        match = re.search(r'<button id="rhAgentToggle".*?</button>', cls.html, re.S)
        if not match:
            raise AssertionError("找不到入口按钮 #rhAgentToggle 的标记")
        cls.toggle = match.group(0)
        # 只看“减少动态效果”那一段，避免关键词在别处命中造成假通过。
        cls.reduced = re.search(r"@media\(prefers-reduced-motion:reduce\)\s*\{(.*?)\n\}", css, re.S).group(1)

    def test_entry_is_a_ball_with_two_dot_eyes(self):
        self.assertIn('class="rh-agent-ball"', self.toggle)
        self.assertIn('class="rh-agent-eyes"', self.toggle)
        self.assertEqual(2, len(re.findall(r"<i></i>", self.toggle)), "必须正好两只眼睛")

    def test_sparkles_icon_is_gone(self):
        # 换成小球后不该再残留旧图标，否则 lucide 会把它画在球上。
        self.assertNotIn("data-lucide", self.toggle)
        self.assertNotIn("rh-agent-face", self.html)

    def test_three_animations_are_defined(self):
        for name in ("rh-agent-bob", "rh-agent-blink", "rh-agent-gaze"):
            self.assertIn(f"@keyframes {name}", self.css, f"缺少 {name} 关键帧，小球会变成静止图形")
            self.assertIn(f"animation:rh-agent", self.css)

    def test_open_state_stops_the_ball_and_looks_up(self):
        self.assertIn('.rh-agent-toggle[aria-expanded="true"] .rh-agent-ball', self.css)
        self.assertIn('.rh-agent-toggle[aria-expanded="true"] .rh-agent-eyes', self.css)
        self.assertIn("animation-play-state:paused", self.css)

    def test_reduced_motion_disables_ball_motion(self):
        for selector in (".rh-agent-ball", ".rh-agent-eyes", ".rh-agent-eyes i"):
            self.assertIn(selector, self.reduced, f"{selector} 未纳入减少动态效果降级")

    def test_mobile_breakpoint_shrinks_the_ball(self):
        self.assertIn(".rh-agent-ball { width:50px; height:50px; }", self.css)


if __name__ == "__main__":
    unittest.main()