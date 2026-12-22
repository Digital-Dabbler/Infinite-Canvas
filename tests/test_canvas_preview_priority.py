import unittest
from pathlib import Path


class CanvasPreviewPriorityTest(unittest.TestCase):
    """E1：既有预览让路，选中的新上传单图使用高优先级预览。"""

    @classmethod
    def setUpClass(cls):
        cls.source = (Path(__file__).resolve().parents[1] / "static/js/smart-canvas.js").read_text(encoding="utf-8")

    def test_thumbnails_are_low_priority(self):
        self.assertIn(
            "return smartPreviewImgHtml(view, 512, 'draggable=\"false\" fetchpriority=\"low\"');",
            self.source,
        )

    def test_single_media_defaults_low_and_can_use_high(self):
        start = self.source.index("function singleMediaHtml(img, w, h){")
        body = self.source[start:self.source.index("\n}", start)]
        self.assertIn("const previewPriority = arguments[3] === 'high' ? 'high' : 'low';", body)
        self.assertIn('fetchpriority="${previewPriority}"', body)

    def test_only_selected_upload_single_image_is_raised(self):
        call = "singleMediaHtml(imgs[0], layout.width, layout.height, node.id === selectedId ? 'high' : 'low')"
        self.assertEqual(self.source.count(call), 1)


if __name__ == "__main__":
    unittest.main()
