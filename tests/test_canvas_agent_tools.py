"""画布助手：工具状态机与 pi 运行时路径的单元测试。

这里不启动 pi 进程、不发网络请求，只验证"谁可以执行、什么时候需要批准、
等了多久算超时、路径对不对"这类规则。
"""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from canvas_agent import pi_manager, routes  # noqa: E402


class ToolCallStateMachineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        data_dir = Path(self.tmp.name)
        routes.DATA_DIR = data_dir
        routes.SESSION_FILE = data_dir / "sessions.json"
        routes._SESSIONS.clear()
        routes._CANVAS_INDEX.clear()
        routes._TOOL_CALLS.clear()
        self.session = routes.create_or_get_session(
            "canvas-tools-test",
            {"id": "u1", "role": "user"},
            provider="modelscope",
            model="Qwen/Qwen3-235B-A22B",
        )

    def tearDown(self):
        routes._TOOL_CALLS.clear()
        routes._SESSIONS.clear()
        routes._CANVAS_INDEX.clear()
        self.tmp.cleanup()

    def test_read_only_tool_is_not_gated(self):
        call = routes._new_tool_call(self.session, "canvas_get_state", {})
        self.assertFalse(call["needs_approval"])
        self.assertEqual(call["status"], "pending_exec")

    def test_write_tool_waits_for_approval(self):
        call = routes._new_tool_call(self.session, "canvas_create_node", {"type": "image"})
        self.assertTrue(call["needs_approval"])
        self.assertEqual(call["status"], "pending_approval")

    def test_approval_switch_off_skips_the_gate(self):
        session = dict(self.session)
        session["approval"] = False
        call = routes._new_tool_call(session, "canvas_create_node", {"type": "image"})
        self.assertFalse(call["needs_approval"])
        self.assertEqual(call["status"], "pending_exec")

    def test_unknown_tool_is_rejected(self):
        with self.assertRaises(Exception):
            routes._new_tool_call(self.session, "formatDisk", {})

    def test_call_lookup_returns_none_for_unknown_id(self):
        self.assertIsNone(routes._get_tool_call("tc_does_not_exist"))

    def test_public_view_does_not_leak_session(self):
        call = routes._new_tool_call(self.session, "canvas_get_state", {})
        public = routes._public_tool_call(call)
        self.assertNotIn("session", public)
        self.assertEqual(public["tool"], "canvas_get_state")

    def test_waiting_times_out(self):
        call = routes._new_tool_call(self.session, "canvas_create_node", {"kind": "image"})
        call["created_at"] = 0  # 假装是 1970 年创建的
        waited = routes._poll_payload(call)
        self.assertFalse(waited["ok"])
        self.assertEqual(waited["status"], "timeout")

    def test_reload_reissues_a_usable_token(self):
        old_token = self.session["token"]
        stored_id = self.session["id"]
        routes._SESSIONS.clear()
        routes._CANVAS_INDEX.clear()
        reloaded = routes.get_session(stored_id)
        self.assertIsNotNone(reloaded)
        self.assertTrue(reloaded["token"])
        self.assertIsNotNone(routes.find_session_by_token(reloaded["token"]))
        # 旧令牌没有落盘，重启后必须失效，不能悄悄复活。
        self.assertIsNone(routes.find_session_by_token(old_token))


class PiRuntimePathTests(unittest.TestCase):
    def test_bridge_and_prompt_files_exist(self):
        self.assertTrue(pi_manager.bridge_path().is_file())
        self.assertTrue(pi_manager.system_prompt_path().is_file())

    def test_backend_url_defaults_to_local_port(self):
        self.assertTrue(pi_manager.backend_base_url().startswith("http://127.0.0.1:"))

    def test_node_executable_is_found(self):
        self.assertTrue(pi_manager._node_executable(), "找不到 node.exe，画布助手无法启动")

    def test_pi_cli_is_optional_but_reported(self):
        # 没装 pi 时返回空字符串是允许的，但装了就必须指向真实文件。
        cli = pi_manager.pi_cli_path()
        if cli:
            self.assertTrue(Path(cli).is_file())


if __name__ == "__main__":
    unittest.main()