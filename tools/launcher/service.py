"""Infinite Canvas 服务托管。

这个文件只管"服务"这一侧：拉起 / 停止 ``main.py``、记录真实状态。
控制台（``console.py``）是遥控器：它调用这里的函数后立即返回，
面板关掉不会影响服务；开机自启的 VBS 也是直接执行本文件的 ``--ensure``。

设计约定（与 ``tools/daily-restart`` 保持一致）：

* 只用 Python 标准库，不引入任何依赖 —— 本项目没有 Node，也没有 venv。
* 不使用 WMI / ``tasklist`` / ``taskkill``：本机上它们会卡住 60~120 秒
  （见 ``tools/daily-restart/restart-server.ps1`` 的注释）。查 PID 用
  ``netstat -ano -p tcp``，结束进程用 ``ctypes`` 的 ``TerminateProcess``，
  两者都是毫秒级。
* 结束进程前必须确认那确实是本项目的服务：进程镜像在本项目目录内，
  且 ``http://127.0.0.1:<port>/`` 返回的是本项目的登录跳转（或登录后的
  首页），或者状态文件记录的正是这个 PID。绝不因为"端口被占"就杀进程。

手动使用（排查时）：::

    .\\python\\python.exe tools\\launcher\\service.py --status
    .\\python\\python.exe tools\\launcher\\service.py --start
    .\\python\\python.exe tools\\launcher\\service.py --stop
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes
import datetime
import http.client
import json
import os
import socket
import subprocess
import sys
import time

# ---------------------------------------------------------------- 路径与常量

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
LAUNCHER_DIR = os.path.join(BASE_DIR, "tools", "launcher")
LOG_DIR = os.environ.get("IC_LAUNCHER_DIR") or os.path.join(BASE_DIR, "logs", "launcher")
SERVICE_LOG = os.path.join(LOG_DIR, "service.log")
SERVICE_STATE = os.path.join(LOG_DIR, "service.json")
CONSOLE_LOG = os.path.join(LOG_DIR, "console.log")
CONSOLE_STATE = os.path.join(LOG_DIR, "console.json")
CONSOLE_PORT_FILE = os.path.join(LOG_DIR, "console-port.txt")
VERSION_FILE = os.path.join(BASE_DIR, "VERSION")

AUTOSTART_NAME = "无限画布服务.vbs"
SHORTCUT_NAME = "无限画布服务.lnk"
SERVICE_PORT = int(os.environ.get("IC_SERVICE_PORT") or 3000)
SERVICE_URL = "http://127.0.0.1:%d/" % SERVICE_PORT

CONSOLE_HOST = "127.0.0.1"
CONSOLE_PORTS = [int(os.environ["IC_CONSOLE_PORT"])] if os.environ.get("IC_CONSOLE_PORT") else list(range(47925, 47935))
CSRF_HEADER = "x-ic-console"
# 只用它做一次 UDP 选路，判断默认路由落在哪张网卡；不依赖能否连通。
LAN_PROBE_ADDRESS = os.environ.get("IC_LAN_PROBE_ADDRESS") or "8.8.8.8"

READY_TIMEOUT = 240.0  # 首次启动要跑迁移和静态版本同步，留足时间
STOP_TIMEOUT = 15.0

PROCESS_TERMINATE = 0x0001
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
SYNCHRONIZE = 0x00100000
STILL_ACTIVE = 259
DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200

_LOG_NAME = "service.log"


def emit(payload) -> None:
    """把结果按“一行一条”写到标准输出；pythonw 没有控制台时静默跳过。

    单行 JSON 是刻意选择：测试和控制台都把最后一行当作机器可读结果，格式化输出
    会让 ``splitlines()[-1]`` 拿到一个孤零零的 ``}``。
    """
    stream = getattr(sys, "stdout", None)
    if stream is None:
        return
    try:
        if isinstance(payload, str):
            stream.write(payload.rstrip("\n") + "\n")
        else:
            stream.write(json.dumps(payload, ensure_ascii=False) + "\n")
        stream.flush()
    except (AttributeError, OSError, ValueError):
        pass


def log(message: str, name: str = "") -> None:
    """写一行带时间戳的日志；同时尽量打印到控制台。"""
    path = os.path.join(LOG_DIR, name or _LOG_NAME)
    line = "%s %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), message)
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        with open(path, "a", encoding="utf-8", errors="replace") as handle:
            handle.write(line + "\n")
    except OSError:
        pass
    emit(line)


def tail_lines(path: str, limit: int = 200, max_bytes: int = 96 * 1024) -> list[str]:
    """读文件末尾若干行；文件不存在或读不了时返回空列表。"""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as handle:
            if size > max_bytes:
                handle.seek(size - max_bytes)
                handle.readline()  # 丢掉被截断的半行
            raw = handle.read()
    except OSError:
        return []
    text = raw.decode("utf-8", errors="replace").replace("\r\n", "\n")
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return lines[-limit:]


def log_dir_rel(path: str) -> str:
    """把绝对路径转成相对项目根目录的写法，供面板展示。"""
    try:
        return os.path.relpath(path, BASE_DIR).replace("\\", "/")
    except ValueError:
        return path


# ------------------------------------------------------------------ 状态文件


def _atomic_write(path: str, text: str, encoding: str = "utf-8") -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding=encoding, newline="\n") as handle:
        handle.write(text)
    os.replace(tmp, path)


def read_json(path: str, default=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return default


def write_json(path: str, data) -> None:
    _atomic_write(path, json.dumps(data, ensure_ascii=False, indent=2))


def read_service_state() -> dict:
    data = read_json(SERVICE_STATE, {}) or {}
    return data if isinstance(data, dict) else {}


def _update_state(**changes) -> dict:
    state = read_service_state()
    state.update(changes)
    state["updatedAt"] = _iso_now()
    try:
        write_json(SERVICE_STATE, state)
    except OSError:
        pass
    return state


def _iso_now() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def _iso_from_epoch(epoch: float | None) -> str:
    if not epoch:
        return ""
    return datetime.datetime.fromtimestamp(epoch).astimezone().isoformat(timespec="seconds")


def read_version() -> str:
    try:
        with open(VERSION_FILE, "r", encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


# ---------------------------------------------------------------- 进程与端口

_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True) if os.name == "nt" else None


def _open_process(pid: int, access: int):
    if not _kernel32 or not pid:
        return None
    handle = _kernel32.OpenProcess(access, False, int(pid))
    return handle or None


def _close_handle(handle) -> None:
    if handle and _kernel32:
        _kernel32.CloseHandle(handle)


def process_alive(pid: int) -> bool:
    handle = _open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)
    if not handle:
        return False
    try:
        code = ctypes.wintypes.DWORD(0)
        if not _kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == STILL_ACTIVE
    finally:
        _close_handle(handle)


def process_image_path(pid: int) -> str:
    """返回进程可执行文件的完整路径；进程不存在或无权访问时返回空串。"""
    handle = _open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)
    if not handle:
        return ""
    try:
        size = ctypes.wintypes.DWORD(32768)
        buffer = ctypes.create_unicode_buffer(size.value)
        if not _kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
            return ""
        return buffer.value
    finally:
        _close_handle(handle)


def process_start_epoch(pid: int) -> float:
    """用 GetProcessTimes 取进程创建时间；失败返回 0（不碰 WMI）。"""
    handle = _open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)
    if not handle:
        return 0.0
    try:
        created = ctypes.wintypes.FILETIME()
        exited = ctypes.wintypes.FILETIME()
        kernel = ctypes.wintypes.FILETIME()
        user = ctypes.wintypes.FILETIME()
        if not _kernel32.GetProcessTimes(
            handle,
            ctypes.byref(created),
            ctypes.byref(exited),
            ctypes.byref(kernel),
            ctypes.byref(user),
        ):
            return 0.0
        ticks = (created.dwHighDateTime << 32) | created.dwLowDateTime
        if not ticks:
            return 0.0
        return ticks / 10_000_000.0 - 11644473600.0  # 1601-01-01 → Unix 纪元
    finally:
        _close_handle(handle)


def terminate_process(pid: int, exit_code: int = 0) -> bool:
    handle = _open_process(pid, PROCESS_TERMINATE | SYNCHRONIZE)
    if not handle:
        return False
    try:
        return bool(_kernel32.TerminateProcess(handle, int(exit_code)))
    finally:
        _close_handle(handle)


def _wait_exit(pid: int, timeout: float) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not process_alive(pid):
            return True
        time.sleep(0.15)
    return not process_alive(pid)


def _netstat_text() -> str:
    """列出 TCP 端点。

    ``CREATE_NO_WINDOW`` 不是可选项：启动器本身由 pythonw 运行、没有控制台，
    每次调用 helper 都会给它单独分配一个控制台窗口。面板每 2.5 秒轮询一次
    状态，用户看到的就是"黑窗口一闪就消失"的连续闪烁。
    """
    flags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
    try:
        result = subprocess.run(
            ["netstat", "-ano", "-p", "tcp"],
            capture_output=True,
            text=True,
            errors="replace",
            timeout=20,
            stdin=subprocess.DEVNULL,
            creationflags=flags,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return result.stdout or ""


def listening_pids(port: int) -> list[int]:
    """用 netstat 反查"正在监听"该端口的 PID（本机禁用 tasklist/WMI）。

    只认 ``LISTENING`` 行：``TIME_WAIT`` 的残留连接同样会显示端口号，
    但它们的 PID 是 0，拿来做"端口是否被占用"会误判（曾把已停止的服务
    报告成"仍被占用"）。同时匹配 ``0.0.0.0:3000``、``[::]:3000`` 和
    ``192.168.x.x:3000``。
    """
    return _parse_netstat(_netstat_text(), port)


def listening_ports(ports) -> set[int]:
    """一次 netstat 拿到这些端口里真正在监听的那些。

    为什么要一次拿全：本机对"已关闭的 loopback 端口"发起 connect 要等大约
    2 秒才被拒绝（0.25 秒超时也会拖满），逐个端口用 HTTP 探活会把一次双击
    拖成十几秒；netstat 一次只要几十毫秒。
    """
    table = _parse_netstat_table(_netstat_text())
    return {port for port in ports if port in table}


def _parse_netstat_table(text: str) -> dict[int, list[int]]:
    """把 ``netstat -ano`` 文本解析成 {端口: [监听 PID, ...]}。"""
    table: dict[int, list[int]] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        if parts[3].upper() not in ("LISTENING", "LISTEN"):
            continue
        local = parts[1]
        if ":" not in local:
            continue
        port_text = local.rsplit(":", 1)[-1]
        if not port_text.isdigit():
            continue
        if not parts[-1].isdigit():
            continue
        pid = int(parts[-1])
        if not pid:
            continue
        bucket = table.setdefault(int(port_text), [])
        if pid not in bucket:
            bucket.append(pid)
    return table


def _parse_netstat(text: str, port: int) -> list[int]:
    """从 ``netstat -ano`` 文本里挑出监听 ``port`` 的 PID。

    单独拆出来是为了能用固定文本做回归：``TIME_WAIT`` 行的 PID 是 0，
    ``SYN_SENT`` 行是客户端，两者都不算"端口被占用"。
    """
    return list(_parse_netstat_table(text).get(port, ()))


def port_listening(port: int) -> bool:
    return bool(listening_pids(port))


def is_project_image(path: str) -> bool:
    """可执行文件是否在项目目录内。"""
    if not path:
        return False
    norm = os.path.normcase(os.path.abspath(path))
    base = os.path.normcase(os.path.abspath(BASE_DIR))
    return norm.startswith(base + os.sep)


def is_project_process(pid: int) -> bool:
    return is_project_image(process_image_path(pid))


def project_python(*, windowed: bool = False) -> str:
    """优先用内置解释器，其次退回 PATH 上的 python。"""
    candidates = []
    if windowed:
        candidates.append(os.path.join(BASE_DIR, "python", "pythonw.exe"))
    candidates.append(os.path.join(BASE_DIR, "python", "python.exe"))
    for candidate in candidates:
        if os.path.exists(candidate):
            return candidate
    return "pythonw.exe" if windowed else "python.exe"


# ------------------------------------------------------------ HTTP 服务签名


def probe_app(port: int = 0, timeout: float = 1.5) -> dict:
    """无 Cookie 访问首页，用返回特征判断"是不是无限画布"。"""
    port = port or SERVICE_PORT
    try:
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            connection.request("GET", "/", headers={"User-Agent": "infinite-canvas-launcher"})
            response = connection.getresponse()
            body = response.read(4096).decode("utf-8", "replace")
            return {
                "ok": True,
                "status": response.status,
                "location": response.getheader("Location") or "",
                "body": body,
                "error": "",
            }
        finally:
            connection.close()
    except (OSError, http.client.HTTPException) as exc:
        return {"ok": False, "status": 0, "location": "", "body": "", "error": "%s: %s" % (type(exc).__name__, exc)}


def looks_like_infinite_canvas(probe: dict) -> bool:
    """未登录时 / 会 307 到 static/login.html；登录态或其它入口返回首页标题。"""
    if not probe or not probe.get("ok"):
        return False
    status = int(probe.get("status") or 0)
    location = (probe.get("location") or "").lower()
    body = (probe.get("body") or "").lower()
    if status in (301, 302, 303, 307, 308) and "login" in location:
        return True
    if status == 200 and ("infinite canvas" in body or "无限画布" in body):
        return True
    return False


def _app_is_ours(port: int = 0) -> bool:
    return looks_like_infinite_canvas(probe_app(port))


# ------------------------------------------------------------------ 服务状态


def service_status(port: int = 0) -> dict:
    """完整状态：面板和测试都只依赖这个返回值。"""
    port = port or SERVICE_PORT
    state = read_service_state()
    pids = listening_pids(port)
    probe = probe_app(port) if pids else {"ok": False, "status": 0, "location": "", "body": "", "error": "没有进程监听该端口"}
    ours = [pid for pid in pids if is_project_process(pid)]
    signature = looks_like_infinite_canvas(probe)
    running = bool(ours) and signature
    pid = ours[0] if running and ours else (pids[0] if pids else 0)
    started = process_start_epoch(pid) if running and pid else 0.0
    recorded_pid = int(state.get("pid") or 0)
    external = bool(running and recorded_pid != pid)
    if running:
        status = "running"
    elif pids:
        status = "blocked"  # 端口被占用，但不是本项目的服务
    elif state.get("pending"):
        status = "starting"
    else:
        status = "stopped"
    return {
        "status": status,
        "running": running,
        "pid": pid,
        "port": port,
        "url": "http://127.0.0.1:%d/" % port,
        "startedAt": _iso_from_epoch(started) if started else (state.get("startedAt") or "" if running else ""),
        "external": external,
        "portBusy": bool(pids),
        "probe": {"status": probe.get("status"), "location": probe.get("location"), "error": probe.get("error")},
        "image": process_image_path(pid) if pid else "",
        "state": state,
        "logPath": log_dir_rel(SERVICE_LOG),
        "lastError": state.get("lastError") or "",
        "version": read_version(),
    }


def _wait_ready(port: int, process: subprocess.Popen | None, timeout: float) -> tuple[bool, str]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if port_listening(port) and _app_is_ours(port):
            return True, ""
        if process is not None and process.poll() is not None:
            tail = tail_lines(SERVICE_LOG, 12)
            detail = "；".join(tail[-4:]) if tail else "进程已退出，但没有日志"
            return False, "服务启动后立即退出：%s" % detail
        time.sleep(0.4)
    return False, "等待 %d 秒后仍未就绪，请查看 %s" % (int(timeout), log_dir_rel(SERVICE_LOG))


def _check_can_start(port: int) -> tuple[bool, str]:
    pids = listening_pids(port)
    if not pids:
        return True, ""
    if _app_is_ours(port):
        return False, "服务已经在运行"
    images = [process_image_path(pid) for pid in pids]
    return False, "端口 %d 被其它程序占用（PID %s，%s），出于安全没有启动或终止" % (
        port,
        ",".join(str(pid) for pid in pids),
        "；".join(image or "未知路径" for image in images),
    )


def start_service(port: int = 0) -> dict:
    port = port or SERVICE_PORT
    can, reason = _check_can_start(port)
    if not can:
        already = _app_is_ours(port)
        if already:
            return {"ok": True, "alreadyRunning": True, "status": service_status(port)}
        return {"ok": False, "error": reason, "status": service_status(port)}

    log("启动服务：port=%d" % port)
    _update_state(pending=True, lastError="", lastStart=_iso_now(), startedAt="", pid=0)
    # 必须用控制台版 python.exe 而不是 pythonw.exe 拉起 main.py。
    # Windows 防火墙的放行规则按“可执行文件完整路径”记录：用户平时双击
    # run.bat / 启动服务.bat 时放行的是 python.exe，pythonw.exe 是另一个程序，
    # 不会继承该规则 —— 于是启动器拉起的服务本机 127.0.0.1 正常，局域网里却
    # 被当成“没有入站规则的新程序”拦掉。DETACHED_PROCESS 保证 python.exe 同样
    # 不会弹出控制台窗口，两个解释器对用户的可见行为完全一致。
    python = project_python()
    if not os.path.exists(os.path.join(BASE_DIR, "main.py")):
        _update_state(pending=False, lastError="找不到 main.py")
        return {"ok": False, "error": "找不到 main.py：%s" % BASE_DIR}

    flags = 0
    if os.name == "nt":
        flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        log_fd = os.open(SERVICE_LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND)
        try:
            process = subprocess.Popen(
                [python, os.path.join(BASE_DIR, "main.py")],
                cwd=BASE_DIR,
                stdin=subprocess.DEVNULL,
                stdout=log_fd,
                stderr=subprocess.STDOUT,
                creationflags=flags,
                close_fds=True,
            )
        finally:
            os.close(log_fd)
    except OSError as exc:
        message = "无法启动服务进程：%s" % exc
        log(message)
        _update_state(pending=False, lastError=message)
        return {"ok": False, "error": message, "status": service_status(port)}

    ok, detail = _wait_ready(port, process, READY_TIMEOUT)
    if not ok:
        log("启动失败：%s" % detail)
        _update_state(pending=False, lastError=detail, pid=process.pid)
        return {"ok": False, "error": detail, "pid": process.pid, "status": service_status(port)}

    started = _iso_from_epoch(process_start_epoch(process.pid)) or _iso_now()
    _update_state(pending=False, pid=process.pid, startedAt=started, lastError="", running=True)
    log("服务已就绪：pid=%d port=%d" % (process.pid, port))
    lan = lan_urls(port)
    if lan:
        log("局域网访问：%s" % lan[0])
    return {"ok": True, "alreadyRunning": False, "pid": process.pid, "status": service_status(port)}


def stop_service(port: int = 0, timeout: float = STOP_TIMEOUT) -> dict:
    port = port or SERVICE_PORT
    pids = listening_pids(port)
    if not pids:
        _update_state(running=False, pid=0, startedAt="")
        return {"ok": True, "alreadyStopped": True, "status": service_status(port)}

    state = read_service_state()
    recorded = int(state.get("pid") or 0)
    signature = _app_is_ours(port)
    trusted = [pid for pid in pids if is_project_process(pid)]
    if not signature and recorded not in pids:
        images = [process_image_path(pid) for pid in pids]
        message = "端口 %d 上不是无限画布服务（PID %s，%s），出于安全没有终止" % (
            port,
            ",".join(str(pid) for pid in pids),
            "；".join(image or "未知路径" for image in images),
        )
        log(message)
        _update_state(lastError=message)
        return {"ok": False, "error": message, "status": service_status(port)}

    if not trusted:
        images = [process_image_path(pid) for pid in pids]
        message = "监听 %d 的进程不在项目目录内（%s），拒绝终止" % (port, "；".join(images))
        log(message)
        _update_state(lastError=message)
        return {"ok": False, "error": message, "status": service_status(port)}

    stopped = []
    for pid in trusted:
        log("终止服务进程：pid=%d image=%s" % (pid, process_image_path(pid)))
        if terminate_process(pid) and _wait_exit(pid, timeout):
            stopped.append(pid)
    if not _wait_port_free(port, timeout):
        message = "已请求终止（PID %s），端口 %d 仍被占用" % (",".join(str(p) for p in trusted), port)
        _update_state(lastError=message, pid=0, running=False, startedAt="")
        return {"ok": False, "error": message, "stopped": stopped, "status": service_status(port)}

    _update_state(running=False, pid=0, startedAt="", lastStop=_iso_now(), pending=False)
    if stopped:
        log("服务已停止（PID %s）" % ",".join(str(pid) for pid in stopped))
    else:
        log("服务已停止")
    return {"ok": True, "stopped": stopped, "status": service_status(port)}


def _wait_port_free(port: int, timeout: float) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not port_listening(port):
            return True
        time.sleep(0.2)
    return not port_listening(port)


def restart_service(port: int = 0) -> dict:
    port = port or SERVICE_PORT
    stopped = stop_service(port)
    if not stopped.get("ok"):
        return {"ok": False, "error": stopped.get("error") or "停止失败，未重启", "status": service_status(port)}
    return start_service(port)


# -------------------------------------------------------------------- 自启动


def startup_dir() -> str:
    override = os.environ.get("IC_STARTUP_DIR")
    if override:
        return override
    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    return os.path.join(appdata, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")


def autostart_path(directory: str = "") -> str:
    return os.path.join(directory or startup_dir(), AUTOSTART_NAME)


def shortcut_path(directory: str = "") -> str:
    return os.path.join(directory or startup_dir(), SHORTCUT_NAME)


def manual_command(directory: str = "") -> str:
    """两条通道都被拦时，让用户自己手动执行的一条命令（在 PowerShell 里跑）。"""
    target = shortcut_path(directory)
    return (
        "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%s');"
        "$s.TargetPath='%s';$s.Arguments='\"%s\" --ensure';"
        "$s.WorkingDirectory='%s';$s.WindowStyle=7;$s.Save()"
        % (
            target,
            project_python(windowed=True),
            os.path.join(LAUNCHER_DIR, "service.py"),
            BASE_DIR,
        )
    )


# HKCU\Software\Microsoft\Windows\CurrentVersion\Run 是启动文件夹之外的第二条标准通道：
# 某些安全软件只拦“往启动文件夹写脚本”，却放行 Run 键，两条都试才不至于一个开关永远打不开。
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_NAME = "InfiniteCanvasService"


def _run_key_path() -> str:
    return os.environ.get("IC_AUTOSTART_RUN_KEY") or RUN_KEY


def _run_command() -> str:
    return '"%s" "%s" --ensure' % (project_python(windowed=True), os.path.join(LAUNCHER_DIR, "service.py"))


def _read_run_value() -> str:
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, _run_key_path(), 0, winreg.KEY_QUERY_VALUE) as key:
            value, _ = winreg.QueryValueEx(key, RUN_NAME)
            return str(value)
    except FileNotFoundError:
        return ""
    except OSError:
        # 状态查询会被面板每 2.5 秒调一次，读不到就静默当没配置，别刷屏。
        return ""


def _write_run_value(command: str) -> None:
    import winreg

    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, _run_key_path(), 0, winreg.KEY_SET_VALUE) as key:
        winreg.SetValueEx(key, RUN_NAME, 0, winreg.REG_SZ, command)


def _delete_run_value() -> bool:
    import winreg

    try:
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, _run_key_path(), 0, winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE
        ) as key:
            winreg.DeleteValue(key, RUN_NAME)
            return True
    except FileNotFoundError:
        return False


def _write_startup_script(path: str, directory: str = "") -> None:
    """直接把启动脚本写进启动文件夹（权限允许时的最短路径）。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    # 直接写目标文件，不搞「临时文件 + 改名」：安全软件对启动文件夹里的中间文件
    # 更敏感，多一步就多一种被拦的可能，而这个文件本身就几行。
    with open(path, "w", encoding="ascii", newline="") as handle:
        handle.write(_autostart_script(directory))


def _ps_quote(text: str) -> str:
    return "'" + str(text).replace("'", "''") + "'"


def _run_powershell(body: str, timeout: float = 40.0) -> tuple[int, str]:
    """执行一段 PowerShell，结果写进文件后再读回来。

    不用管道是刻意的：受限进程里管道的读写会互相卡死（实测卡住 40 秒以上），
    而「脚本文件 + 结果文件」在同样的环境下是可靠的。脚本用 UTF-8 BOM 写，
    PowerShell 5.1 只有看到 BOM 才按 UTF-8 解析，否则中文路径会乱码。
    """
    if os.name != "nt":
        return 1, "仅 Windows 可用"
    os.makedirs(LOG_DIR, exist_ok=True)
    script_path = os.path.join(LOG_DIR, "autostart.ps1")
    result_path = os.path.join(LOG_DIR, "autostart-result.txt")
    for stale in (script_path, result_path):
        try:
            os.remove(stale)
        except OSError:
            pass
    indented = "\n".join("    " + line for line in body.splitlines())
    script = (
        "$ErrorActionPreference = 'Stop'\n"
        "try {\n"
        "  $result = & {\n%s\n  }\n"
        "  Set-Content -LiteralPath %s -Value ([string]$result) -Encoding UTF8\n"
        "  exit 0\n"
        "} catch {\n"
        "  Set-Content -LiteralPath %s -Value ('error: ' + $_.Exception.Message) -Encoding UTF8\n"
        "  exit 1\n"
        "}\n" % (indented, _ps_quote(result_path), _ps_quote(result_path))
    )
    with open(script_path, "w", encoding="utf-8-sig", newline="\r\n") as handle:
        handle.write(script)
    try:
        code = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                script_path,
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=0x08000000,  # CREATE_NO_WINDOW，别给启动器闪窗
            timeout=timeout,
            check=False,
        ).returncode
    except (OSError, subprocess.SubprocessError) as exc:
        return 1, "powershell 调用失败：%s" % exc
    text = ""
    try:
        with open(result_path, "r", encoding="utf-8-sig", errors="replace") as handle:
            text = handle.read().strip()
    except OSError:
        pass
    return code, text


def _shell_install(directory: str = "") -> tuple[bool, str]:
    """让资源管理器替我们往启动文件夹里放快捷方式。

    为什么需要这条：本机（以及不少企业机、装了安全软件的机器）会把 pythonw
    压到低完整性级别（Low IL），而启动文件夹是中完整性；按 Windows 的强制
    完整性控制「低写高」一律拒绝，与 ACL 无关——同一个用户用中完整性的
    PowerShell 就能写，我们的进程就是 Access denied。

    explorer.exe 是用户自己的中完整性进程，Shell.Application 的 CopyHere 由它
    执行，落盘权限也就是它的。这条通道在实测里能通过，而且不需要 UAC。
    """
    target_dir = directory or startup_dir()
    staging = os.path.join(LOG_DIR, "staging", SHORTCUT_NAME)
    body = "\n".join(
        [
            "$staging = %s" % _ps_quote(staging),
            "$startup = %s" % _ps_quote(target_dir),
            "$lnkName = %s" % _ps_quote(SHORTCUT_NAME),
            "New-Item -ItemType Directory -Force -Path (Split-Path -Parent $staging) | Out-Null",
            "$shell = New-Object -ComObject WScript.Shell",
            "$sc = $shell.CreateShortcut($staging)",
            "$sc.TargetPath = %s" % _ps_quote(project_python(windowed=True)),
            "$sc.Arguments = %s" % _ps_quote('"%s" --ensure' % os.path.join(LAUNCHER_DIR, "service.py")),
            "$sc.WorkingDirectory = %s" % _ps_quote(BASE_DIR),
            "$sc.WindowStyle = 7",
            "$sc.Save()",
            "$app = New-Object -ComObject Shell.Application",
            "$folder = $app.NameSpace($startup)",
            "if (-not $folder) { throw '打不开启动文件夹' }",
            "$folder.CopyHere($staging, 0x14)",
            # CopyHere 本身是同步的，这里只留一点余量等 explorer 落盘。
            "Start-Sleep -Milliseconds 200",
            "if (-not (Test-Path -LiteralPath (Join-Path $startup $lnkName))) {"
            " throw '复制到启动文件夹后没有落地' }",
            "'ok'",
        ]
    )
    code, detail = _run_powershell(body)
    try:
        os.remove(staging)
    except OSError:
        pass
    landed = os.path.exists(shortcut_path(directory))
    if code == 0 and landed:
        return True, ""
    return False, detail or "powershell 退出码 %s" % code


def _shell_remove(directory: str = "") -> tuple[bool, str]:
    """同样借资源管理器的手删除启动快捷方式（低完整性进程删不掉它）。"""
    target_dir = directory or startup_dir()
    if not os.path.exists(shortcut_path(directory)):
        return True, ""
    body = "\n".join(
        [
            "$startup = %s" % _ps_quote(target_dir),
            "$lnkName = %s" % _ps_quote(SHORTCUT_NAME),
            "$app = New-Object -ComObject Shell.Application",
            "$folder = $app.NameSpace($startup)",
            "$item = $folder.ParseName($lnkName)",
            "if ($item) { $item.InvokeVerb('delete'); Start-Sleep -Milliseconds 300 }",
            "if (Test-Path -LiteralPath (Join-Path $startup $lnkName)) { 'still-there' } else { 'ok' }",
        ]
    )
    code, detail = _run_powershell(body)
    if not os.path.exists(shortcut_path(directory)):
        return True, ""
    return False, detail or "powershell 退出码 %s" % code


def autostart_info(directory: str = "") -> dict:
    path = autostart_path(directory)
    startup_enabled = os.path.exists(path)
    shortcut_enabled = os.path.exists(shortcut_path(directory))
    run_value = _read_run_value()
    if startup_enabled:
        mechanism = "startup"
    elif shortcut_enabled:
        mechanism = "shortcut"
    elif run_value:
        mechanism = "run"
    else:
        mechanism = ""
    if mechanism == "run":
        shown = "HKCU\\%s\\%s" % (_run_key_path(), RUN_NAME)
    elif mechanism == "shortcut":
        shown = shortcut_path(directory)
    else:
        shown = path
    return {
        "enabled": startup_enabled or shortcut_enabled or bool(run_value),
        "path": shown,
        # 名称必须跟着实际生效的那条通道走，否则面板会显示“vbs”而实际是 lnk。
        "name": os.path.basename(shown) if mechanism else AUTOSTART_NAME,
        "mechanism": mechanism,
        "manualCommand": manual_command(directory),
    }


def _autostart_script(directory: str = "") -> str:
    repo = BASE_DIR
    pythonw = project_python(windowed=True)
    service_script = os.path.join(LAUNCHER_DIR, "service.py")
    return (
        "' Infinite Canvas service -- started silently at Windows logon.\r\n"
        "' Generated by tools\\launcher\\service.py; delete this file to disable.\r\n"
        "Option Explicit\r\n"
        "Dim shell, q, repo, pythonw, script\r\n"
        "Set shell = CreateObject(\"WScript.Shell\")\r\n"
        "q = Chr(34)\r\n"
        "repo = \"%s\"\r\n"
        "pythonw = \"%s\"\r\n"
        "script = \"%s\"\r\n"
        "WScript.Sleep 15000\r\n"
        "If Not CreateObject(\"Scripting.FileSystemObject\").FileExists(script) Then WScript.Quit 0\r\n"
        "shell.CurrentDirectory = repo\r\n"
        "shell.Run q & pythonw & q & \" \" & q & script & q & \" --ensure\", 0, False\r\n" % (repo, pythonw, service_script)
    )


def set_autostart(enabled: bool, directory: str = "") -> dict:
    path = autostart_path(directory)

    if not enabled:
        problems = []
        for label, target in (("启动脚本", path), ("启动快捷方式", shortcut_path(directory))):
            try:
                if os.path.exists(target):
                    os.remove(target)
            except OSError as exc:
                problems.append("删除%s失败：%s" % (label, exc))
        if os.path.exists(shortcut_path(directory)):
            # 低完整性进程删不掉启动文件夹里的文件，改请资源管理器代删。
            removed, detail = _shell_remove(directory)
            if removed:
                problems = [item for item in problems if not item.startswith("删除启动快捷方式失败")]
                log("已通过资源管理器删除启动快捷方式")
            elif not problems:
                problems.append("删除启动快捷方式失败：%s" % (detail or "文件仍存在"))
        try:
            if _delete_run_value():
                log("已删除注册表自启项")
        except OSError as exc:
            # 读不到/删不了但没有残留时不算失败：权限受限更要只看最终状态。
            if _read_run_value():
                problems.append("删除注册表自启项失败：%s" % exc)
        if problems:
            message = "关闭开机自启失败：%s" % "；".join(problems)
            log(message)
            return {"ok": False, "error": message, "autostart": autostart_info(directory)}
        log("已关闭开机自启")
        return {"ok": True, "autostart": autostart_info(directory)}

    startup_error = ""
    try:
        _write_startup_script(path, directory)
    except (OSError, UnicodeEncodeError) as exc:
        startup_error = "%s: %s" % (type(exc).__name__, exc)
        log("启动文件夹写入失败：%s" % startup_error)

    if not startup_error:
        # 启动文件夹成功时清掉可能残留的 Run 项，避免登录时被拉起两次。
        # 先读再删：低完整性进程连“打开 Run 键”都会被拒，没值时的异常不该写进日志。
        if _read_run_value():
            try:
                _delete_run_value()
            except OSError as exc:
                log("清理残留注册表自启项失败：%s" % exc)
        log("已开启开机自启（启动文件夹）：%s" % path)
        return {"ok": True, "autostart": autostart_info(directory)}

    # 第二条通道：让资源管理器代写快捷方式（低完整性进程的常规破法，不需要 UAC）。
    shell_ok, shell_detail = _shell_install(directory)
    if shell_ok:
        if _read_run_value():
            try:
                _delete_run_value()
            except OSError as exc:
                log("清理残留注册表自启项失败：%s" % exc)
        log("已开启开机自启（资源管理器代写快捷方式）：%s" % shortcut_path(directory))
        return {"ok": True, "autostart": autostart_info(directory)}
    log("资源管理器代写启动快捷方式失败：%s" % shell_detail)

    run_error = ""
    try:
        _write_run_value(_run_command())
    except OSError as exc:
        run_error = "%s: %s" % (type(exc).__name__, exc)
        log("注册表自启项写入失败：%s" % run_error)

    if not run_error:
        try:
            if os.path.exists(path):
                os.remove(path)
        except OSError as exc:
            log("清理残留启动脚本失败：%s" % exc)
        log("已开启开机自启（注册表 Run）：HKCU\\%s" % _run_key_path())
        return {"ok": True, "autostart": autostart_info(directory)}

    message = (
        "三条自启通道都被系统拒绝：启动文件夹（%s）、资源管理器代写（%s）、注册表 Run 键（%s）。"
        "可以复制下面的手动命令到 PowerShell 执行，或在启动文件夹里手动放一个指向 pythonw.exe 的快捷方式。"
        % (startup_error, shell_detail or "未知", run_error)
    )
    log(message)
    return {"ok": False, "error": message, "autostart": autostart_info(directory)}


def ensure_started(port: int = 0) -> dict:
    """开机自启入口：已在跑就什么都不做（不覆盖外部实例的启动时间）。"""
    port = port or SERVICE_PORT
    status = service_status(port)
    if status["running"]:
        log("开机自启：服务已在运行，跳过（pid=%s）" % status["pid"])
        return {"ok": True, "alreadyRunning": True, "status": status}
    result = start_service(port)
    if not result.get("ok"):
        log("开机自启失败：%s" % result.get("error"))
    return result


def primary_lan_ipv4(probe_address: str = LAN_PROBE_ADDRESS) -> str:
    """本机对外的主 IPv4 地址；没有可用地址时返回空串。

    用 UDP connect 让系统按默认路由选一张网卡（只选路、不真正发包，断网也能
    立即返回）。不能拿 gethostname() 的解析结果当答案：那会把 Hyper-V / WSL
    的虚拟网卡（例如 172.25.48.1）一起列出来排在前面，别人照着这个地址一定
    连不上。启动服务.bat 用 Get-NetIPConfiguration 的默认网关地址做同一件事。
    """
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    except OSError:
        return ""
    try:
        probe.connect((probe_address, 53))
        address = probe.getsockname()[0]
    except OSError:
        return ""
    finally:
        probe.close()
    address = str(address or "")
    if not address or address.startswith(("127.", "169.254.", "0.")):
        return ""
    return address


def lan_urls(port: int = 0) -> list[str]:
    """局域网访问地址。

    main.py 绑定 0.0.0.0；能不能从别的机器打开还取决于 Windows 防火墙是否放行
    了拉起服务的那个可执行文件（见 start_service 里的说明）。
    首选默认路由网卡地址，只显示这一个；取不到时回退到主机名解析并过滤回环、
    APIPA 和重复项。
    """
    port = port or SERVICE_PORT
    primary = primary_lan_ipv4()
    if primary:
        return ["http://%s:%d/" % (primary, port)]
    addresses: list[str] = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            address = info[4][0]
            if address.startswith(("127.", "169.254.")) or address in addresses:
                continue
            addresses.append(address)
    except OSError:
        pass
    return ["http://%s:%d/" % (address, port) for address in addresses]


def main(argv: list[str]) -> int:
    action = "--ensure"
    for arg in argv[1:]:
        if arg.startswith("--"):
            action = arg
    handlers = {
        "--status": lambda: service_status(),
        "--start": lambda: start_service(),
        "--stop": lambda: stop_service(),
        "--restart": lambda: restart_service(),
        "--ensure": lambda: ensure_started(),
    }
    handler = handlers.get(action)
    if handler is None:
        emit(__doc__)
        return 2
    result = handler()
    if action == "--status":
        emit(result)
        return 0 if result.get("running") else 1
    emit(result)
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))