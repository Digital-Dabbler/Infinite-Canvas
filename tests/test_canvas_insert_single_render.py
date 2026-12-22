import unittest
from pathlib import Path


class CanvasInsertSingleRenderTest(unittest.TestCase):
    """P1：粘贴插入批次只整板渲染一次。"""

    @classmethod
    def setUpClass(cls):
        cls.source = (Path(__file__).resolve().parents[1] / "static/js/smart-canvas.js").read_text(encoding="utf-8")

    def _body(self, start_marker):
        start = self.source.index(start_marker)
        return self.source[start:self.source.index("\n}", start)]

    def test_create_node_supports_deferred_render(self):
        body = self._body("function createNode(x, y, images=[], options={}){")
        self.assertIn("if(options.deferRender !== true) render();", body)
        # 默认仍要渲染：不能把 render 直接删掉。
        self.assertNotIn("\n    render();", body)

    def test_media_upload_node_forwards_options(self):
        body = self._body("function createMediaUploadNodeAt(point, images=[], options={}){")
        self.assertIn("{...options, mediaKind}", body)

    def test_batch_insert_defers_and_renders_once(self):
        body = self._body("function appendImagesToSmartNode(uploaded, targetId='', opts={}){")
        self.assertIn("deferRender:true", body)
        # 替换/填空两个早退分支各自保留一次渲染；批量新建部分只能有收尾那一次。
        batch = body[body.index("const created = media.map"):]
        self.assertEqual(batch.count("render();"), 1)


if __name__ == "__main__":
    unittest.main()
