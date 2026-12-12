"""传图写盘不能阻塞事件循环。

多人局域网部署时，一个人上传大图如果同步写盘，会占住整个服务的事件循环，
导致其他同事的传图和生成结果都一起变慢。上传接口必须把字节落盘放到线程里。
"""

import asyncio
import inspect
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main  # noqa: E402


class UploadAsyncWriteTests(unittest.TestCase):
    def test_helper_runs_write_off_the_event_loop(self):
        # helper 本身是 async，内部必须经 to_thread 执行实际写盘。
        source = inspect.getsource(main.async_write_bytes)
        self.assertIn("to_thread", source)
        self.assertIn("_write_bytes_sync", source)

    def test_helper_writes_identical_bytes(self):
        payload = os.urandom(256 * 1024)
        with tempfile.NamedTemporaryFile(delete=False) as fh:
            path = fh.name
        try:
            asyncio.run(main.async_write_bytes(path, payload))
            with open(path, "rb") as fh:
                self.assertEqual(fh.read(), payload)
        finally:
            os.remove(path)

    def test_upload_endpoints_use_async_write(self):
        source = Path(main.__file__).read_text(encoding="utf-8")
        for func_name in ("upload_ai_reference", "upload_ai_base64"):
            start = source.index(f"async def {func_name}(")
            # 截到下一个装饰器/函数定义，确保检查的是该函数体。
            tail = source[start:]
            next_def = tail.find("\n@app.", 1)
            body = tail if next_def == -1 else tail[:next_def]
            self.assertIn("await async_write_bytes(", body, f"{func_name} 未使用异步写盘")
            self.assertNotIn("with open(path, \"wb\") as f:", body, f"{func_name} 仍有同步写盘")


if __name__ == "__main__":
    unittest.main()
