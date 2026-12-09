"""画布助手 · pi 子进程管理。

一个画布会话对应一个 pi 进程：懒启动、忙时复用、会话结束时关掉。
pi 只是"大脑"，它没有任何内置工具（--no-builtin-tools），唯一的能力来自
`pi/canvas-bridge.mjs` 注册的画布工具，而工具真正执行在浏览器里。

进程间用 pi 的 RPC 模式（stdin/stdout 一行一条 JSON）：
    发：{"id": "c1", "type": "prompt", "message": "...", "streamingBehavior": "followUp"}
        streamingBehavior 让"上一轮还没答完就又发一句"变成排队，而不是报错；
        pi 在空闲时会忽略这个字段。
    收：{"id": "c1", "type": "response", "command": "prompt", "success": true, ...}
        以及各种事件：message_update / tool_execution_start / queue_update / agent_end / error

设计取舍：
- 用线程 + 锁，不用 asyncio：项目路由本身就是同步 def，混用只会更难懂。
- 事件只保留最近 2000 条，前端用游标增量拉取，刷新页面不会重复播报。
- pi 异常退出自动重启一次；再挂就只上报错误，不无限拉起。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATE_ROOT = ROOT / "data" / "canvas_agent"
SESSION_ROOT = STATE_ROOT / "pi-sessions"
HOME_ROOT = STATE_ROOT / "pi-home"

MAX_EVENTS = 2000
START_TIMEOUT = 20.0
PROMPT_TIMEOUT = 30.0

# 排障开关：设 CANVAS_AGENT_DEBUG=1 启动服务，会把 pi 的每一类事件记到
# data/canvas_agent/debug.log，平时不写，避免长跑时刷盘。
DEBUG_LOG = STATE_ROOT / "debug.log"


def _debug_enabled() -> bool:
    return os.environ.get("CANVAS_AGENT_DEBUG", "").strip() in ("1", "true", "yes", "on")


def _debug_write(scope: str, payload: object) -> None:
    if not _debug_enabled():
        return
    try:
        STATE_ROOT.mkdir(parents=True, exist_ok=True)
        text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        with open(DEBUG_LOG, "a", encoding="utf-8") as handle:
            handle.write(f"{time.strftime('%H:%M:%S')} {scope} {text[:1500]}\n")
    except Exception:  # noqa: BLE001
        pass


class PiError(RuntimeError):
    """pi 进程相关的可读错误。"""


def _node_executable() -> str:
    """找到 node 可执行文件。优先环境变量，其次 PATH，最后常见安装位置。"""
    explicit = os.environ.get("CANVAS_AGENT_NODE", "").strip()
    if explicit and Path(explicit).exists():
        return explicit
    import shutil

    found = shutil.which("node")
    if found:
        return found
    for candidate in (
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ):
        if Path(candidate).exists():
            return candidate
    raise PiError("找不到 Node.js，请先安装 Node.js（画布助手需要它来运行 pi）。")


PACKAGE_DIR_PARTS = ("@earendil-works", "pi-coding-agent")
MANAGED_VERSION_RE = re.compile(r"[0-9A-Za-z._+-]+")


def _package_cli(package_dir: Path) -> Path | None:
    """从一个 pi 包目录里找到 RPC 入口：优先 dist/bundle/cli.js，其次 package.json 的 bin。"""
    direct = package_dir / "dist" / "bundle" / "cli.js"
    if direct.is_file():
        return direct
    try:
        meta = json.loads((package_dir / "package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    bin_field = meta.get("bin")
    relative = bin_field if isinstance(bin_field, str) else (bin_field or {}).get("pi")
    if not isinstance(relative, str) or not relative:
        return None
    resolved = (package_dir / relative).resolve()
    try:
        # 只认包目录内部的文件，避免 package.json 把入口指到别处
        resolved.relative_to(package_dir.resolve())
    except ValueError:
        return None
    return resolved if resolved.is_file() else None


def _managed_install_roots() -> list[Path]:
    """pi 官方安装器（pi.dev）把发行版放在 <home>/.pi/agent/install 下，按版本分目录。"""
    roots: list[Path] = []
    explicit = os.environ.get("PI_MANAGED_INSTALL_ROOT", "").strip()
    if explicit:
        roots.append(Path(explicit))
    roots.append(Path.home() / ".pi" / "agent" / "install")
    return roots


def _managed_install_cli(install_root: Path) -> Path | None:
    """官方安装器的当前版本入口；布局是 releases/<version>/node_modules/...。"""
    try:
        version = (install_root / "current-version").read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not version or version in (".", "..") or not MANAGED_VERSION_RE.fullmatch(version):
        return None
    package_dir = install_root / "releases" / version / "node_modules"
    for part in PACKAGE_DIR_PARTS:
        package_dir = package_dir / part
    return _package_cli(package_dir)


def _node_modules_roots() -> list[Path]:
    """npm / pnpm 全局安装可能落到的 node_modules 目录。"""
    roots: list[Path] = []
    appdata = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
    local_appdata = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    roots.append(Path(appdata) / "npm" / "node_modules")
    roots.append(Path.home() / ".npm-global" / "lib" / "node_modules")
    roots.append(Path("/usr/local/lib/node_modules"))
    roots.append(Path("/usr/lib/node_modules"))
    # pnpm 的全局目录按主版本分层（global/5/node_modules、global/6/node_modules ...）
    for base in (
        Path(local_appdata) / "pnpm" / "global",
        Path.home() / ".local" / "share" / "pnpm" / "global",
        Path.home() / "Library" / "pnpm" / "global",
    ):
        try:
            roots.extend(sorted(path for path in base.glob("*/node_modules") if path.is_dir()))
        except OSError:
            continue
    return roots


def resolve_pi_install() -> tuple[Path, Path | None]:
    """找到 pi 的入口，顺便返回官方安装器的 install 根目录（npm 安装则为 None）。

    官方安装器和 npm 全局安装都认，官方安装器优先：它自己负责升级，
    版本和 launcher 都由它维护，不会和 npm 里那份悄悄分叉。
    """
    explicit = os.environ.get("CANVAS_AGENT_PI_CLI", "").strip()
    if explicit:
        path = Path(explicit)
        if path.is_file():
            return path, None
        raise PiError(f"CANVAS_AGENT_PI_CLI 指向的文件不存在：{explicit}")
    for install_root in _managed_install_roots():
        cli = _managed_install_cli(install_root)
        if cli:
            return cli, install_root
    for node_modules in _node_modules_roots():
        package_dir = node_modules
        for part in PACKAGE_DIR_PARTS:
            package_dir = package_dir / part
        cli = _package_cli(package_dir)
        if cli:
            return cli, None
    raise PiError(
        "没找到 pi（@earendil-works/pi-coding-agent）："
        "可以运行 npm i -g @earendil-works/pi-coding-agent，"
        "或用 https://pi.dev 的安装器装一份。"
    )


def pi_cli_path() -> Path:
    """pi 命令行入口；找不到会抛 PiError。"""
    return resolve_pi_install()[0]


def bridge_path() -> Path:
    return Path(__file__).resolve().parent / "pi" / "canvas-bridge.mjs"


def system_prompt_path() -> Path:
    return Path(__file__).resolve().parent / "system_prompt.md"


def backend_base_url() -> str:
    """pi 回调本机服务用的地址。默认 3000，测试/多实例可用环境变量覆盖。"""
    return (os.environ.get("CANVAS_AGENT_BASE") or "http://127.0.0.1:3000").rstrip("/")


class PiRuntime:
    """一个会话的 pi 进程。所有方法都带锁，HTTP 路由可以并发调用。"""

    def __init__(self, session_id: str, token: str, provider: str, model: str,
                 thinking: str = ""):
        self.session_id = session_id
        self.token = token
        self.provider = provider
        self.model = model
        self.thinking = thinking or "low"
        self.proc: subprocess.Popen | None = None
        self.dead = True
        self.stderr_tail = ""
        self._lock = threading.RLock()
        self._seq = 0
        self._waiters: dict[str, dict] = {}
        self._events: list[dict] = []
        self._event_seq = 0
        # 每次建运行时换一个 epoch，用来区分"同一个会话的两条进程"，
        # 否则进程重启后事件序号从 1 重来，会被当成读过的旧事件丢掉。
        self.epoch = os.urandom(4).hex()
        self._restarts = 0
        self._started_at = 0.0
        self._last_error = ""
        # 这一轮是否还在跑、以及有多少条消息排在这一轮后面。
        # 用来让前端知道"这句是排队进去的"，也让 stop 能把整批排队一起清掉。
        self._streaming = False
        self._queued = 0

    # ---------- 生命周期 ----------

    def start(self) -> None:
        with self._lock:
            if self.proc is not None and not self.dead:
                return
            self._spawn_locked()

    def _spawn_locked(self) -> None:
        node = _node_executable()
        cli, managed_root = resolve_pi_install()
        bridge = bridge_path()
        prompt_file = system_prompt_path()
        if not bridge.exists():
            raise PiError(f"画布工具箱缺失：{bridge}")
        if not prompt_file.exists():
            raise PiError(f"助手行为说明缺失：{prompt_file}")

        session_dir = SESSION_ROOT / self.session_id
        home_dir = HOME_ROOT / self.session_id
        session_dir.mkdir(parents=True, exist_ok=True)
        home_dir.mkdir(parents=True, exist_ok=True)

        env = dict(os.environ)
        env["CANVAS_AGENT_BASE"] = backend_base_url()
        env["CANVAS_AGENT_TOKEN"] = self.token
        env["CANVAS_AGENT_SESSION"] = self.session_id
        # 工具清单直接落成文件递给扩展：HTTP 拉取要过令牌校验，一旦令牌对不上
        # 扩展会静默退回"没有工具"，模型就只能把工具名当文字吐出来。
        # 文件是本地可信传递，不受令牌影响。
        tools_file = home_dir / "canvas-tools.json"
        try:
            from .routes import CANVAS_TOOLS
            tools_file.write_text(json.dumps({"tools": CANVAS_TOOLS}, ensure_ascii=False),
                                  encoding="utf-8")
            env["CANVAS_AGENT_TOOLS_FILE"] = str(tools_file)
        except Exception as exc:  # noqa: BLE001 - 落盘失败不阻断启动，扩展会退回 HTTP
            _debug_write("tools-file", {"error": str(exc)[:200]})
        # pi 默认往 ~/.pi/agent 写配置，在子进程里创建锁文件会被系统拒绝（EPERM）；
        # 整个配置目录搬到项目内，既避开权限问题也不污染用户家目录。
        env["PI_CODING_AGENT_DIR"] = str(home_dir)
        if managed_root is not None:
            # 官方安装器靠这个变量定位自己的发行版目录（升级/找资源都用它），
            # 我们直接调 cli.js，不经过它的 launcher，就得自己补上。
            env["PI_MANAGED_INSTALL_ROOT"] = str(managed_root)

        args = [
            node, str(cli),
            "--mode", "rpc",
            "--provider", "canvas-project",
            "--model", "canvas-agent",
            "--no-builtin-tools",
            "--no-context-files",
            "--no-mcp",
            "--thinking", self.thinking,
            "--approve",
            "--session-dir", str(session_dir),
            "--append-system-prompt", str(prompt_file),
            "-e", str(bridge),
        ]
        try:
            proc = subprocess.Popen(
                args,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0,
            )
        except OSError as exc:
            raise PiError(f"启动 pi 失败：{exc}") from exc

        self.proc = proc
        self.dead = False
        self._started_at = time.time()
        self._last_error = ""
        self._streaming = False
        self._queued = 0
        threading.Thread(target=self._pump_stdout, args=(proc,), daemon=True).start()
        threading.Thread(target=self._pump_stderr, args=(proc,), daemon=True).start()
        threading.Thread(target=self._watch_exit, args=(proc,), daemon=True).start()

    def _watch_exit(self, proc: subprocess.Popen) -> None:
        code = proc.wait()
        with self._lock:
            if self.proc is not proc:
                return
            self.dead = True
            self._last_error = (self.stderr_tail or "").strip()[-600:]
            for waiter in self._waiters.values():
                waiter["event"].set()
            self._waiters.clear()
            self._push_locked({
                "type": "proc_exit",
                "code": code,
                "message": "画布助手进程退出了" + ("：" + self._last_error if self._last_error else ""),
            })
            should_restart = self._restarts < 1 and code not in (0, None)
        if should_restart:
            # 意外崩溃重启一次；正常收尾或已经重启过就不再拉起，避免死循环。
            time.sleep(0.8)
            with self._lock:
                if self._restarts < 1:
                    self._restarts += 1
                    try:
                        self._spawn_locked()
                    except PiError as exc:
                        self._last_error = str(exc)

    def stop(self) -> None:
        with self._lock:
            proc = self.proc
            self.proc = None
            self.dead = True
        if not proc:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:  # noqa: BLE001 - 进程可能已经没了
            pass

        def _kill_later() -> None:
            time.sleep(3.0)
            try:
                if proc.poll() is None:
                    proc.kill()
            except Exception:  # noqa: BLE001
                pass

        threading.Thread(target=_kill_later, daemon=True).start()

    def alive(self) -> bool:
        with self._lock:
            return self.proc is not None and not self.dead and self.proc.poll() is None

    # ---------- 输出泵 ----------

    def _pump_stdout(self, proc: subprocess.Popen) -> None:
        stream = proc.stdout
        if not stream:
            return
        for raw in stream:
            line = raw.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except ValueError:
                self._push({"type": "raw", "text": line[:2000]})
                continue
            if not isinstance(message, dict):
                continue
            msg_type = str(message.get("type") or "")
            if msg_type == "response":
                self._resolve_waiter(message)
                continue
            if msg_type in ("agent_end",):
                message = dict(message)
                message["type"] = "agent_end"
            self._push(message)

    def _pump_stderr(self, proc: subprocess.Popen) -> None:
        stream = proc.stderr
        if not stream:
            return
        for raw in stream:
            line = raw.rstrip("\n")
            if not line.strip():
                continue
            self.stderr_tail = (self.stderr_tail + line + "\n")[-4000:]
            self._push({"type": "stderr", "text": line[:1500]})

    def _resolve_waiter(self, message: dict) -> None:
        cmd_id = str(message.get("id") or "")
        with self._lock:
            waiter = self._waiters.pop(cmd_id, None)
        if waiter:
            waiter["result"] = message
            waiter["event"].set()

    # ---------- 事件队列 ----------

    def _push(self, event: dict) -> None:
        with self._lock:
            self._push_locked(event)

    def _push_locked(self, event: dict) -> None:
        event_type = str(event.get("type") or "")
        if event_type == "agent_start":
            self._streaming = True
        elif event_type == "agent_end":
            self._streaming = False
        elif event_type == "queue_update":
            steering = event.get("steering") or []
            follow_up = event.get("followUp") or []
            self._queued = len(steering) + len(follow_up)
        elif event_type == "proc_exit":
            self._streaming = False
            self._queued = 0
        self._event_seq += 1
        item = dict(event)
        item["_seq"] = self._event_seq
        item["_at"] = int(time.time() * 1000)
        self._events.append(item)
        if len(self._events) > MAX_EVENTS:
            del self._events[: len(self._events) - MAX_EVENTS]
        _debug_write(
            f"event#{item['_seq']}",
            {
                "type": item.get("type"),
                "text": str(item.get("text") or item.get("delta") or "")[:200],
                "err": str(item.get("message") or item.get("error") or "")[:300],
            },
        )

    def read_events(self, after: int = 0) -> dict:
        """返回游标之后的事件，以及下一次该用的游标。"""
        with self._lock:
            items = [dict(e) for e in self._events if int(e.get("_seq", 0)) > int(after or 0)]
            cursor = self._event_seq
        return {"events": items, "cursor": cursor, "alive": self.alive()}

    def event_cursor(self) -> int:
        """当前事件序号，前端刷新页面时用它跳过已经看过的旧事件。"""
        with self._lock:
            return self._event_seq

    # ---------- 命令 ----------

    def send(self, command: dict, timeout: float = PROMPT_TIMEOUT) -> dict:
        with self._lock:
            proc = self.proc
            if proc is None or self.dead or proc.stdin is None:
                raise PiError("画布助手进程没在运行")
            self._seq += 1
            cmd_id = f"c{self._seq}"
            waiter = {"event": threading.Event(), "result": None}
            self._waiters[cmd_id] = waiter
        payload = {"id": cmd_id, **command}
        try:
            proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            proc.stdin.flush()
        except Exception as exc:  # noqa: BLE001
            with self._lock:
                self._waiters.pop(cmd_id, None)
            raise PiError(f"给 pi 发命令失败：{exc}") from exc
        if not waiter["event"].wait(timeout):
            with self._lock:
                self._waiters.pop(cmd_id, None)
            raise PiError(f"pi 没有响应命令：{command.get('type')}")
        result = waiter["result"] or {}
        if not result.get("success", True):
            raise PiError(str(result.get("error") or "pi 执行命令失败"))
        return result

    def prompt(self, text: str) -> bool:
        """把这句话交给 pi；如果它正在回复，就排到这一轮后面，而不是报错。

        返回 True 表示这句是排队进去的（当前这轮结束后才会被处理）。
        pi 在空闲时会忽略 streamingBehavior，所以这里可以固定传 followUp。
        """
        queued = self.busy()
        self.send(
            {"type": "prompt", "message": text, "streamingBehavior": "followUp"},
            timeout=PROMPT_TIMEOUT,
        )
        return queued

    def busy(self) -> bool:
        """pi 当前是否还在跑一轮对话。"""
        with self._lock:
            return bool(self._streaming) and self.proc is not None and not self.dead

    def queued(self) -> int:
        """排队等待处理的消息条数（steering + followUp）。"""
        with self._lock:
            return int(self._queued)

    def abort(self) -> None:
        # 先清排队再中止：用户按「停止」通常是要把这一批都停下，
        # 否则 abort 之后 pi 会立刻接着处理下一条排队消息，看起来像"停不下来"。
        try:
            self.send({"type": "clear_queue"}, timeout=5.0)
        except PiError:
            pass
        try:
            self.send({"type": "abort"}, timeout=8.0)
        except PiError:
            pass
        with self._lock:
            self._queued = 0

    def set_model(self, provider: str, model: str) -> None:
        self.send({"type": "set_model", "provider": provider, "modelId": model}, timeout=8.0)

    def status(self) -> dict:
        with self._lock:
            return {
                "session": self.session_id,
                "alive": self.alive(),
                "provider": self.provider,
                "model": self.model,
                "thinking": self.thinking,
                "restarts": self._restarts,
                "streaming": bool(self._streaming),
                "queued": int(self._queued),
                "started_at": self._started_at,
                "event_cursor": self._event_seq,
                "stderr_tail": self.stderr_tail[-800:],
            }


# ---------- 进程池 ----------

_RUNTIMES: dict[str, PiRuntime] = {}
_POOL_LOCK = threading.RLock()


def get_runtime(session: dict) -> PiRuntime:
    """按会话拿 pi 进程，没有就建一个（不自动启动，调用方决定何时 start）。"""
    session_id = str(session.get("id") or "")
    with _POOL_LOCK:
        runtime = _RUNTIMES.get(session_id)
        if runtime is None:
            runtime = PiRuntime(
                session_id=session_id,
                token=str(session.get("token") or ""),
                provider=str(session.get("provider") or ""),
                model=str(session.get("model") or ""),
                thinking=str(session.get("thinking") or "low"),
            )
            _RUNTIMES[session_id] = runtime
        else:
            runtime.provider = str(session.get("provider") or runtime.provider)
            runtime.model = str(session.get("model") or runtime.model)
            runtime.thinking = str(session.get("thinking") or runtime.thinking)
        return runtime


def peek_runtime(session_id: str):
    """看一眼会话有没有活着的运行时，不创建、不启动。"""
    with _POOL_LOCK:
        return _RUNTIMES.get(str(session_id or ""))


def drop_runtime(session_id: str) -> None:
    with _POOL_LOCK:
        runtime = _RUNTIMES.pop(str(session_id), None)
    if runtime:
        runtime.stop()


def stop_all() -> None:
    with _POOL_LOCK:
        runtimes = list(_RUNTIMES.values())
        _RUNTIMES.clear()
    for runtime in runtimes:
        runtime.stop()