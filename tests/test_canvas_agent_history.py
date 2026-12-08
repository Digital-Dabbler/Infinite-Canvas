"""画布 Agent 会话历史与默认模型测试。

只测纯逻辑：默认模型选择、消息落库、归档/接续、历史裁剪、事件回写去重。
不连上游、不启动 pi 子进程。
"""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from canvas_agent import routes  # noqa: E402


class CanvasAgentHistoryTests(unittest.TestCase):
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

    # --- 默认模型 ---------------------------------------------------------
    def test_default_model_is_qwen4_a3b(self):
        self.assertEqual(routes.DEFAULT_MODEL, "Qwen/Qwen4-35B-A3B")
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        self.assertEqual(session["model"], "Qwen/Qwen4-35B-A3B")
        self.assertEqual(session["provider"], "modelscope")

    def test_first_chat_model_prefers_qwen4(self):
        profile = {
            "providers": [
                {"id": "bailian", "enabled": True,
                 "chat_models": ["qwen-plus", "Qwen/Qwen4-35B-A3B"]},
                {"id": "modelscope", "enabled": True,
                 "chat_models": ["MiniMax/MiniMax-M3"]},
            ]
        }
        self.assertEqual(routes._first_chat_model(profile),
                         ("bailian", "Qwen/Qwen4-35B-A3B"))

    def test_first_chat_model_skips_disabled_and_empty(self):
        self.assertIsNone(routes._first_chat_model({"providers": []}))
        self.assertIsNone(routes._first_chat_model({}))
        profile = {
            "providers": [
                {"id": "off", "enabled": False, "chat_models": ["Qwen/Qwen4-35B-A3B"]},
                {"id": "on", "enabled": True, "chat_models": ["", "MiniMax/MiniMax-M3"]},
            ]
        }
        self.assertEqual(routes._first_chat_model(profile),
                         ("on", "MiniMax/MiniMax-M3"))

    # --- 消息与标题 -------------------------------------------------------
    def test_title_comes_from_first_user_message(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        self.assertEqual(routes._session_title(session), "新对话")
        routes.append_message(session["id"], "user", "  帮我搭一套\n文生图流程，提示词先空着  ")
        routes.append_message(session["id"], "assistant", "好的，我先建两个节点。")
        session = routes.get_session(session["id"])
        self.assertEqual(routes._session_title(session), "帮我搭一套 文生图流程，提示词先空着")
        self.assertEqual(routes._message_count(session), 2)

    def test_public_session_and_summary_do_not_leak_token(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.append_message(session["id"], "user", "看看画布")
        view = routes._public_session(routes.get_session(session["id"]))
        self.assertNotIn("token", view)
        self.assertNotIn("token_hash", view)
        self.assertEqual(view["title"], "看看画布")
        self.assertEqual(view["message_count"], 1)
        self.assertIn("event_cursor", view)
        summary = routes._public_session_summary(routes.get_session(session["id"]))
        self.assertNotIn("messages", summary)
        self.assertEqual(summary["title"], "看看画布")

    # --- 归档 / 接续 ------------------------------------------------------
    def test_archive_keeps_session_and_frees_active_slot(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.append_message(session["id"], "user", "第一段对话")
        self.assertIsNotNone(routes.archive_session(session["id"]))
        self.assertIsNone(routes.find_active_session("canvas-1", 3))
        self.assertIsNotNone(routes.get_session(session["id"]))
        self.assertEqual(len(routes.list_canvas_sessions("canvas-1", 3)), 1)
        fresh = routes.create_or_get_session("canvas-1", {"id": 3})
        self.assertNotEqual(fresh["id"], session["id"])

    def test_resume_archives_current_chat(self):
        first = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.append_message(first["id"], "user", "老对话")
        routes.archive_session(first["id"])
        second = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.append_message(second["id"], "user", "新对话")

        resumed = routes.resume_session(first["id"], "canvas-1", 3)
        self.assertIsNotNone(resumed)
        self.assertNotIn("archived_at", resumed)
        self.assertEqual(routes.find_active_session("canvas-1", 3)["id"], first["id"])
        archived = routes.get_session(second["id"])
        self.assertTrue(archived.get("archived_at"))

    def test_resume_drops_empty_current_chat(self):
        first = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.append_message(first["id"], "user", "老对话")
        routes.archive_session(first["id"])
        empty = routes.create_or_get_session("canvas-1", {"id": 3})

        routes.resume_session(first["id"], "canvas-1", 3)
        self.assertIsNone(routes.get_session(empty["id"]))

    def test_resume_rejects_other_canvas(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        self.assertIsNone(routes.resume_session(session["id"], "canvas-2", 3))

    def test_history_is_trimmed_to_limit(self):
        original = routes.MAX_ARCHIVED_SESSIONS
        routes.MAX_ARCHIVED_SESSIONS = 3
        try:
            archived_ids = []
            for index in range(5):
                session = routes.create_or_get_session("canvas-1", {"id": 3})
                routes.append_message(session["id"], "user", f"第 {index} 段")
                routes.archive_session(session["id"])
                archived_ids.append(session["id"])
            rows = routes.list_canvas_sessions("canvas-1", 3)
            self.assertEqual(len(rows), 3)
            kept = {row["id"] for row in rows}
            self.assertEqual(kept, set(archived_ids[-3:]))
            self.assertIsNone(routes.get_session(archived_ids[0]))
        finally:
            routes.MAX_ARCHIVED_SESSIONS = original

    # --- 手动归档 ---------------------------------------------------------
    def test_hidden_session_leaves_list_but_keeps_messages(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.append_message(session["id"], "user", "想收起来的旧对话")
        routes.archive_session(session["id"])
        routes.hide_session(session["id"])

        self.assertEqual(routes.list_canvas_sessions("canvas-1", 3), [])
        self.assertEqual(len(routes.list_canvas_sessions("canvas-1", 3, include_hidden=True)), 1)
        kept = routes.get_session(session["id"])
        self.assertTrue(kept.get("hidden_at"))
        self.assertEqual(len(kept["messages"]), 1)

    def test_hidden_session_can_be_resumed_and_returns_to_list(self):
        first = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.append_message(first["id"], "user", "老对话")
        routes.archive_session(first["id"])
        routes.hide_session(first["id"])
        second = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.append_message(second["id"], "user", "当前对话")

        resumed = routes.resume_session(first["id"], "canvas-1", 3)
        self.assertIsNotNone(resumed)
        self.assertNotIn("hidden_at", resumed)
        self.assertIn(first["id"], [row["id"] for row in routes.list_canvas_sessions("canvas-1", 3)])
        self.assertTrue(routes.get_session(second["id"]).get("archived_at"))

    def test_hidden_flag_is_not_a_second_archive(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.hide_session(session["id"])
        summary = routes._public_session_summary(routes.get_session(session["id"]))
        self.assertTrue(summary["hidden"])
        # 当前对话仍是活跃会话：手动归档只影响历史列表，不释放 active 槽位。
        self.assertEqual(routes.find_active_session("canvas-1", 3)["id"], session["id"])

    # --- 事件回写 ---------------------------------------------------------
    def test_transcript_records_assistant_reply_once(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        events = [
            {"_seq": 1, "type": "message_update", "delta": "好"},
            {"_seq": 2, "type": "message_end",
             "message": {"role": "assistant", "content": [{"type": "text", "text": "好了。"}]}},
        ]
        routes.record_transcript_events(session["id"], events, epoch="e1")
        routes.record_transcript_events(session["id"], events, epoch="e1")
        session = routes.get_session(session["id"])
        self.assertEqual([item["content"] for item in session["messages"]], ["好了。"])

    def test_transcript_ignores_error_and_empty(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.record_transcript_events(session["id"], [
            {"_seq": 1, "type": "message_end",
             "message": {"role": "assistant", "content": "报错了", "stopReason": "error"}},
            {"_seq": 2, "type": "message_end",
             "message": {"role": "assistant", "content": "   "}},
        ], epoch="e1")
        self.assertEqual(routes.get_session(session["id"])["messages"], [])

    def test_transcript_restarts_after_runtime_epoch_changes(self):
        session = routes.create_or_get_session("canvas-1", {"id": 3})
        routes.record_transcript_events(session["id"], [
            {"_seq": 5, "type": "message_end",
             "message": {"role": "assistant", "content": "第一轮"}},
        ], epoch="e1")
        # pi 进程重启：序号回到 1，但 epoch 变了，新回复必须照常落库。
        routes.record_transcript_events(session["id"], [
            {"_seq": 1, "type": "message_end",
             "message": {"role": "assistant", "content": "第二轮"}},
        ], epoch="e2")
        messages = routes.get_session(session["id"])["messages"]
        self.assertEqual([item["content"] for item in messages], ["第一轮", "第二轮"])


if __name__ == "__main__":
    unittest.main()