"""画布 Agent · HTTP 路由（步骤 1：会话、模型列表、模型代理、健康检查）。

这个模块只做「通道 + 规矩 + 密钥」三件事：
- 会话：每个画布一份对话配置（谁在用、用哪个模型、要不要审批）
- 模型代理：pi 子进程不拿真实密钥，只拿一次性令牌来调这里，我们转发到项目配置组
- 工具清单：给 pi 扩展拉取（工具真正执行在前端，见步骤 3）

画布内容从来不在后端存：节点/连线只在浏览器内存里，后端不碰。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import secrets
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

ROOT = Path(__file__).resolve().parents[1]
AGENT_DIR = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data" / "canvas_agent"
SESSION_FILE = DATA_DIR / "sessions.json"
SYSTEM_PROMPT_FILE = AGENT_DIR / "system_prompt.md"

DEFAULT_PROVIDER = "modelscope"
DEFAULT_MODEL = "Qwen/Qwen4-35B-A3B"
# 新会话优先用这个模型；用户配置组里没有它时，回退到组内第一个可用聊天模型。
PREFERRED_CHAT_MODELS = ("Qwen/Qwen4-35B-A3B",)
# 每个画布保留的历史对话条数，超出后从最旧的开始清。
MAX_ARCHIVED_SESSIONS = 30

# 会话内存表。落盘只是为了让"刷新/重启后还记得用哪个模型"，画布内容不在这里。
_STATE_LOCK = threading.Lock()
_SESSIONS: Dict[str, Dict[str, Any]] = {}
_CANVAS_INDEX: Dict[str, str] = {}


# ---------------------------------------------------------------------------
# 工具清单（步骤 3 由 pi 扩展拉取，前端执行）
# 字段说明：
#   name            给模型看的工具名
#   action          前端 CanvasAgentBridge 里的方法名
#   needs_approval  是否弹「请求批准」卡片（写操作都要，只读不要）
# ---------------------------------------------------------------------------
def _tool(name: str, label: str, action: str, description: str,
          parameters: Dict[str, Any], needs_approval: bool) -> Dict[str, Any]:
    return {
        "name": name,
        "label": label,
        "action": action,
        "description": description,
        "parameters": parameters,
        "needsApproval": needs_approval,
    }


CANVAS_TOOLS: List[Dict[str, Any]] = [
    _tool(
        "canvas_get_state", "查看画布", "getState",
        "读取当前画布的整体情况：节点数量、每个节点的 id/类型/位置/标题/运行状态、连线关系、资产库数量。改画布之前先用它了解现状。",
        {"type": "object", "properties": {}, "additionalProperties": False},
        False,
    ),
    _tool(
        "canvas_get_selection", "查看当前选中", "getSelection",
        "读取用户当前选中的节点（可能为空，也可能多选）。用户说「这个节点」「选中的」时用它。",
        {"type": "object", "properties": {}, "additionalProperties": False},
        False,
    ),
    _tool(
        "canvas_get_node", "查看节点详情", "getNode",
        "读取单个节点的完整信息：提示词、模型、参数、输入输出素材、运行状态。",
        {"type": "object", "properties": {"node_id": {"type": "string", "description": "节点 id"}},
         "required": ["node_id"], "additionalProperties": False},
        False,
    ),
    _tool(
        "canvas_list_assets", "查看资产库", "listAssets",
        "列出项目资产库里的素材（默认图片，可指定 video/audio/text）。给节点挂参考图时先从这里找。",
        {"type": "object", "properties": {"kind": {"type": "string", "description": "image / video / audio / text，默认 image"}},
         "additionalProperties": False},
        False,
    ),
    _tool(
        "canvas_focus_node", "聚焦节点", "focusNode",
        "把某个节点滚动到视野正中并选中，方便用户看到你改的是哪个。",
        {"type": "object", "properties": {"node_id": {"type": "string"}},
         "required": ["node_id"], "additionalProperties": False},
        False,
    ),
    _tool(
        "canvas_create_node", "新建节点", "createNode",
        "在画布上新建节点。kind 取值：text（文本/提示词）、image（图片生成）、video（视频生成）、loop（循环）。不给坐标时自动排在空白处。",
        {"type": "object", "properties": {
            "kind": {"type": "string", "description": "text / image / video / loop"},
            "prompt": {"type": "string", "description": "节点的提示词内容（文本节点/生成节点都可用）"},
            "x": {"type": "number"}, "y": {"type": "number"},
            "settings": {"type": "object", "description": "生成参数，如 {model, ratio, resolution, provider}"},
        }, "required": ["kind"], "additionalProperties": False},
        True,
    ),
    _tool(
        "canvas_update_node", "修改节点", "updateNode",
        "修改已有节点的参数：prompt、model、ratio、resolution、名称等。只传要改的字段，不要整包覆盖。",
        {"type": "object", "properties": {
            "node_id": {"type": "string"},
            "patch": {"type": "object", "description": "要修改的字段，例如 {prompt: 'xxx'} 或 {model: 'xxx'}"},
        }, "required": ["node_id", "patch"], "additionalProperties": False},
        True,
    ),
    _tool(
        "canvas_connect", "连接节点", "connect",
        "把两个节点连起来（数据流向 from → to），例如把文本节点连到图片生成节点作为提示词来源。",
        {"type": "object", "properties": {"from_node_id": {"type": "string"}, "to_node_id": {"type": "string"}},
         "required": ["from_node_id", "to_node_id"], "additionalProperties": False},
        True,
    ),
    _tool(
        "canvas_disconnect", "断开连线", "disconnect",
        "断开两个节点之间已有的连线。",
        {"type": "object", "properties": {"from_node_id": {"type": "string"}, "to_node_id": {"type": "string"}},
         "required": ["from_node_id", "to_node_id"], "additionalProperties": False},
        True,
    ),
    _tool(
        "canvas_delete_node", "删除节点", "deleteNode",
        "删除一个节点（会连带删除它的连线）。危险动作，调用前必须先跟用户确认要删哪个。",
        {"type": "object", "properties": {"node_id": {"type": "string"}},
         "required": ["node_id"], "additionalProperties": False},
        True,
    ),
    _tool(
        "canvas_run_node", "运行节点", "runNode",
        "运行一个图片/视频/文本生成节点，返回任务号。运行会消耗额度。",
        {"type": "object", "properties": {"node_id": {"type": "string"}},
         "required": ["node_id"], "additionalProperties": False},
        True,
    ),
]

_TOOL_MAP = {t["name"]: t for t in CANVAS_TOOLS}


# ---------------------------------------------------------------------------
# 会话存取
# ---------------------------------------------------------------------------
def _host():
    """延迟拿 main 模块，避免和 main.py 循环导入。"""
    import main  # noqa: WPS433  (运行时导入是有意为之)
    return main


def _now() -> float:
    return time.time()


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _canvas_key(canvas_id: str, user_id: Any) -> str:
    return f"{canvas_id}|{user_id}"


def _session_title(session: Dict[str, Any]) -> str:
    """历史列表的标题：取第一句用户提问，没有就用「新对话」。"""
    for item in session.get("messages") or []:
        if not isinstance(item, dict) or item.get("role") != "user":
            continue
        text = " ".join(str(item.get("content") or "").split())
        if text:
            return text[:24] + ("…" if len(text) > 24 else "")
    return "新对话"


def _message_count(session: Dict[str, Any]) -> int:
    messages = session.get("messages") or []
    return len(messages) if isinstance(messages, list) else 0


def _runtime_cursor(session: Dict[str, Any]) -> int:
    """会话已有 pi 运行时，返回它当前的事件序号；没有就是 0。"""
    from . import pi_manager
    runtime = pi_manager.peek_runtime(str(session.get("id") or ""))
    return runtime.event_cursor() if runtime else 0


def _public_session(session: Dict[str, Any]) -> Dict[str, Any]:
    """给前端的会话视图：绝不带 token_hash / 原始令牌。"""
    provider = str(session.get("provider") or "")
    model = str(session.get("model") or "")
    return {
        "id": session["id"],
        "canvas_id": session["canvas_id"],
        "user_id": session["user_id"],
        "provider": provider,
        "model": model,
        "model_label": _model_label(provider, model) if provider and model else model,
        "approval": bool(session.get("approval", True)),
        "messages": session.get("messages") or [],
        "title": _session_title(session),
        "message_count": _message_count(session),
        "archived_at": session.get("archived_at"),
        "active": not bool(session.get("archived_at")),
        "created_at": session.get("created_at"),
        "updated_at": session.get("updated_at"),
        "pi_started": bool(session.get("pi_session_id")),
        "event_cursor": _runtime_cursor(session),
    }


def _public_session_summary(session: Dict[str, Any]) -> Dict[str, Any]:
    """历史列表只传摘要，不带整段消息。"""
    provider = str(session.get("provider") or "")
    model = str(session.get("model") or "")
    return {
        "id": session["id"],
        "canvas_id": session["canvas_id"],
        "title": _session_title(session),
        "model": model,
        "model_label": _model_label(provider, model) if provider and model else model,
        "message_count": _message_count(session),
        "archived_at": session.get("archived_at"),
        "hidden_at": session.get("hidden_at"),
        "hidden": bool(session.get("hidden_at")),
        "active": not bool(session.get("archived_at")),
        "created_at": session.get("created_at"),
        "updated_at": session.get("updated_at"),
    }


def _load_sessions_locked() -> None:
    if not SESSION_FILE.exists():
        return
    try:
        raw = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if not isinstance(raw, dict):
        return
    sessions = raw.get("sessions")
    if isinstance(sessions, list):
        reissued = False
        for item in sessions:
            if not (isinstance(item, dict) and item.get("id") and item.get("canvas_id")):
                continue
            item = dict(item)
            if not str(item.get("token") or "").strip():
                # 明文令牌按设计不落盘：服务重启后补发一个新的，
                # 旧 pi 进程已随服务结束，不会有人拿着旧令牌再用。
                item["token"] = secrets.token_urlsafe(32)
                item["token_hash"] = _sha256(item["token"])
                item["reissued_at"] = _now()
                reissued = True
            _SESSIONS[str(item["id"])] = item
            # 同一画布可能换过人，索引回填到最新一条；归档的对话不能再抢回活跃位。
            if not item.get("archived_at"):
                _CANVAS_INDEX[_canvas_key(str(item["canvas_id"]), item.get("user_id"))] = str(item["id"])
        if reissued:
            _save_sessions_locked()


def _save_sessions_locked() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    # 明文令牌不落盘：重启后重新签发，旧令牌失效即可。
    serializable = []
    for item in _SESSIONS.values():
        row = dict(item)
        row.pop("token", None)
        serializable.append(row)
    payload = {"version": 1, "saved_at": _now(), "sessions": serializable}
    tmp = SESSION_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, SESSION_FILE)


def _ensure_loaded() -> None:
    if _SESSIONS:
        return
    with _STATE_LOCK:
        if not _SESSIONS:
            _load_sessions_locked()


def create_or_get_session(canvas_id: str, user: Dict[str, Any],
                          provider: str = "", model: str = "",
                          api_profile_id: str = "") -> Dict[str, Any]:
    """同一画布 + 同一用户只保留一份会话；换模型就改这份，不新建。"""
    user_id = user.get("id")
    provider = (provider or "").strip() or DEFAULT_PROVIDER
    model = (model or "").strip() or DEFAULT_MODEL
    _ensure_loaded()
    with _STATE_LOCK:
        sid = _CANVAS_INDEX.get(_canvas_key(canvas_id, user_id))
        now = _now()
        if sid and sid in _SESSIONS:
            session = _SESSIONS[sid]
            if provider:
                session["provider"] = provider
            if model:
                session["model"] = model
            if api_profile_id:
                session["api_profile_id"] = api_profile_id
            if not session.get("token"):
                # 服务重启后内存令牌会丢，补发一个，旧令牌自然失效。
                token = secrets.token_urlsafe(32)
                session["token"] = token
                session["token_hash"] = _sha256(token)
            session["updated_at"] = now
            _save_sessions_locked()
            return session
        token = secrets.token_urlsafe(32)
        session = {
            "id": "ca_" + secrets.token_hex(8),
            "canvas_id": canvas_id,
            "user_id": user_id,
            "api_profile_id": api_profile_id or (user.get("api_profile_id") or "").strip(),
            "provider": provider,
            "model": model,
            "approval": True,
            "token_hash": _sha256(token),
            "token": token,  # 只在内存里活；落盘前会被剔除
            "created_at": now,
            "updated_at": now,
            "messages": [],
            "pi_session_id": "",
        }
        _SESSIONS[session["id"]] = session
        _CANVAS_INDEX[_canvas_key(canvas_id, user_id)] = session["id"]
        _save_sessions_locked()
        return session


def get_session(session_id: str) -> Optional[Dict[str, Any]]:
    _ensure_loaded()
    with _STATE_LOCK:
        return _SESSIONS.get(session_id)


def find_session_by_token(token: str) -> Optional[Dict[str, Any]]:
    if not token:
        return None
    digest = _sha256(token)
    _ensure_loaded()
    with _STATE_LOCK:
        for session in _SESSIONS.values():
            if hmac_compare(str(session.get("token_hash") or ""), digest):
                return session
    return None


def hmac_compare(a: str, b: str) -> bool:
    import hmac as _hmac
    return _hmac.compare_digest(a, b)


def update_session(session_id: str, **fields: Any) -> Optional[Dict[str, Any]]:
    _ensure_loaded()
    with _STATE_LOCK:
        session = _SESSIONS.get(session_id)
        if not session:
            return None
        session.update(fields)
        session["updated_at"] = _now()
        _save_sessions_locked()
        return session


def _append_message_locked(session: Dict[str, Any], role: str, content: str,
                           **extra: Any) -> None:
    messages = session.setdefault("messages", [])
    if not isinstance(messages, list):
        messages = session["messages"] = []
    item = {"role": role, "content": str(content or ""), "at": _now()}
    item.update({k: v for k, v in extra.items() if v is not None})
    messages.append(item)
    session["messages"] = messages[-200:]  # 面板历史只留最近 200 条
    session["updated_at"] = _now()


def append_message(session_id: str, role: str, content: str, **extra: Any) -> None:
    _ensure_loaded()
    with _STATE_LOCK:
        session = _SESSIONS.get(session_id)
        if not session:
            return
        _append_message_locked(session, role, content, **extra)
        _save_sessions_locked()


def _assistant_text(message: Dict[str, Any]) -> str:
    """从 pi 的 message_end 里取出助手回复的纯文本。"""
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and part.get("type") == "text":
                text = part.get("text")
                if isinstance(text, str):
                    parts.append(text)
        return "".join(parts)
    text = message.get("text")
    return text if isinstance(text, str) else ""


def record_transcript_events(session_id: str, events: List[Dict[str, Any]],
                             epoch: str = "") -> None:
    """把事件流里助手的最终回复补进会话历史。

    events 是按 cursor 增量拉取的，同一事件可能被多个标签页各读一次；
    用 transcript_seq 记录已处理到的序号，保证一轮回复只落一条。
    pi 进程重启后事件序号会从 1 重来，所以用 epoch 判断并重置序号。
    """
    if not events:
        return
    _ensure_loaded()
    with _STATE_LOCK:
        session = _SESSIONS.get(session_id)
        if not session:
            return
        if epoch and session.get("transcript_epoch") != epoch:
            session["transcript_epoch"] = epoch
            session["transcript_seq"] = 0
        last_seq = int(session.get("transcript_seq") or 0)
        changed = False
        for event in events:
            if not isinstance(event, dict):
                continue
            seq = event.get("_seq")
            if not isinstance(seq, int) or seq <= last_seq:
                continue
            last_seq = seq
            if event.get("type") != "message_end":
                continue
            message = event.get("message") or {}
            if not isinstance(message, dict) or message.get("role") != "assistant":
                continue
            if message.get("stopReason") == "error":
                continue
            text = _assistant_text(message)
            if not text.strip():
                continue
            _append_message_locked(session, "assistant", text)
            changed = True
        if session.get("transcript_seq") != last_seq:
            session["transcript_seq"] = last_seq
            changed = True
        if changed:
            _save_sessions_locked()


def list_canvas_sessions(canvas_id: str, user_id: Any,
                         include_hidden: bool = False) -> List[Dict[str, Any]]:
    _ensure_loaded()
    with _STATE_LOCK:
        rows = [item for item in _SESSIONS.values()
                if item.get("canvas_id") == canvas_id and item.get("user_id") == user_id
                and (include_hidden or not item.get("hidden_at"))]
        rows.sort(key=lambda item: float(item.get("updated_at") or 0), reverse=True)
        return rows


def hide_session(session_id: str) -> Optional[Dict[str, Any]]:
    """手动归档：从历史列表里收起来，消息仍留在磁盘上。"""
    _ensure_loaded()
    with _STATE_LOCK:
        session = _SESSIONS.get(session_id)
        if not session:
            return None
        session["hidden_at"] = _now()
        session["updated_at"] = _now()
        _save_sessions_locked()
        return session


def find_active_session(canvas_id: str, user_id: Any) -> Optional[Dict[str, Any]]:
    _ensure_loaded()
    with _STATE_LOCK:
        sid = _CANVAS_INDEX.get(_canvas_key(canvas_id, user_id))
        return _SESSIONS.get(sid) if sid else None


def _trim_archived_locked(canvas_id: str, user_id: Any) -> List[str]:
    """每张画布只留最近 MAX_ARCHIVED_SESSIONS 条历史，返回被清掉的会话 id。"""
    archived = [item for item in _SESSIONS.values()
                if item.get("canvas_id") == canvas_id
                and item.get("user_id") == user_id
                and item.get("archived_at")]
    archived.sort(key=lambda item: float(item.get("archived_at") or 0), reverse=True)
    removed = []
    for stale in archived[MAX_ARCHIVED_SESSIONS:]:
        sid = str(stale.get("id"))
        _SESSIONS.pop(sid, None)
        removed.append(sid)
    return removed


def archive_session(session_id: str) -> Optional[Dict[str, Any]]:
    """结束当前对话但不删除：挪进历史，等用户随时接续。"""
    _ensure_loaded()
    with _STATE_LOCK:
        session = _SESSIONS.get(session_id)
        if not session:
            return None
        key = _canvas_key(str(session.get("canvas_id")), session.get("user_id"))
        if _CANVAS_INDEX.get(key) == session_id:
            _CANVAS_INDEX.pop(key, None)
        session["archived_at"] = _now()
        _trim_archived_locked(str(session.get("canvas_id")), session.get("user_id"))
        _save_sessions_locked()
        return session


def resume_session(session_id: str, canvas_id: str, user_id: Any) -> Optional[Dict[str, Any]]:
    """把一条历史对话重新变成当前会话；原来的当前对话自动归档。"""
    _ensure_loaded()
    with _STATE_LOCK:
        target = _SESSIONS.get(session_id)
        if not target:
            return None
        if target.get("canvas_id") != canvas_id or target.get("user_id") != user_id:
            return None
        key = _canvas_key(canvas_id, user_id)
        current_id = _CANVAS_INDEX.get(key)
        if current_id and current_id != session_id:
            current = _SESSIONS.get(current_id)
            if current:
                if current.get("messages"):
                    current["archived_at"] = _now()
                else:
                    # 空白对话没有回顾价值，直接丢掉。
                    _SESSIONS.pop(current_id, None)
        target.pop("archived_at", None)
        target.pop("hidden_at", None)
        if not target.get("token"):
            token = secrets.token_urlsafe(32)
            target["token"] = token
            target["token_hash"] = _sha256(token)
        target["updated_at"] = _now()
        _CANVAS_INDEX[key] = session_id
        _trim_archived_locked(canvas_id, user_id)
        _save_sessions_locked()
        return target


def end_session(session_id: str) -> bool:
    _ensure_loaded()
    with _STATE_LOCK:
        session = _SESSIONS.pop(session_id, None)
        if not session:
            return False
        key = _canvas_key(str(session.get("canvas_id")), session.get("user_id"))
        if _CANVAS_INDEX.get(key) == session_id:
            _CANVAS_INDEX.pop(key, None)
        _save_sessions_locked()
        return True


# ---------------------------------------------------------------------------
# 鉴权小工具
# ---------------------------------------------------------------------------
def bearer_token(request: Request) -> str:
    header = request.headers.get("authorization") or ""
    if header.lower().startswith("bearer "):
        return header[7:].strip()
    return ""


def _require_user(request: Request) -> Dict[str, Any]:
    host = _host()
    user = getattr(request.state, "user", None) or host.authenticated_user(request)
    if not user:
        raise HTTPException(status_code=401, detail="请先登录后再使用画布助手。")
    return user


def _require_canvas_view(request: Request, canvas_id: str, user: Dict[str, Any],
                         minimum: str = "viewer") -> Dict[str, Any]:
    host = _host()
    canvas = host.load_canvas(canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="找不到这张画布。")
    host.require_canvas_access(canvas, user, minimum)
    return canvas


def _session_from_request(request: Request) -> Dict[str, Any]:
    session = find_session_by_token(bearer_token(request))
    if not session:
        raise HTTPException(status_code=401, detail="画布助手令牌无效，请重新打开助手面板。")
    return session


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------
router = APIRouter(prefix="/api/canvas-agent", tags=["canvas-agent"])


@router.get("/health")
def agent_health():
    _ensure_loaded()
    with _STATE_LOCK:
        count = len(_SESSIONS)
    return {
        "ok": True,
        "sessions": count,
        "pi": {
            "available": _pi_cli_path() is not None,
            "cli": _pi_cli_path() or "",
        },
        "default_provider": DEFAULT_PROVIDER,
        "default_model": DEFAULT_MODEL,
        "tools": [t["name"] for t in CANVAS_TOOLS],
    }


def _pi_cli_path() -> Optional[str]:
    """找 npm 全局安装的 pi 入口；找不到就返回 None（面板会提示）。"""
    candidate = Path.home() / "AppData" / "Roaming" / "npm" / "node_modules" / \
        "@earendil-works" / "pi-coding-agent" / "dist" / "bundle" / "cli.js"
    if candidate.exists():
        return str(candidate)
    override = (os.environ.get("CANVAS_AGENT_PI_CLI") or "").strip()
    if override and Path(override).exists():
        return override
    return None


@router.post("/session")
async def create_session(request: Request):
    """打开面板时调用：拿到（或新建）当前画布的会话。"""
    body = await _read_json(request)
    canvas_id = str(body.get("canvas_id") or "").strip()
    if not canvas_id:
        raise HTTPException(status_code=400, detail="缺少 canvas_id。")
    user = _require_user(request)
    _require_canvas_view(request, canvas_id, user, "viewer")
    host = _host()
    # 配置组决定"能用哪些模型、扣谁的钱"，必须在建会话时就定下来。
    profile = host.request_api_profile(request, allow_admin_selection=False, require_enabled=True)
    profile_id = str(profile.get("id") or "")
    first_model = _first_chat_model(profile)
    provider = str(body.get("provider") or "").strip()
    model = str(body.get("model") or "").strip()
    existing = find_active_session(canvas_id, user.get("id"))
    if not (provider and model):
        # 已有对话沿用原来的模型；只有新对话才套默认模型。
        if existing and existing.get("provider") and existing.get("model"):
            provider = str(existing.get("provider"))
            model = str(existing.get("model"))
        elif first_model:
            provider, model = first_model
    session = create_or_get_session(
        canvas_id, user,
        provider=provider,
        model=model,
        api_profile_id=profile_id,
    )
    token = session.get("token") or ""
    return {
        "session": _public_session(session),
        "token": token,
        "tools": CANVAS_TOOLS,
    }


def _first_chat_model(profile: Dict[str, Any]):
    """配置组里优先默认模型，没有就用第一个可用聊天 (provider, model)。"""
    available = []
    for cfg in profile.get("providers") or []:
        if not isinstance(cfg, dict) or not cfg.get("enabled", True):
            continue
        provider_id = str(cfg.get("id") or "")
        if not provider_id:
            continue
        for model in cfg.get("chat_models") or []:
            model = str(model or "").strip()
            if model:
                available.append((provider_id, model))
    for preferred in PREFERRED_CHAT_MODELS:
        for provider_id, model in available:
            if model == preferred:
                return provider_id, model
    return available[0] if available else None


@router.get("/session")
async def get_session_info(request: Request):
    canvas_id = str(request.query_params.get("canvas_id") or "").strip()
    if not canvas_id:
        raise HTTPException(status_code=400, detail="缺少 canvas_id。")
    user = _require_user(request)
    _require_canvas_view(request, canvas_id, user, "viewer")
    _ensure_loaded()
    with _STATE_LOCK:
        key = _canvas_key(canvas_id, user.get("id"))
        sid = _CANVAS_INDEX.get(key)
        session = _SESSIONS.get(sid) if sid else None
    if not session:
        # 用 404 明确表示"这个画布还没有会话"，前端据此新建；
        # 返回 {"session": null} 会让前端把 null 当成会话对象，后续 PATCH 才发现 id 不存在。
        raise HTTPException(status_code=404, detail="这个画布还没有会话。")
    return {"session": _public_session(session)}


@router.delete("/session/{session_id}")
async def delete_session(session_id: str, request: Request):
    user = _require_user(request)
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在。")
    if session.get("user_id") != user.get("id") and user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="只能结束自己的会话。")
    from . import pi_manager

    archive_session(session_id)
    # 会话归档后 pi 子进程也必须停，否则它会一直占着内存等下一句话。
    pi_manager.drop_runtime(session_id)
    return {"ok": True, "archived": True}


@router.post("/session/{session_id}/archive")
async def archive_history_session(session_id: str, request: Request):
    """手动归档一条历史对话：从列表里收起来，消息保留。"""
    user = _require_user(request)
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在。")
    if session.get("user_id") != user.get("id") and user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="只能归档自己的对话。")
    canvas_id = str(session.get("canvas_id") or "")
    _require_canvas_view(request, canvas_id, user, "viewer")
    active = find_active_session(canvas_id, session.get("user_id"))
    if active and str(active.get("id")) == session_id:
        raise HTTPException(status_code=400, detail="当前对话不能归档，先开一个新对话。")
    from . import pi_manager

    updated = hide_session(session_id)
    if not updated:
        raise HTTPException(status_code=404, detail="会话不存在。")
    pi_manager.drop_runtime(session_id)
    return {"ok": True, "archived": True, "session": _public_session_summary(updated)}


@router.get("/history")
async def list_history(request: Request):
    """面板「历史对话」：同一张画布里这个用户过去的对话。"""
    canvas_id = str(request.query_params.get("canvas_id") or "").strip()
    if not canvas_id:
        raise HTTPException(status_code=400, detail="缺少 canvas_id。")
    user = _require_user(request)
    _require_canvas_view(request, canvas_id, user, "viewer")
    rows = list_canvas_sessions(canvas_id, user.get("id"))
    return {"sessions": [_public_session_summary(item) for item in rows]}


@router.post("/session/{session_id}/resume")
async def resume_history_session(session_id: str, request: Request):
    """把一条历史对话接续成当前对话；原来的当前对话自动归档。"""
    from . import pi_manager

    user = _require_user(request)
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在。")
    if session.get("user_id") != user.get("id") and user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="只能接续自己的对话。")
    canvas_id = str(session.get("canvas_id") or "")
    _require_canvas_view(request, canvas_id, user, "viewer")
    previous = find_active_session(canvas_id, session.get("user_id"))
    previous_id = str(previous.get("id")) if previous and previous.get("id") != session_id else ""
    updated = resume_session(session_id, canvas_id, session.get("user_id"))
    if not updated:
        raise HTTPException(status_code=404, detail="会话不存在。")
    if previous_id:
        pi_manager.drop_runtime(previous_id)
    return {
        "session": _public_session(updated),
        "token": updated.get("token") or "",
    }


@router.patch("/session/{session_id}")
async def patch_session(session_id: str, request: Request):
    """面板切模型 / 开关审批 / 清历史。"resume" 不在这里，步骤 2 再接 pi。"""
    user = _require_user(request)
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在。")
    if session.get("user_id") != user.get("id") and user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="只能改自己的会话。")
    body = await _read_json(request)
    fields: Dict[str, Any] = {}
    if "provider" in body and str(body.get("provider") or "").strip():
        fields["provider"] = str(body["provider"]).strip()
    if "model" in body and str(body.get("model") or "").strip():
        fields["model"] = str(body["model"]).strip()
    if "approval" in body:
        fields["approval"] = bool(body.get("approval"))
    if body.get("clear_messages"):
        fields["messages"] = []
    updated = update_session(session_id, **fields) if fields else session
    return {"session": _public_session(updated or session)}


@router.get("/models")
async def list_models(request: Request):
    """面板模型下拉的数据源：只列当前用户配置组里真正可用的聊天模型。"""
    _require_user(request)
    host = _host()
    profile = host.request_api_profile(request, allow_admin_selection=False, require_enabled=True)
    profile_id = str(profile.get("id") or "")
    groups: List[Dict[str, Any]] = []
    for cfg in profile.get("providers") or []:
        if not isinstance(cfg, dict) or not cfg.get("enabled", True):
            continue
        provider_id = str(cfg.get("id") or "")
        chat_models = cfg.get("chat_models") or []
        if not provider_id or not chat_models:
            continue
        label = cfg.get("name") or _provider_label(provider_id, cfg)
        models = []
        for model in chat_models:
            models.append({
                "id": str(model),
                "name": _model_label(provider_id, str(model)),
                "provider": provider_id,
                "provider_label": label,
            })
        groups.append({"provider": provider_id, "label": label, "models": models})
    return {
        "profile_id": profile_id,
        "groups": groups,
        "default": {"provider": DEFAULT_PROVIDER, "model": DEFAULT_MODEL},
    }


def _provider_label(provider_id: str, cfg: Dict[str, Any]) -> str:
    return {
        "modelscope": "魔搭 ModelScope",
        "runninghub": "RunningHub",
        "volcengine": "火山方舟",
        "comfly": "Comfly",
    }.get(provider_id, str(cfg.get("label") or provider_id))


def _model_label(provider: str, model: str) -> str:
    base = model.split("/")[-1]
    if ":" in base:
        base = base.split(":")[0]
    return base


# ---------------------------------------------------------------------------
# 模型代理：pi 认作 OpenAI 兼容接口，真实密钥不出后端
# 路径挂在 /pi/ 前缀下：这一类接口给 pi 子进程用一次性令牌自证，
# 由 main.py 的全局登录中间件放行（见 AUTH_PUBLIC_PREFIXES）。
# ---------------------------------------------------------------------------
@router.post("/pi/llm/v1/chat/completions")
async def proxy_chat_completions(request: Request):
    from . import pi_manager

    session = _session_from_request(request)
    body = await _read_json(request)
    host = _host()
    try:
        base, headers, model = host.resolve_chat_provider(
            session["provider"], session["model"], session["model"],
            session.get("api_profile_id") or "",
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - 转成 502，别把异常细节泄露给浏览器
        raise HTTPException(status_code=502, detail=f"模型配置不可用：{exc}")

    payload = dict(body or {})
    payload["model"] = model  # 强制用会话里的模型，防止 pi 侧串模型
    stream = bool(payload.get("stream"))
    url = f"{base.rstrip('/')}/chat/completions"
    timeout = httpx.Timeout(connect=20.0, read=600.0, write=60.0, pool=20.0)

    if not stream:
        try:
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                resp = await client.post(url, headers=headers, json=payload)
                data = resp.json() if resp.content else {}
                return JSONResponse(status_code=resp.status_code, content=data)
        except Exception as exc:  # noqa: BLE001 - InvalidURL/代理配置错误也要转成 502
            host.log_net_error("canvas-agent-chat", exc, url)
            raise HTTPException(status_code=502, detail=f"上游模型连接失败：{exc}")

    async def passthrough():
        # trust_env=False 是必须的：这台机器的 HTTP(S)_PROXY/ALL_PROXY 里有格式不规范的
        # 值（如 http://[::1]:1]），httpx 默认读环境代理，构造客户端时直接抛 InvalidURL，
        # 而 InvalidURL 不是 HTTPError，异常会穿出生成器——前端/pi 收到的就是一条空流。
        head = bytearray()
        seen = 0
        try:
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                async with client.stream("POST", url, headers=headers, json=payload) as resp:
                    if resp.status_code >= 400:
                        detail = (await resp.aread()).decode("utf-8", "replace")[:500]
                        pi_manager._debug_write("llm-error", {
                            "status": resp.status_code, "detail": detail,
                        })
                        msg = json.dumps({"error": {"message": f"上游返回 {resp.status_code}: {detail}"}},
                                         ensure_ascii=False)
                        yield f"data: {msg}\n\n"
                        yield "data: [DONE]\n\n"
                        return
                    async for chunk in resp.aiter_raw():
                        if chunk:
                            seen += len(chunk)
                            if len(head) < 1200:
                                head.extend(chunk[:1200 - len(head)])
                            yield chunk
        except Exception as exc:  # noqa: BLE001 - 任何客户端侧异常都要落日志再告诉 pi
            host.log_net_error("canvas-agent-chat", exc, url)
            pi_manager._debug_write("llm-exception", {"error": str(exc)[:400]})
            msg = json.dumps({"error": {"message": f"上游连接失败：{exc}"}}, ensure_ascii=False)
            yield f"data: {msg}\n\n"
            yield "data: [DONE]\n\n"
        finally:
            # 空回复时这是唯一能看出上游到底吐了什么的证据。
            pi_manager._debug_write("llm-sse", {
                "bytes": seen,
                "head": head.decode("utf-8", "replace"),
            })

    return StreamingResponse(passthrough(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    })


# ---------------------------------------------------------------------------
# 工具清单（步骤 3 由 pi 扩展使用；pi 用令牌自证，不走浏览器登录）
# ---------------------------------------------------------------------------
@router.get("/pi/tools")
def list_pi_tools(request: Request):
    _session_from_request(request)
    return {"tools": CANVAS_TOOLS}


async def _read_json(request: Request) -> Dict[str, Any]:
    try:
        data = await request.json()
    except Exception:  # noqa: BLE001
        return {}
    return data if isinstance(data, dict) else {}


# ---------------------------------------------------------------------------
# 工具调用与审批
#
# 一次工具调用的生命线（pi 是手，浏览器是执行者，后端只做传递与把关）：
#   pi 发起 → pending_approval（如需批准）→ 用户点头 → pending_exec
#           → 浏览器执行 → 回填结果 → done → pi 继续思考
# 后端绝不自己执行画布动作：节点只在浏览器内存里。
# ---------------------------------------------------------------------------
_TOOL_LOCK = threading.Lock()
_TOOL_CALLS: Dict[str, Dict[str, Any]] = {}
TOOL_CALL_TTL = 900.0  # 15 分钟后清理，避免内存无限长
TOOL_WAIT_LIMIT = 120.0


def _prune_tool_calls_locked() -> None:
    now = time.time()
    stale = [
        call_id for call_id, call in _TOOL_CALLS.items()
        if now - float(call.get("created_at") or 0) > TOOL_CALL_TTL
    ]
    for call_id in stale:
        _TOOL_CALLS.pop(call_id, None)


def _new_tool_call(session: Dict[str, Any], tool_name: str,
                   payload: Dict[str, Any]) -> Dict[str, Any]:
    tool = _TOOL_MAP.get(tool_name)
    if not tool:
        raise HTTPException(status_code=404, detail=f"没有这个画布工具：{tool_name}")
    needs_approval = bool(tool.get("needsApproval")) and bool(session.get("approval", True))
    call_id = "tc_" + secrets.token_hex(8)
    with _TOOL_LOCK:
        _prune_tool_calls_locked()
        call = {
            "id": call_id,
            "session": session["id"],
            "tool": tool_name,
            "label": tool.get("label") or tool_name,
            "action": tool.get("action") or tool_name,
            "input": payload,
            "needs_approval": needs_approval,
            "status": "pending_approval" if needs_approval else "pending_exec",
            "created_at": time.time(),
            "result": None,
        }
        _TOOL_CALLS[call_id] = call
    return call


def _get_tool_call(call_id: str) -> Optional[Dict[str, Any]]:
    with _TOOL_LOCK:
        return _TOOL_CALLS.get(call_id)


def _public_tool_call(call: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": call["id"],
        "tool": call["tool"],
        "label": call["label"],
        "action": call["action"],
        "input": call["input"],
        "needs_approval": call["needs_approval"],
        "status": call["status"],
        "created_at": call["created_at"],
    }


def _session_for_user(session_id: str, user: Dict[str, Any]) -> Dict[str, Any]:
    """会话只能由它自己的主人操作，避免跨用户偷看别人的对话。"""
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="这个画布还没有助手会话，请先新建。")
    if str(session.get("user_id")) != str(user.get("id")):
        raise HTTPException(status_code=403, detail="这不是你的会话。")
    return session


@router.post("/pi/tool")
async def pi_start_tool(request: Request):
    """pi 扩展发起一次工具调用；立刻返回调用单，由 pi 侧轮询结果。"""
    session = _session_from_request(request)
    body = await _read_json(request)
    tool_name = str(body.get("tool") or "").strip()
    payload = body.get("input") if isinstance(body.get("input"), dict) else {}
    call = _new_tool_call(session, tool_name, payload)
    return {"ok": True, "id": call["id"], "status": call["status"]}


@router.get("/pi/tool/{call_id}")
def pi_poll_tool(call_id: str, request: Request):
    """pi 扩展轮询：还在等就返回 waiting，执行完返回结果文本。"""
    session = _session_from_request(request)
    call = _get_tool_call(call_id)
    if not call or call["session"] != session["id"]:
        raise HTTPException(status_code=404, detail="找不到这次工具调用。")
    return _poll_payload(call)


def _poll_payload(call: Dict[str, Any]) -> Dict[str, Any]:
    """把一次工具调用的当前状态翻译成 pi 能直接用的结果。"""
    if call["status"] == "done":
        result = call.get("result") or {}
        return {
            "ok": bool(result.get("ok", True)),
            "text": str(result.get("text") or ""),
            "status": "done",
            "error": str(result.get("error") or ""),
        }
    if call["status"] == "rejected":
        return {"ok": False, "text": "", "status": "rejected",
                "error": "用户拒绝了这次改动，请停下来问清楚再试。"}
    if time.time() - float(call.get("created_at") or 0) > TOOL_WAIT_LIMIT:
        return {"ok": False, "text": "", "status": "timeout",
                "error": "等太久了（用户没批准或页面没响应），这次操作作废。"}
    return {"ok": True, "status": call["status"], "waiting": True,
            "text": "", "error": ""}


@router.get("/session/{session_id}/pending")
async def pending_tool_calls(session_id: str, request: Request):
    """浏览器轮询：有哪些工具调用在等我（审批或执行）。"""
    user = _require_user(request)
    session = _session_for_user(session_id, user)
    with _TOOL_LOCK:
        _prune_tool_calls_locked()
        items = [
            _public_tool_call(call) for call in _TOOL_CALLS.values()
            if call["session"] == session["id"]
            and call["status"] in ("pending_approval", "pending_exec")
        ]
    items.sort(key=lambda item: item.get("created_at") or 0)
    return {"calls": items, "approval": bool(session.get("approval", True))}


@router.post("/pi/tool/{call_id}/approve")
async def approve_tool_call(call_id: str, request: Request):
    """用户点「批准」或「拒绝」。"""
    user = _require_user(request)
    body = await _read_json(request)
    approved = bool(body.get("approved"))
    with _TOOL_LOCK:
        call = _TOOL_CALLS.get(call_id)
        if not call:
            raise HTTPException(status_code=404, detail="这次工具调用已经失效。")
        if str(call.get("session")) != "":
            session = get_session(str(call["session"]))
            if not session or str(session.get("user_id")) != str(user.get("id")):
                raise HTTPException(status_code=403, detail="这不是你的会话。")
        if call["status"] != "pending_approval":
            return {"ok": True, "status": call["status"], "unchanged": True}
        call["status"] = "pending_exec" if approved else "rejected"
        call["decided_at"] = time.time()
    return {"ok": True, "status": call["status"]}


@router.post("/pi/tool/{call_id}/result")
async def submit_tool_result(call_id: str, request: Request):
    """浏览器执行完把结果交回来，pi 那边就能继续了。"""
    user = _require_user(request)
    body = await _read_json(request)
    with _TOOL_LOCK:
        call = _TOOL_CALLS.get(call_id)
        if not call:
            raise HTTPException(status_code=404, detail="这次工具调用已经失效。")
        session = get_session(str(call["session"]))
        if not session or str(session.get("user_id")) != str(user.get("id")):
            raise HTTPException(status_code=403, detail="这不是你的会话。")
        call["status"] = "done"
        call["result"] = {
            "ok": bool(body.get("ok", True)),
            "text": str(body.get("text") or "")[:8000],
            "error": str(body.get("error") or "")[:2000],
        }
        call["finished_at"] = time.time()
    return {"ok": True, "status": "done"}


# ---------------------------------------------------------------------------
# 对话：启动 pi、发消息、拉事件
# ---------------------------------------------------------------------------
@router.post("/session/{session_id}/chat")
async def chat_with_agent(session_id: str, request: Request):
    """把用户这句话交给 pi。真正的回复通过 /events 增量拉取。"""
    from . import pi_manager

    user = _require_user(request)
    session = _session_for_user(session_id, user)
    body = await _read_json(request)
    text = str(body.get("message") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="消息是空的。")
    if not session.get("model") or not session.get("provider"):
        raise HTTPException(status_code=400, detail="还没有选模型，先选一个再开始。")

    runtime = pi_manager.get_runtime(session)
    try:
        # start() 要等 pi 进程握手、prompt() 要等模型收下这条消息，两者都是同步阻塞。
        # 直接在这里调用会把整个事件循环堵住——同一时刻浏览器的 events/pending 轮询
        # 和静态资源全部排队，界面就表现为"一直转圈、点什么都没反应"。放进线程池。
        await asyncio.to_thread(runtime.start)
        await asyncio.to_thread(runtime.prompt, text)
    except pi_manager.PiError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    append_message(session_id, "user", text)
    return {"ok": True, "session": session_id}


@router.get("/session/{session_id}/events")
async def agent_events(session_id: str, request: Request, after: int = 0):
    """增量事件：前端每 300 毫秒拉一次，用 cursor 接着往下读。"""
    from . import pi_manager

    user = _require_user(request)
    session = _session_for_user(session_id, user)
    runtime = pi_manager.get_runtime(session)
    payload = runtime.read_events(after=after)
    # 顺手把助手的最终回复补进会话历史，刷新/切回对话时才有内容可回显。
    record_transcript_events(session_id, payload.get("events") or [], epoch=runtime.epoch)
    return payload


@router.post("/session/{session_id}/abort")
async def abort_agent(session_id: str, request: Request):
    from . import pi_manager

    user = _require_user(request)
    session = _session_for_user(session_id, user)
    runtime = pi_manager.get_runtime(session)
    await asyncio.to_thread(runtime.abort)
    return {"ok": True}


@router.get("/session/{session_id}/pi")
async def agent_process_status(session_id: str, request: Request):
    from . import pi_manager

    user = _require_user(request)
    session = _session_for_user(session_id, user)
    runtime = pi_manager.get_runtime(session)
    return runtime.status()


def register_canvas_agent(app) -> None:
    app.include_router(router)