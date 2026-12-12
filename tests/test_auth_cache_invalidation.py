"""鉴权缓存的安全边界。

多人部署为省磁盘 IO 缓存了用户表和会话表，但绝不能因此让封号、登出、撤销
令牌或会话过期失效延迟生效——那会造成"已经封号还能进、已经登出还能用"的
越权。缓存键用文件 (mtime, size)，任何一次写都会改动它并让缓存自动失效；
会话过期过滤每次请求都按当前时间重做，绝不缓存过滤结果。
"""

import json
import os
import sys
import time
import unittest
import uuid
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import main  # noqa: E402


class AuthCacheInvalidationTests(unittest.TestCase):
    def setUp(self):
        # 用独立临时文件而非目录：Windows 下对刚关闭文件的目录递归删除不稳定。
        tag = uuid.uuid4().hex[:10]
        self.users = os.path.join(os.path.dirname(os.path.abspath(__file__)), f"_tmp_users_{tag}.json")
        self.sessions = os.path.join(os.path.dirname(os.path.abspath(__file__)), f"_tmp_sessions_{tag}.json")
        self._write(self.users, {"users": [{"id": "u1", "username": "alice", "enabled": True}]})
        self._write(self.sessions, {"sessions": []})
        main._AUTH_USERS_CACHE.update(key=None, value=None)
        main._AUTH_SESSIONS_CACHE.update(key=None, value=None)

    def tearDown(self):
        for path in (self.users, self.sessions):
            try:
                os.remove(path)
            except OSError:
                pass

    @staticmethod
    def _write(path, data):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)

    def test_save_users_invalidates_cache(self):
        with patch.object(main, "AUTH_USERS_FILE", self.users):
            main.load_auth_users()  # 预热缓存
            time.sleep(0.01)
            main.save_auth_users({"users": [{"id": "u1", "username": "alice", "enabled": False}]})
            reloaded = main.load_auth_users()
        self.assertFalse(reloaded["users"][0]["enabled"], "封号后缓存必须失效")

    def test_save_sessions_invalidates_cache(self):
        with patch.object(main, "AUTH_SESSIONS_FILE", self.sessions):
            main.load_auth_sessions()  # 预热缓存
            session = {"token_hash": "h", "user_id": "u1", "expires_at": time.time() + 3600}
            time.sleep(0.01)
            main.save_auth_sessions({"sessions": [session]})
            reloaded = main.load_auth_sessions()
        self.assertEqual(len(reloaded["sessions"]), 1, "登出/撤销后缓存必须失效")

    def test_expired_session_never_passes_even_when_cached(self):
        with patch.object(main, "AUTH_SESSIONS_FILE", self.sessions):
            self._write(self.sessions, {"sessions": [
                {"token_hash": "expired", "user_id": "u1", "expires_at": time.time() - 10},
            ]})
            main._AUTH_SESSIONS_CACHE.update(key=None, value=None)
            main.load_auth_sessions()  # 缓存原始列表（含过期会话）
            reloaded = main.load_auth_sessions()  # 缓存命中，但过期仍须过滤
        self.assertEqual(reloaded["sessions"], [], "过期会话即使命中缓存也不可用")

    def test_corrupt_file_degrades_to_empty(self):
        with patch.object(main, "AUTH_SESSIONS_FILE", self.sessions):
            with open(self.sessions, "w", encoding="utf-8") as f:
                f.write("not json")
            main._AUTH_SESSIONS_CACHE.update(key=None, value=None)
            self.assertEqual(main.load_auth_sessions(), {"sessions": []})
        with patch.object(main, "AUTH_USERS_FILE", self.users):
            with open(self.users, "w", encoding="utf-8") as f:
                f.write("not json")
            main._AUTH_USERS_CACHE.update(key=None, value=None)
            self.assertEqual(main.load_auth_users(), {"users": []})


if __name__ == "__main__":
    unittest.main()
