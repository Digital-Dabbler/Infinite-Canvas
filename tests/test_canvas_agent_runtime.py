"""画布 Agent · pi 进程管理的纯逻辑测试。

覆盖两件容易回归的事：
1. pi 入口的查找顺序（官方安装器 ~/.pi/agent 优先，其次 npm 全局）。
2. 排队语义：忙碌时下发 followUp、停止时先清队列，以及 streaming/queued 状态。
都不启动真实 pi 进程。
"""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from canvas_agent import pi_manager, routes  # noqa: E402

CLI_BODY = "// fake pi cli\n"


def write_cli(package_dir: Path, entry: str = "dist/bundle/cli.js") -> Path:
    target = package_dir / entry
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(CLI_BODY, encoding="utf-8")
    return target


def write_package_json(package_dir: Path, bin_field) -> None:
    import json

    package_dir.mkdir(parents=True, exist_ok=True)
    (package_dir / "package.json").write_text(
        json.dumps({"name": "@earendil-works/pi-coding-agent", "bin": bin_field}),
        encoding="utf-8",
    )


class PiInstallLookupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def _managed_install(self, version: str = "1.2.3") -> Path:
        install_root = self.root / "install"
        package_dir = install_root / "releases" / version / "node_modules"
        package_dir = package_dir / "@earendil-works" / "pi-coding-agent"
        cli = write_cli(package_dir)
        (install_root / "current-version").write_text(version, encoding="utf-8")
        return install_root, cli

    def test_managed_install_is_preferred(self):
        install_root, cli = self._managed_install()
        npm_root = self.root / "npm" / "node_modules"
        write_cli(npm_root / "@earendil-works" / "pi-coding-agent")
        with mock.patch.dict("os.environ", {"CANVAS_AGENT_PI_CLI": ""}, clear=False), \
                mock.patch.object(pi_manager, "_managed_install_roots",
                                  return_value=[install_root]), \
                mock.patch.object(pi_manager, "_node_modules_roots",
                                  return_value=[npm_root]):
            resolved, managed_root = pi_manager.resolve_pi_install()
        self.assertEqual(resolved, cli)
        self.assertEqual(managed_root, install_root)

    def test_managed_install_ignores_bad_version_file(self):
        install_root, _ = self._managed_install()
        (install_root / "current-version").write_text("../escape", encoding="utf-8")
        # 版本号非法时不能顺着路径往外跑，只能退回 npm 那份
        npm_root = self.root / "npm" / "node_modules"
        cli = write_cli(npm_root / "@earendil-works" / "pi-coding-agent")
        with mock.patch.dict("os.environ", {"CANVAS_AGENT_PI_CLI": ""}, clear=False), \
                mock.patch.object(pi_manager, "_managed_install_roots",
                                  return_value=[install_root]), \
                mock.patch.object(pi_manager, "_node_modules_roots",
                                  return_value=[npm_root]):
            resolved, managed_root = pi_manager.resolve_pi_install()
        self.assertEqual(resolved, cli)
        self.assertIsNone(managed_root)

    def test_package_bin_fallback_when_bundle_missing(self):
        package_dir = self.root / "pkg"
        cli = write_cli(package_dir, "dist/cli.js")
        write_package_json(package_dir, {"pi": "dist/cli.js"})
        self.assertEqual(pi_manager._package_cli(package_dir), cli)

    def test_package_bin_cannot_escape_package_dir(self):
        package_dir = self.root / "pkg"
        package_dir.mkdir(parents=True)
        outside = self.root / "outside.js"
        outside.write_text("nope", encoding="utf-8")
        write_package_json(package_dir, {"pi": "../outside.js"})
        self.assertIsNone(pi_manager._package_cli(package_dir))

    def test_missing_pi_raises_readable_error(self):
        with mock.patch.dict("os.environ", {"CANVAS_AGENT_PI_CLI": ""}, clear=False), \
                mock.patch.object(pi_manager, "_managed_install_roots",
                                  return_value=[self.root / "nope"]), \
                mock.patch.object(pi_manager, "_node_modules_roots", return_value=[]):
            with self.assertRaises(pi_manager.PiError) as ctx:
                pi_manager.resolve_pi_install()
        self.assertIn("没找到 pi", str(ctx.exception))

    def test_routes_health_helper_swallows_missing_pi(self):
        with mock.patch.object(pi_manager, "resolve_pi_install",
                               side_effect=pi_manager.PiError("没找到 pi")):
            self.assertIsNone(routes._pi_cli_path())


class FakeProc:
    def poll(self):
        return None


class RuntimeQueueTests(unittest.TestCase):
    def setUp(self):
        self.commands = []
        self.runtime = pi_manager.PiRuntime(
            session_id="s1", token="t", provider="canvas-project", model="canvas-agent")
        self.runtime.proc = FakeProc()
        self.runtime.dead = False
        self.runtime.send = self._send  # type: ignore[assignment]

    def _send(self, command, timeout=None):
        self.commands.append(dict(command))
        return {}

    def test_idle_prompt_still_carries_follow_up(self):
        payload = self.runtime.prompt("你好")
        self.assertFalse(payload)
        self.assertEqual(self.commands[-1]["type"], "prompt")
        self.assertEqual(self.commands[-1]["message"], "你好")
        # pi 空闲时会忽略这个字段，带上它才能让"忙时"也不报错
        self.assertEqual(self.commands[-1]["streamingBehavior"], "followUp")

    def test_prompt_while_streaming_reports_queued(self):
        self.runtime._streaming = True
        queued = self.runtime.prompt("再改一下标题")
        self.assertTrue(queued)
        self.assertEqual(self.commands[-1]["streamingBehavior"], "followUp")

    def test_abort_clears_queue_before_aborting(self):
        self.runtime._queued = 2
        self.runtime.abort()
        kinds = [command["type"] for command in self.commands]
        self.assertEqual(kinds, ["clear_queue", "abort"])
        self.assertEqual(self.runtime.queued(), 0)

    def test_events_track_streaming_and_queue_depth(self):
        self.runtime._push({"type": "agent_start"})
        self.assertTrue(self.runtime.busy())
        self.runtime._push({"type": "queue_update", "steering": [], "followUp": ["a", "b"]})
        self.assertEqual(self.runtime.queued(), 2)
        self.runtime._push({"type": "queue_update", "steering": [], "followUp": []})
        self.assertEqual(self.runtime.queued(), 0)
        self.runtime._push({"type": "agent_end"})
        self.assertFalse(self.runtime.busy())
        self.assertIn("streaming", self.runtime.status())
        self.assertIn("queued", self.runtime.status())


if __name__ == "__main__":
    unittest.main()