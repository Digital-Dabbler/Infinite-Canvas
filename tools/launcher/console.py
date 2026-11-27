"""Infinite Canvas 启动器控制台。

控制台只是遥控器：它监听 ``127.0.0.1`` 的一个随机小端口，把 ``console.html``
发给默认浏览器，并在面板上调用 ``service.py`` 启停真正的服务进程。关掉浏览器
或退出控制台都不会影响 ``main.py``。

为什么不是 Electron / WebView2：本项目没有 Node、也没有原生窗口依赖，内置的
Python 3.10 标准库足够；浏览器面板还顺带解决了高 DPI、输入法和复制粘贴。

安全边界：

* 只绑定 ``127.0.0.1``，局域网内其它机器访问不到。
* 所有写操作都要求 ``x-ic-console: 1`` 请求头；浏览器跨站请求带不上自定义头，
  能挡掉 CSRF（同参考实现 oip-daemon）。
* 端口被别的程序占用时不抢占、不终止，只报告。
"""

from __future__ import annotations

import http.server
import json
import os
import sys
import threading
import time
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import service  # noqa: E402  (必须在本目录下才能导入)

HOST = service.CONSOLE_HOST
PORTS = service.CONSOLE_PORTS
HTML_PATH = os.path.join(service.LAUNCHER_DIR, "console.html")
CONSOLE_LOG = service.CONSOLE_LOG
PORT_FILE = service.CONSOLE_PORT_FILE

_server: "ConsoleServer | None" = None
_console_port = 0


class ConsoleServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    # Windows 的 SO_REUSEADDR 允许"偷占"别人已经在监听的端口（与 Linux 相反），
    # 所以这里必须关掉；端口冲突时宁可换下一个端口或明确报错。
    allow_reuse_address = False
    console_port = 0


def log(message: str) -> None:
    service.log(message, name="console.log")


# ------------------------------------------------------------------ HTTP 工具


def _json_bytes(payload) -> bytes:
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


def _read_json_body(handler: http.server.BaseHTTPRequestHandler) -> dict:
    length = int(handler.headers.get("Content-Length") or 0)
    if length <= 0:
        return {}
    if length > 64 * 1024:
        raise ValueError("请求体过大")
    raw = handler.rfile.read(length)
    try:
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise ValueError("请求体不是合法 JSON：%s" % exc)
    return data if isinstance(data, dict) else {}


def _probe_console(port: int, timeout: float = 0.8) -> dict:
    """探测某端口上是不是已经有一个控制台在跑。"""
    try:
        import http.client

        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            connection.request("GET", "/api/health", headers={"User-Agent": "infinite-canvas-launcher"})
            response = connection.getresponse()
            body = response.read(4096).decode("utf-8", "replace")
            if response.status != 200:
                return {}
            data = json.loads(body)
            return data if data.get("console") else {}
        finally:
            connection.close()
    except (OSError, ValueError, http.client.HTTPException):
        return {}


def _read_port_file() -> int:
    try:
        with open(PORT_FILE, "r", encoding="ascii", errors="replace") as handle:
            return int(handle.read().strip())
    except (OSError, ValueError):
        return 0


def _find_running_console() -> int:
    # 先用一次 netstat 圈出"确实有进程在监听"的候选，再对它们发 HTTP。
    # 不能直接挨个探测：本机连一个已关闭的 loopback 端口要 2 秒才被拒绝，
    # 十个端口就是二十秒（双击入口会像卡死）。
    saved = _read_port_file()
    candidates = [saved] if saved else []
    candidates += [port for port in PORTS if port not in candidates]
    listening = service.listening_ports(candidates)
    for port in candidates:
        if port in listening and _probe_console(port):
            return port
    return 0


def _console_payload() -> dict:
    status = service.service_status()
    return {
        "ok": True,
        "console": {
            "port": _console_port,
            "pid": os.getpid(),
            "url": "http://127.0.0.1:%d/" % _console_port,
            "logPath": service.log_dir_rel(CONSOLE_LOG),
        },
        "service": status,
        "autostart": service.autostart_info(),
        "lan": service.lan_urls(),
        "now": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "InfiniteCanvasLauncher/2.0"
    protocol_version = "HTTP/1.1"

    # ---------------------------------------------------------- 响应封装

    def _send(self, status: int, body: bytes, content_type: str, extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, payload, status: int = 200) -> None:
        self._send(status, _json_bytes(payload), "application/json; charset=utf-8")

    def _html(self, path: str) -> None:
        try:
            with open(path, "rb") as handle:
                body = handle.read()
        except OSError:
            self._json({"ok": False, "error": "找不到控制台页面：%s" % path}, 500)
            return
        self._send(200, body, "text/html; charset=utf-8")

    def _error(self, message: str, status: int = 400) -> None:
        self._json({"ok": False, "error": message}, status)

    # ---------------------------------------------------------- 请求校验

    def _guard_write(self) -> bool:
        if self.headers.get(service.CSRF_HEADER) != "1":
            self._error("缺少 %s 请求头，已拒绝" % service.CSRF_HEADER, 403)
            return False
        origin = self.headers.get("Origin") or ""
        if origin and not origin.startswith(("http://127.0.0.1:", "http://localhost:")):
            self._error("来源不可信：%s" % origin, 403)
            return False
        return True

    # ---------------------------------------------------------------- GET

    def do_GET(self) -> None:  # noqa: N802 (http.server 的约定)
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)
        if path in ("/", "/index.html", "/console.html"):
            self._html(HTML_PATH)
        elif path == "/api/health":
            self._json({"ok": True, "console": True, "port": _console_port})
        elif path == "/api/status":
            self._json(_console_payload())
        elif path == "/api/logs":
            try:
                tail = max(1, min(int((query.get("tail") or ["200"])[0]), 2000))
            except ValueError:
                tail = 200
            name = (query.get("name") or ["service"])[0]
            path_on_disk = CONSOLE_LOG if name == "console" else service.SERVICE_LOG
            lines = service.tail_lines(path_on_disk, limit=tail)
            try:
                size = os.path.getsize(path_on_disk)
            except OSError:
                size = 0
            self._json(
                {
                    "ok": True,
                    "name": name,
                    "path": path_on_disk,
                    "relative": service.log_dir_rel(path_on_disk),
                    "size": size,
                    "lines": lines,
                }
            )
        elif path == "/favicon.ico":
            self._send(204, b"", "image/x-icon")
        else:
            self._error("未知接口：%s" % path, 404)

    # --------------------------------------------------------------- POST

    def do_POST(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        if not self._guard_write():
            return
        try:
            body = _read_json_body(self)
        except ValueError as exc:
            self._error(str(exc), 400)
            return
        try:
            if path == "/api/service/start":
                self._json(service.start_service())
            elif path == "/api/service/stop":
                self._json(service.stop_service())
            elif path == "/api/service/restart":
                self._json(service.restart_service())
            elif path == "/api/autostart":
                # 缺字段就当成"关闭"会把用户的开关悄悄关掉，必须显式拒绝。
                enabled = body.get("enabled")
                if not isinstance(enabled, bool):
                    self._error("/api/autostart 需要 enabled 布尔值", 400)
                    return
                result = service.set_autostart(enabled)
                payload = _console_payload()
                payload["ok"] = bool(result.get("ok"))
                if not result.get("ok"):
                    payload["error"] = result.get("error")
                self._json(payload, 200 if result.get("ok") else 500)
            elif path == "/api/console/quit":
                self._json({"ok": True, "message": "控制台已退出，服务仍在后台运行"})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            else:
                self._error("未知接口：%s" % path, 404)
        except Exception as exc:  # 遥控器不能因为一次异常就把整个面板打挂
            log("请求失败 %s：%s: %s" % (path, type(exc).__name__, exc))
            self._json({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}, 500)

    # -------------------------------------------------------------- 杂项

    def log_message(self, fmt: str, *args) -> None:  # 静默：面板每 2.5 秒轮询
        return

    def log_error(self, fmt: str, *args) -> None:
        log("HTTP 错误：" + (fmt % args))


def _write_port_file(port: int) -> None:
    try:
        os.makedirs(os.path.dirname(PORT_FILE), exist_ok=True)
        with open(PORT_FILE, "w", encoding="ascii", newline="\n") as handle:
            handle.write("%d\n" % port)
    except OSError as exc:
        log("写端口文件失败：%s" % exc)


def _remove_port_file(port: int) -> None:
    try:
        with open(PORT_FILE, "r", encoding="ascii", errors="replace") as handle:
            current = handle.read().strip()
        if current == str(port):
            os.remove(PORT_FILE)
    except OSError:
        pass


def serve() -> int:
    global _server, _console_port
    os.makedirs(service.LOG_DIR, exist_ok=True)

    running = _find_running_console()
    if running:
        # 自愈：旧的 console-port.txt 可能指向已经退出的端口，双击入口靠它找面板
        _write_port_file(running)
        log("控制台已在运行：http://127.0.0.1:%d/" % running)
        service.emit({"ok": True, "alreadyRunning": True, "port": running})
        return 0

    last_error = ""
    for port in PORTS:
        # 直接 bind：Windows 上端口被占用会立刻返回 WSAEADDRINUSE。不要先
        # connect 预检——连一个没人的端口要 2 秒，试十个就卡二十秒。
        try:
            server = ConsoleServer((HOST, port), Handler)
        except OSError as exc:
            last_error = "端口 %d 已被其它程序占用" % port
            if getattr(exc, "winerror", None) not in (None, 10048):
                last_error = "%s（%s）" % (last_error, exc)
            continue
        _server = server
        _console_port = port
        server.console_port = port
        _write_port_file(port)
        log("控制台已启动：http://127.0.0.1:%d/（pid=%d）" % (port, os.getpid()))
        service.emit({"ok": True, "port": port, "pid": os.getpid()})
        try:
            server.serve_forever(poll_interval=0.3)
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
            _remove_port_file(port)
            log("控制台已退出")
        return 0

    log("控制台启动失败：%s" % (last_error or "端口全部被占用"))
    service.emit({"ok": False, "error": last_error or "端口全部被占用"})
    return 1


if __name__ == "__main__":
    sys.exit(serve())