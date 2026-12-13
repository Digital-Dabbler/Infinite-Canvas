"""静态资源缓存策略：HTML/JS/CSS 必须 no-cache，避免 ?v= 未刷新时浏览器续用旧文件。"""
import sys
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main


class StaticCacheHeaderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(main.app)

    def test_static_docs_force_revalidation(self):
        for path in (
            "/static/smart-canvas.html",
            "/static/js/smart-canvas.js",
            "/static/css/smart-canvas.css",
            "/static/js/i18n/smart-canvas.js",
            "/static/js/rh-display-rules.js",
        ):
            with self.subTest(path=path):
                response = self.client.get(path)
                self.assertEqual(response.headers.get("Cache-Control"), "no-cache")

    def test_media_keeps_private_cache(self):
        response = self.client.get("/static/fonts/not-a-real-file.woff2")
        self.assertNotEqual(response.headers.get("Cache-Control"), "no-cache")


if __name__ == "__main__":
    unittest.main()
