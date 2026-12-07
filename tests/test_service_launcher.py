"""启动器（tools/launcher）的回归测试。

覆盖四件事：

1. 双击入口与 VBS 是纯 ASCII，路径全部运行时推导（不写死盘符）。
2. 台账/自启逻辑只写调用方给的目录，绝不碰真实启动文件夹。
3. 端口被其它程序占用时既不抢占也不终止（本机曾因 taskkill 卡死 60~120 秒）。
4. 控制台真实起一个进程：健康检查、状态、CSRF 拦截、退出都能跑通。
"""

import ast
import http.client
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TESTS_DIR)
LAUNCHER_DIR = os.path.join(ROOT, "tools", "launcher")

# 测试期间把状态/日志/自启全部重定向到临时目录，避免污染本机真实启动项。
_TEST_DIR = tempfile.mkdtemp(prefix="ic-launcher-test-")
os.environ["IC_LAUNCHER_DIR"] = os.path.join(_TEST_DIR, "logs")
os.environ["IC_STARTUP_DIR"] = os.path.join(_TEST_DIR, "startup")
# 注册表回退也指向测试专用键，绝不碰真实的 HKCU Run。
_RUN_KEY = r"Software\InfiniteCanvasLauncherTest\Run"
os.environ["IC_AUTOSTART_RUN_KEY"] = _RUN_KEY

sys.path.insert(0, LAUNCHER_DIR)
import service  # noqa: E402


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def read_file(name: str) -> str:
    with open(os.path.join(LAUNCHER_DIR, name), "r", encoding="utf-8") as handle:
        return handle.read()


def read_bytes(path: str) -> bytes:
    with open(path, "rb") as handle:
        return handle.read()


class _ForeignHandler(BaseHTTPRequestHandler):
    """一个"不是无限画布"的 HTTP 服务，模拟端口被别的程序占用。"""

    def do_GET(self):  # noqa: N802
        body = b"<html><title>Some Other App</title><h1>hello</h1></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        return


def start_foreign_server():
    port = free_port()
    server = ThreadingHTTPServer(("127.0.0.1", port), _ForeignHandler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    return server, port


def http_request(port: int, path: str, method: str = "GET", body: dict | None = None, headers: dict | None = None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        payload = None if body is None else json.dumps(body).encode("utf-8")
        merged = dict(headers or {})
        if payload is not None:
            merged.setdefault("Content-Type", "application/json")
        connection.request(method, path, body=payload, headers=merged)
        response = connection.getresponse()
        raw = response.read()
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            data = {"raw": raw.decode("utf-8", "replace")}
        return response.status, data
    finally:
        connection.close()


def wait_http(port: int, path: str, timeout: float = 20.0) -> dict:
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        try:
            status, data = http_request(port, path)
            if status == 200:
                return data
            last = "HTTP %d" % status
        except OSError as exc:
            last = str(exc)
        time.sleep(0.15)
    raise AssertionError("等待 http://127.0.0.1:%d%s 超时：%s" % (port, path, last))


class EntryTests(unittest.TestCase):
    def test_entry_vbs_is_ascii_and_derives_repo_at_runtime(self):
        raw = read_bytes(os.path.join(ROOT, "启动器.vbs"))
        text = raw.decode("ascii")
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "VBS 不能带 BOM")
        self.assertIn("GetParentFolderName", text)
        self.assertIn(r"console-port.txt", text)
        self.assertIn("api/health", text)
        self.assertIn("ShellExecute", text)
        self.assertNotIn("C:\\AI", text, "VBS 不能写死本机路径")

    def test_entry_starts_console_without_slow_shell_run(self):
        """WScript.Shell.Run 在本机会把子进程拖住约 3 秒（实测，窗口样式无关），
        双击入口会看起来像卡死；必须用 Exec 启动 pythonw。"""
        text = read_bytes(os.path.join(ROOT, "启动器.vbs")).decode("ascii")
        self.assertIn("shell.Exec(", text)
        self.assertNotIn("shell.Run", text)

    def test_no_batch_entry(self):
        """cmd.exe 一定会给 .bat 分配控制台窗口，双击时黑框一闪就是它。
        入口只能是 .vbs（wscript 无窗口），不允许再出现批处理入口。"""
        self.assertFalse(os.path.exists(os.path.join(ROOT, "启动器.bat")))
        entries = [name for name in os.listdir(ROOT) if name.lower().endswith(".bat")]
        for name in entries:
            text = read_bytes(os.path.join(ROOT, name)).decode("ascii", "replace")
            self.assertNotIn("console.py", text, "%s 不应直接拉起控制台" % name)

    def test_helper_console_windows_are_hidden(self):
        """pythonw 没有控制台，netstat 子进程会各自获得一个新窗口；面板每 2.5
        秒轮询一次状态，用户看到的就是连续闪一下的黑框。必须带
        CREATE_NO_WINDOW。"""
        source = read_file("service.py")
        self.assertIn("CREATE_NO_WINDOW", source)
        self.assertIn("creationflags=flags", source)

    def test_console_start_path_does_not_tcp_probe_ports(self):
        """连一个没人监听的 loopback 端口要约 2 秒才被拒绝：启动路径必须先
        用一次 netstat 圈出监听端口，不能逐个 connect 试探。"""
        source = read_file("console.py")
        self.assertIn("service.listening_ports", source)
        self.assertNotIn("connect_ex", source)
        self.assertNotIn("_port_accepting", source)

    def test_console_html_calls_every_endpoint(self):
        text = read_file("console.html")
        for endpoint in (
            "/api/status",
            "/api/logs",
            "/api/service/start",
            "/api/service/stop",
            "/api/service/restart",
            "/api/autostart",
            "/api/console/quit",
        ):
            self.assertIn(endpoint, text)
        self.assertIn("x-ic-console", text)
        self.assertIn("启动器", text)

    def test_console_binds_loopback_only(self):
        source = read_file("console.py")
        self.assertIn('service.CONSOLE_HOST', source)
        self.assertNotIn("0.0.0.0", source)
        self.assertIn("47925", read_file("service.py"))

    def test_modules_only_use_stdlib(self):
        allowed = {
            "__future__",
            "ast",
            "ctypes",
            "ctypes.wintypes",
            "datetime",
            "http",
            "http.client",
            "http.server",
            "json",
            "os",
            "service",
            "socket",
            "subprocess",
            "sys",
            "threading",
            "time",
            "urllib",
            "urllib.parse",
            "winreg",
        }
        for name in ("service.py", "console.py"):
            tree = ast.parse(read_file(name))
            found = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    found.update(alias.name for alias in node.names)
                elif isinstance(node, ast.ImportFrom):
                    found.add(node.module or "")
            unknown = {item for item in found if item.split(".")[0] not in {a.split(".")[0] for a in allowed}}
            self.assertFalse(unknown, "%s 引入了第三方依赖：%s" % (name, unknown))


class NetstatParseTests(unittest.TestCase):
    SAMPLE = """
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4242
  TCP    192.168.6.28:3000      192.168.6.28:6417      ESTABLISHED     4242
  TCP    192.168.6.28:3000      192.168.6.28:4879      TIME_WAIT       0
  TCP    192.168.6.28:14537     192.168.6.28:3000      SYN_SENT        3768
  TCP    [::]:3000              [::]:0                 LISTENING       4242
  TCP    0.0.0.0:3001           0.0.0.0:0              LISTENING       9999
"""

    def test_only_listening_rows_count(self):
        self.assertEqual(service._parse_netstat(self.SAMPLE, 3000), [4242])
        self.assertEqual(service._parse_netstat(self.SAMPLE, 3001), [9999])
        # TIME_WAIT 残留（PID 0）与 SYN_SENT 客户端都不算占用
        self.assertEqual(service._parse_netstat(self.SAMPLE, 14537), [])


class SignatureTests(unittest.TestCase):
    def test_login_redirect_counts_as_ours(self):
        probe = {"ok": True, "status": 307, "location": "/static/login.html", "body": ""}
        self.assertTrue(service.looks_like_infinite_canvas(probe))

    def test_page_title_counts_as_ours(self):
        probe = {"ok": True, "status": 200, "location": "", "body": "<title>Infinite Canvas</title>"}
        self.assertTrue(service.looks_like_infinite_canvas(probe))

    def test_other_app_is_not_ours(self):
        probe = {"ok": True, "status": 200, "location": "", "body": "<title>ComfyUI</title>"}
        self.assertFalse(service.looks_like_infinite_canvas(probe))
        self.assertFalse(service.looks_like_infinite_canvas({"ok": False}))

    def test_project_image_detection(self):
        self.assertTrue(service.is_project_image(os.path.join(ROOT, "python", "python.exe")))
        self.assertFalse(service.is_project_image(r"C:\Windows\System32\cmd.exe"))
        self.assertFalse(service.is_project_image(""))


class AsyncStateTests(unittest.TestCase):
    def test_tail_lines_reads_tail(self):
        path = os.path.join(_TEST_DIR, "tail.log")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("a\nb\nc\n")
        self.assertEqual(service.tail_lines(path, limit=2), ["b", "c"])
        self.assertEqual(service.tail_lines(os.path.join(_TEST_DIR, "missing.log")), [])

    def test_autostart_writes_and_removes_ascii_vbs(self):
        directory = os.path.join(_TEST_DIR, "startup-case")
        os.makedirs(directory, exist_ok=True)
        result = service.set_autostart(True, directory=directory)
        self.assertTrue(result["ok"], result)
        path = os.path.join(directory, service.AUTOSTART_NAME)
        self.assertTrue(os.path.exists(path))
        text = read_bytes(path).decode("ascii")
        self.assertIn("service.py", text)
        self.assertIn("--ensure", text)
        self.assertIn("pythonw", text)
        self.assertIn("WScript.Sleep", text)
        self.assertTrue(service.autostart_info(directory)["enabled"])
        service.set_autostart(False, directory=directory)
        self.assertFalse(os.path.exists(path))
        self.assertFalse(service.autostart_info(directory)["enabled"])

    def test_autostart_falls_back_to_registry(self):
        """启动文件夹被拦时退回 HKCU Run：通道可以变，开关必须真的打开。

        注册表用替身验证逻辑（真实 HKCU 在某些沙箱里不可写，不能拿环境当断言）。
        """
        blocker = os.path.join(_TEST_DIR, "blocker-file")
        with open(blocker, "w", encoding="ascii") as handle:
            handle.write("not a directory")
        blocked_dir = os.path.join(blocker, "startup")
        stored = []

        with unittest.mock.patch.object(service, "_write_run_value", lambda command: stored.append(command)), \
                unittest.mock.patch.object(service, "_read_run_value", lambda: stored[-1] if stored else ""), \
                unittest.mock.patch.object(service, "_delete_run_value", lambda: bool(stored.clear()) or False), \
                unittest.mock.patch.object(service, "_shell_install", lambda directory="": (False, "模拟：资源管理器不可用")):
            result = service.set_autostart(True, directory=blocked_dir)
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["autostart"]["mechanism"], "run")
            self.assertTrue(result["autostart"]["enabled"])
            self.assertTrue(stored and "--ensure" in stored[-1])
            self.assertIn("pythonw", stored[-1].lower())

            result = service.set_autostart(False, directory=blocked_dir)
            self.assertTrue(result["ok"], result)
            self.assertFalse(result["autostart"]["enabled"])
            self.assertEqual(stored, [])

    def test_autostart_falls_back_to_explorer_shell(self):
        """启动文件夹被低完整性拦住时，改由 explorer.exe 代写快捷方式。

        真实场景：进程是 Low IL，Startup 是 Medium，写文件必然 Access denied；
        Shell.Application 的 CopyHere 在 explorer 进程里执行，因此能落地。
        这里用替身模拟成功落盘，验证通道顺序与最终状态。
        """
        directory = os.path.join(_TEST_DIR, "startup-shell")
        os.makedirs(directory, exist_ok=True)
        lnk = service.shortcut_path(directory)

        def fake_shell(directory=""):
            with open(lnk, "w", encoding="ascii") as handle:
                handle.write("stub lnk")
            return True, ""

        def refuse(*args, **kwargs):
            raise PermissionError(13, "拒绝访问", service.autostart_path(directory))

        with unittest.mock.patch.object(service, "_write_startup_script", refuse), \
                unittest.mock.patch.object(service, "_shell_install", fake_shell), \
                unittest.mock.patch.object(service, "_read_run_value", lambda: ""), \
                unittest.mock.patch.object(service, "_write_run_value", lambda command: None), \
                unittest.mock.patch.object(service, "_delete_run_value", lambda: False):
            result = service.set_autostart(True, directory=directory)
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["autostart"]["mechanism"], "shortcut")
            self.assertTrue(result["autostart"]["enabled"])
            self.assertTrue(os.path.exists(lnk))

            result = service.set_autostart(False, directory=directory)
            self.assertTrue(result["ok"], result)
            self.assertFalse(os.path.exists(lnk))
            self.assertFalse(result["autostart"]["enabled"])

    def test_shell_autostart_goes_through_explorer_without_pipes(self):
        """代写通道的静态约束：走 Shell.Application 的 CopyHere，且不依赖管道。"""
        source = read_bytes(os.path.join(os.path.dirname(service.__file__), "service.py")).decode("utf-8")
        self.assertIn("Shell.Application", source)
        self.assertIn("CopyHere", source)
        self.assertIn("0x14", source)
        self.assertIn('"-File"', source)
        self.assertIn("stdout=subprocess.DEVNULL", source)
        self.assertIn("autostart.ps1", source)

    def test_manual_command_and_shortcut_detection(self):
        """两条通道都被拦时给用户的手动命令：生成启动快捷方式，且能被识别/关闭清理。"""
        directory = os.path.join(_TEST_DIR, "startup-lnk")
        os.makedirs(directory, exist_ok=True)
        command = service.manual_command(directory)
        self.assertIn("CreateShortcut", command)
        self.assertIn("--ensure", command)
        self.assertIn("pythonw", command.lower())

        lnk = service.shortcut_path(directory)
        with open(lnk, "w", encoding="ascii") as handle:  # 只验证识别与清理，不真跑 COM
            handle.write("stub")
        info = service.autostart_info(directory)
        self.assertTrue(info["enabled"])
        self.assertEqual(info["mechanism"], "shortcut")
        self.assertEqual(info["name"], "无限画布服务.lnk")
        self.assertTrue(info["path"].endswith("无限画布服务.lnk"))

        result = service.set_autostart(False, directory=directory)
        self.assertTrue(result["ok"], result)
        self.assertFalse(os.path.exists(lnk))
        self.assertFalse(service.autostart_info(directory)["enabled"])

    def test_emit_survives_missing_stdout(self):
        """pythonw 没有控制台时 sys.stdout 是 None：print 会抛 AttributeError 把进程带走。"""
        original = sys.stdout
        sys.stdout = None
        try:
            service.emit({"ok": True, "port": 47925})
            service.emit("plain text line")
            service.log("没有控制台也要能写日志")
        finally:
            sys.stdout = original


class ForeignPortTests(unittest.TestCase):
    def setUp(self):
        self.server, self.port = start_foreign_server()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_status_reports_blocked_without_claiming_it(self):
        status = service.service_status(self.port)
        self.assertFalse(status["running"])
        self.assertTrue(status["portBusy"])
        self.assertEqual(status["status"], "blocked")

    def test_start_refuses_foreign_port(self):
        result = service.start_service(self.port)
        self.assertFalse(result["ok"])
        self.assertIn("占用", result["error"])
        # 仍然活着
        self.assertEqual(http_request(self.port, "/")[0], 200)

    def test_stop_refuses_foreign_port(self):
        result = service.stop_service(self.port, timeout=1.0)
        self.assertFalse(result["ok"])
        self.assertIn("没有终止", result["error"])
        self.assertEqual(http_request(self.port, "/")[0], 200)


class ConsoleProcessTests(unittest.TestCase):
    """真的起一个 console.py 子进程，验证面板背后的接口。"""

    def setUp(self):
        self.console_port = free_port()
        self.service_port = free_port()
        self.state_dir = os.path.join(_TEST_DIR, "console-state")
        self.startup_dir = os.path.join(_TEST_DIR, "console-startup")
        os.makedirs(self.state_dir, exist_ok=True)
        os.makedirs(self.startup_dir, exist_ok=True)
        env = dict(os.environ)
        env.update(
            {
                "IC_CONSOLE_PORT": str(self.console_port),
                "IC_SERVICE_PORT": str(self.service_port),
                "IC_LAUNCHER_DIR": self.state_dir,
                "IC_STARTUP_DIR": self.startup_dir,
            }
        )
        self.process = subprocess.Popen(
            [sys.executable, os.path.join(LAUNCHER_DIR, "console.py")],
            cwd=ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )

    def _stop_console(self):
        process = getattr(self, "process", None)
        if process is None:
            return
        if process.poll() is None:
            process.kill()
        try:
            process.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
        self.process = None

    def tearDown(self):
        self._stop_console()

    def test_health_status_csrf_and_quit(self):
        health = wait_http(self.console_port, "/api/health")
        self.assertTrue(health["console"])
        self.assertEqual(health["port"], self.console_port)

        status, data = http_request(self.console_port, "/api/status")
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["service"]["port"], self.service_port)
        self.assertFalse(data["service"]["running"])
        self.assertEqual(data["console"]["port"], self.console_port)
        self.assertIn("autostart", data)
        self.assertIsInstance(data["lan"], list)

        status, data = http_request(self.console_port, "/api/logs?tail=10")
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])

        # 没有 CSRF 头的写操作必须被拒绝
        status, data = http_request(self.console_port, "/api/service/stop", method="POST", body={})
        self.assertEqual(status, 403)
        self.assertIn("x-ic-console", data["error"])

        # 带头的空停止是安全的：没有监听者就直接返回 alreadyStopped
        status, data = http_request(
            self.console_port,
            "/api/service/stop",
            method="POST",
            body={},
            headers={"x-ic-console": "1"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])

        status, data = http_request(
            self.console_port,
            "/api/console/quit",
            method="POST",
            body={},
            headers={"x-ic-console": "1"},
        )
        self.assertEqual(status, 200)
        self.process.wait(timeout=10)
        self.assertEqual(self.process.returncode, 0)

    def test_autostart_needs_explicit_boolean(self):
        """缺字段不能当成"关闭"：否则一次坏请求就会把用户的开关悄悄关掉。"""
        wait_http(self.console_port, "/api/health")
        headers = {"x-ic-console": "1"}

        status, data = http_request(self.console_port, "/api/autostart", method="POST", body={}, headers=headers)
        self.assertEqual(status, 400)
        self.assertIn("enabled", data["error"])

        status, data = http_request(
            self.console_port, "/api/autostart", method="POST", body={"enabled": True}, headers=headers
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["autostart"]["enabled"])
        target = os.path.join(self.startup_dir, data["autostart"]["name"])
        self.assertTrue(os.path.exists(target), "开关打开后应写入启动文件夹")
        with open(target, encoding="ascii") as handle:
            script = handle.read()
        self.assertIn("--ensure", script)
        self.assertNotIn("console.py", script, "自启只拉服务，不应顺带拉起面板")

        status, data = http_request(
            self.console_port, "/api/autostart", method="POST", body={"enabled": False}, headers=headers
        )
        self.assertEqual(status, 200)
        self.assertFalse(os.path.exists(target))

    def test_second_console_heals_port_file(self):
        """面板已在跑时再来一次：只自愈端口文件，不抢端口、不重复监听。"""
        wait_http(self.console_port, "/api/health")
        port_file = os.path.join(self.state_dir, "console-port.txt")
        self.assertTrue(os.path.exists(port_file))
        os.remove(port_file)

        env = dict(os.environ)
        env.update(
            {
                "IC_CONSOLE_PORT": str(self.console_port),
                "IC_SERVICE_PORT": str(self.service_port),
                "IC_LAUNCHER_DIR": self.state_dir,
                "IC_STARTUP_DIR": self.startup_dir,
            }
        )
        second = subprocess.run(
            [sys.executable, os.path.join(LAUNCHER_DIR, "console.py")],
            cwd=ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=30,
        )
        self.assertEqual(second.returncode, 0, second.stdout.decode("utf-8", "replace"))
        payload = json.loads(second.stdout.decode("utf-8", "replace").strip().splitlines()[-1])
        self.assertTrue(payload["alreadyRunning"])
        self.assertEqual(payload["port"], self.console_port)
        with open(port_file, "r", encoding="ascii") as handle:
            self.assertEqual(handle.read().strip(), str(self.console_port))
        # 原控制台仍在服务，没有被抢占或替换
        self.assertEqual(http_request(self.console_port, "/api/health")[0], 200)
        self.assertIsNone(self.process.poll())

    def test_console_refuses_occupied_port(self):
        self._stop_console()  # 先关掉本用例起的控制台，占用同一个端口
        self.server, occupied = start_foreign_server()
        try:
            env = dict(os.environ)
            env.update({"IC_CONSOLE_PORT": str(occupied), "IC_LAUNCHER_DIR": self.state_dir})
            process = subprocess.run(
                [sys.executable, os.path.join(LAUNCHER_DIR, "console.py")],
                cwd=ROOT,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=30,
            )
            self.assertNotEqual(process.returncode, 0)
            payload = json.loads(process.stdout.decode("utf-8", "replace").strip().splitlines()[-1])
            self.assertFalse(payload["ok"])
        finally:
            self.server.shutdown()
            self.server.server_close()


class ServiceStartCommandTests(unittest.TestCase):
    """启动命令与局域网地址。

    Windows 防火墙的入站规则按可执行文件完整路径记录，python.exe 与
    pythonw.exe 是两条独立规则：启动器若用 pythonw.exe 拉起服务，本机
    127.0.0.1 正常但局域网会被拦（用户实测过）。
    """

    class _FakeProcess:
        pid = 24680

        def poll(self):
            return None

    def test_start_uses_console_interpreter_for_firewall(self):
        captured = {}

        def fake_popen(args, **kwargs):
            captured["args"] = list(args)
            captured["kwargs"] = dict(kwargs)
            return self._FakeProcess()

        with unittest.mock.patch.object(service, "_check_can_start", lambda port: (True, "")), \
                unittest.mock.patch.object(service, "_update_state", lambda **changes: {}), \
                unittest.mock.patch.object(service, "_wait_ready", lambda port, process, timeout: (True, "")), \
                unittest.mock.patch.object(service, "process_start_epoch", lambda pid: 0.0), \
                unittest.mock.patch.object(service, "service_status", lambda port=0: {"running": True}), \
                unittest.mock.patch.object(service, "lan_urls", lambda port=0: ["http://192.168.9.86:3000/"]), \
                unittest.mock.patch.object(service.subprocess, "Popen", fake_popen):
            result = service.start_service(3000)

        self.assertTrue(result["ok"], result)
        self.assertEqual(result["pid"], self._FakeProcess.pid)
        executable = captured["args"][0]
        self.assertTrue(executable.lower().endswith("python.exe"), executable)
        self.assertNotIn("pythonw", executable.lower())
        self.assertTrue(captured["args"][1].lower().endswith("main.py"))
        self.assertEqual(captured["kwargs"]["cwd"], service.BASE_DIR)
        self.assertTrue(captured["kwargs"]["creationflags"] & service.DETACHED_PROCESS)

    def test_lan_urls_prefers_default_route_address(self):
        with unittest.mock.patch.object(service, "primary_lan_ipv4", lambda: "192.168.9.86"):
            self.assertEqual(service.lan_urls(3000), ["http://192.168.9.86:3000/"])

    def test_lan_urls_falls_back_and_filters_loopback_and_apipa(self):
        infos = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.10.20", 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.9.86", 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.9.86", 0)),
        ]
        stub = type("StubSocketModule", (), {})()
        stub.AF_INET = socket.AF_INET
        stub.SOCK_DGRAM = socket.SOCK_DGRAM
        stub.gethostname = lambda: "test-host"
        stub.getaddrinfo = lambda *args, **kwargs: infos
        with unittest.mock.patch.object(service, "primary_lan_ipv4", lambda: ""), \
                unittest.mock.patch.object(service, "socket", stub):
            self.assertEqual(service.lan_urls(3000), ["http://192.168.9.86:3000/"])

    def test_primary_lan_ipv4_ignores_unreachable_addresses(self):
        class StubSocket:
            def __init__(self, address):
                self._address = address

            def connect(self, target):
                return None

            def getsockname(self):
                return (self._address, 53000)

            def close(self):
                return None

        def make_stub(address):
            stub = type("StubSocketModule", (), {})()
            stub.AF_INET = socket.AF_INET
            stub.SOCK_DGRAM = socket.SOCK_DGRAM
            stub.socket = lambda *args, **kwargs: StubSocket(address)
            return stub

        with unittest.mock.patch.object(service, "socket", make_stub("192.168.9.86")):
            self.assertEqual(service.primary_lan_ipv4(), "192.168.9.86")
        with unittest.mock.patch.object(service, "socket", make_stub("127.0.0.1")):
            self.assertEqual(service.primary_lan_ipv4(), "")
        with unittest.mock.patch.object(service, "socket", make_stub("169.254.1.5")):
            self.assertEqual(service.primary_lan_ipv4(), "")

    def test_primary_lan_ipv4_survives_offline_machine(self):
        class OfflineSocket:
            def connect(self, target):
                raise OSError("network is unreachable")

            def close(self):
                return None

        stub = type("StubSocketModule", (), {})()
        stub.AF_INET = socket.AF_INET
        stub.SOCK_DGRAM = socket.SOCK_DGRAM
        stub.socket = lambda *args, **kwargs: OfflineSocket()
        with unittest.mock.patch.object(service, "socket", stub):
            self.assertEqual(service.primary_lan_ipv4(), "")


def tearDownModule():
    shutil.rmtree(_TEST_DIR, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()