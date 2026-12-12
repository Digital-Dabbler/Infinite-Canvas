"""多人局域网下重复打开画布不应反复回源取图。

/api/media-preview 与 /api/image-jpeg 返回的缩略图是 uuid 命名的静态结果，
内容不会被原地覆盖，因此可以让浏览器私有缓存。这里防止后续改动漏加缓存头，
导致每次刷新画布都让每台客户端重新请求每张图片、把服务器 IO 和鉴权拖满。

必须带 private：这些是登录后才能访问的画布内容，不能被公司代理等共享缓存保存。
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main  # noqa: E402


class MediaCacheHeaderTests(unittest.TestCase):
    def test_header_is_private_and_bounded(self):
        value = main.MEDIA_CACHE_HEADERS["Cache-Control"]
        self.assertIn("private", value)
        self.assertNotIn("public", value)
        self.assertIn("max-age=", value)

    def test_preview_endpoints_attach_cache_headers(self):
        source = Path(main.__file__).read_text(encoding="utf-8")
        # 缩略图与 JPEG 转换的所有 FileResponse 返回都必须带缓存头。
        self.assertNotIn(
            'FileResponse(webp_path, media_type="image/webp")',
            source,
        )
        self.assertNotIn(
            'FileResponse(cache_path, media_type="image/jpeg")',
            source,
        )
        # 兜底分支也不能漏。
        self.assertIn(
            'FileResponse(path, media_type=content_type_for_path(path), headers=MEDIA_CACHE_HEADERS)',
            source,
        )


if __name__ == "__main__":
    unittest.main()
