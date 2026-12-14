import unittest
from pathlib import Path


class SvgLayersUiTests(unittest.TestCase):
    """分层 SVG 查看器的静态契约：入口接线、解析/导出调用、词条齐全。"""

    @classmethod
    def setUpClass(cls):
        cls.root = Path(__file__).resolve().parents[1]
        cls.html = (cls.root / "static" / "smart-canvas.html").read_text(encoding="utf-8")
        cls.page_js = (cls.root / "static" / "js" / "smart-canvas.js").read_text(encoding="utf-8")
        cls.layers_js = (cls.root / "static" / "js" / "svg-layers.js").read_text(encoding="utf-8")
        cls.i18n = (cls.root / "static" / "js" / "i18n" / "smart-canvas.js").read_text(encoding="utf-8")

    def test_script_and_in_node_entry_are_wired(self):
        self.assertLess(
            self.html.index("/static/js/svg-layers.js"),
            self.html.index("/static/js/smart-canvas.js"),
            "svg-layers.js 必须先于 smart-canvas.js 加载，渲染节点时会调用 isSvgMediaItem",
        )
        # 入口在节点标题栏（图片上方），不在图片工具栏：工具栏不再有 svg-layers 动作。
        self.assertNotIn('data-image-toolbar-action="svg-layers"', self.html)
        self.assertIn('data-svg-layers-entry="${escapeHtml(node.id)}"', self.page_js)
        self.assertIn("node-role-label${hasSvgLayers", self.page_js)
        self.assertIn("syncSvgLayersEntry(nodeEl, node)", self.page_js)
        # 入口是动态插入的，点击统一委托在 svg-layers.js 里，免去逐节点绑定。
        self.assertIn("openSvgLayersPanel(nodeId, index)", self.layers_js)
        self.assertIn("[data-svg-layers-entry]", self.layers_js)

    def test_layers_are_parsed_and_exported_client_side(self):
        self.assertIn("window.openSvgLayersPanel = openSvgLayersPanel", self.layers_js)
        self.assertIn("window.isSvgMediaItem = isSvgMediaItem", self.layers_js)
        # 只读预览：按顶层 <g> 分组、按内容包围盒裁缩略图、导出当前可见状态。
        self.assertIn("filter(el => el.localName === 'g')", self.layers_js)
        self.assertIn("getBBox", self.layers_js)
        self.assertIn("setAttribute('viewBox'", self.layers_js)
        self.assertIn("setAttribute('display', 'none')", self.layers_js)
        self.assertIn("saveBlobWithPicker", self.layers_js)
        # 外部脚本/远程资源不进画布。
        self.assertIn("foreignobject", self.layers_js)
        self.assertIn("@import", self.layers_js)

    def test_i18n_keys_exist(self):
        for key in (
            "action", "title", "subtitle", "loading", "loadFailed", "noLayers",
            "background", "titleLayer", "subtitleLayer", "text", "subject",
            "layerN", "toggle", "showAll", "exportSvg", "exportHint", "close",
        ):
            self.assertIn(f'"smart.svgLayers.{key}"', self.i18n)


if __name__ == "__main__":
    unittest.main()
