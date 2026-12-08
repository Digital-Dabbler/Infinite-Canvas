"""画布 Agent 后端骨架测试（步骤 1）。

只测纯逻辑：会话存取、令牌、工具清单结构、模型名展示。
不连真实上游、不启动 pi 子进程——那些在步骤 2/3 的实跑里验证。
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from canvas_agent import routes  # noqa: E402


class CanvasAgentCoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name)
        routes.DATA_DIR = self.data_dir
        routes.SESSION_FILE = self.data_dir / "sessions.json"
        routes._SESSIONS.clear()
        routes._CANVAS_INDEX.clear()

    def tearDown(self):
        routes._SESSIONS.clear()
        routes._CANVAS_INDEX.clear()
        self.tmp.cleanup()

    # --- 会话 -------------------------------------------------------------
    def test_same_canvas_same_user_is_idempotent(self):
        user = {"id": 3, "api_profile_id": "legacy-shared"}
        first = routes.create_or_get_session("canvas-1", user)
        second = routes.create_or_get_session("canvas-1", user)
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(len(routes._SESSIONS), 1)

    def test_different_canvas_gets_different_session(self):
        user = {"id": 3}
        a = routes.create_or_get_session("canvas-1", user)
        b = routes.create_or_get_session("canvas-2", user)
        self.assertNotEqual(a["id"], b["id"])
        self.assertEqual(len(routes._SESSIONS), 2)

    def test_different_user_same_canvas_isolated(self):
        a = routes.create_or_get_session("canvas-1", {"id": 3})
        b = routes.create_or_get_session("canvas-1", {"id": 4})
        self.assertNotEqual(a["id"], b["id"])

    def test_switch_model_updates_same_session(self):
        user = {"id": 3}
        routes.create_or_get_session("canvas-1", user)
        updated = routes.create_or_get_session(
            "canvas-1", user, provider="runninghub", model="qwen/qwen3.8-max")
        self.assertEqual(updated["provider"], "runninghub")
        self.assertEqual(updated["model"], "qwen/qwen3.8-max")
        self.assertEqual(len(routes._SESSIONS), 1)

    def test_default_model_when_not_given(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        self.assertEqual(session["provider"], "modelscope")
        self.assertEqual(session["model"], routes.DEFAULT_MODEL)

    def test_end_session_removes_index(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        self.assertTrue(routes.end_session(session["id"]))
        self.assertIsNone(routes.get_session(session["id"]))
        self.assertEqual(routes._CANVAS_INDEX, {})
        self.assertFalse(routes.end_session(session["id"]))

    # --- 令牌 -------------------------------------------------------------
    def test_token_matches_and_is_not_persisted(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        token = session["token"]
        self.assertIsNotNone(routes.find_session_by_token(token))
        self.assertIsNone(routes.find_session_by_token("wrong-token"))
        raw = routes.SESSION_FILE.read_text(encoding="utf-8")
        self.assertNotIn(token, raw)
        self.assertIn(session["id"], raw)

    def test_public_session_hides_secrets(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        view = routes._public_session(session)
        self.assertNotIn("token", view)
        self.assertNotIn("token_hash", view)
        self.assertEqual(view["canvas_id"], "canvas-1")
        self.assertTrue(view["approval"])

    # --- 工具清单 ---------------------------------------------------------
    def test_tool_list_shape(self):
        names = {t["name"] for t in routes.CANVAS_TOOLS}
        self.assertIn("canvas_get_state", names)
        self.assertIn("canvas_create_node", names)
        for tool in routes.CANVAS_TOOLS:
            self.assertTrue(tool["name"].startswith("canvas_"))
            self.assertTrue(tool["action"])
            self.assertEqual(tool["parameters"].get("type"), "object")
            self.assertIsInstance(tool["needsApproval"], bool)

    def test_write_tools_need_approval(self):
        for tool in routes.CANVAS_TOOLS:
            if tool["action"] in {"createNode", "updateNode", "connect", "disconnect",
                                  "deleteNode", "runNode"}:
                self.assertTrue(tool["needsApproval"], tool["name"])
            else:
                self.assertFalse(tool["needsApproval"], tool["name"])

    # --- 展示用小函数 -----------------------------------------------------
    def test_model_label_is_short(self):
        self.assertEqual(routes._model_label("modelscope", "Qwen/Qwen3-235B-A22B"),
                         "Qwen3-235B-A22B")
        self.assertEqual(routes._model_label("modelscope", "MiniMax/MiniMax-M2.7:MiniMax"),
                         "MiniMax-M2.7")

    def test_sessions_roundtrip_from_disk(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        routes._SESSIONS.clear()
        routes._CANVAS_INDEX.clear()
        routes._load_sessions_locked()
        restored = routes._SESSIONS.get(session["id"])
        self.assertIsNotNone(restored)
        self.assertEqual(restored["canvas_id"], "canvas-1")
        # 明文令牌不落盘，但重载时会补发一个新的，否则服务重启后 pi 无法自证。
        self.assertTrue(restored.get("token"))
        self.assertEqual(restored.get("token_hash"), routes._sha256(restored["token"]))
        self.assertNotIn(restored["token"], routes.SESSION_FILE.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()