# 画布 Agent 开发计划书

> **状态：已执行（存档）**｜2026-12-08 标记。P0 三步真机验收全部通过（只读分支 / 写操作审批 / 运行审批），P1 收尾完成（全量测试、日志清理、文档与提交）。本文件此后作为该功能的最终交接与验收记录，不再代表进行中的任务。

- 接手环境：Google Antigravity（或任何能读文件、跑命令的 AI 开发环境）
- 代码位置：`C:\AI\Infinite-Canvas`
- 相关既有文档：`AGENTS.md`（项目硬规则）、`docs/superpowers/specs/`（画布历史方案）

---

## 一、这个功能是什么

在无限画布里加一个「AI 对话助手」：点画布右下角的按钮，右侧滑出一个对话面板；用户用中文说「帮我在空白处加一个文生图节点，提示词写赛博朋克城市，然后跑一下」，助手就会真的在画布上建节点、连线、触发生成。

助手的大脑用的是 **pi**（`@earendil-works/pi-coding-agent`，本机 npm 全局安装的编码 Agent），它在本地跑一个子进程，通过项目自己的模型通道（ModelScope / 火山 / RunningHub 等配置组里的模型）思考。

**它跟普通聊天框的区别**：普通聊天框只能吐文字；这个助手能操作画布——建节点、改节点、连线、断线、删节点、跑生成。

---

## 二、已经定死的边界（用户拍板，不要自己改）

| 项 | 决定 | 含义 |
|---|---|---|
| 权限边界 | **只许碰画布，不许碰项目** | 助手只能通过画布工具操作当前画布内容；不许读改项目源码/配置/数据库，不许执行终端命令，不许联网 |
| 画布操作范围 | 可建、可改、可连、可删、可跑 | 不是只读，也不是只允许新建 |
| 模型来源 | **项目自己的 API 配置组** | 走项目现有权限、额度、用量审计；普通用户拿不到别人的 key |
| 默认模型 | `modelscope` / `Qwen/Qwen3-235B-A22B` | 会话里可切换；用户实测时改用过 `Qwen/Qwen4-35B-A3B` |
| 审批 | **默认开启** | 建/改/连/删/跑都要用户在面板上点「批准」，只读工具（看画布、看节点、搜素材）不打扰 |
| UI 范围 | 除语音识别外全做 | `/` 技能菜单、`@` 引用、创作设置、模型+比例/清晰度、请求批准 |
| 会话归属 | **每个画布一个对话** | 会话绑定画布 id + 用户 id，换画布不串 |

---

## 三、架构：三层分工（核心设计，改动时不要破坏）

```
浏览器（画布页面）
  ├─ 对话面板 static/js/canvas-agent.js      ← 只负责显示 + 执行画布动作
  ├─ 画布动作 window.CanvasAgentBridge        ← 真正的建/连/跑，改的是内存里的 nodes
  └─ 每 300ms 拉一次事件 / 每 500ms 拉一次待办
        │  HTTP（带登录 Cookie）
        ▼
Python 服务（main.py + canvas_agent/）
  ├─ 会话、令牌、消息记录                     ← canvas_agent/routes.py
  ├─ 模型代理 /pi/llm/v1/chat/completions     ← 用项目密钥转发，密钥不出后端
  ├─ 工具审批门 /pi/tool / /pi/tool/{id}      ← 写操作等人点头
  └─ pi 子进程管理                            ← canvas_agent/pi_manager.py
        │  spawn node ... --mode rpc（JSONL 管道）
        ▼
pi 子进程（无内置工具）
  └─ 唯一扩展 canvas_agent/pi/canvas-bridge.mjs
        ├─ 注册 provider「canvas-project」→ 指向本服务的代理地址
        └─ 注册 11 个画布工具 → 实际动作转发回 Python
```

**为什么这么分**（重要，别为了"简化"合并回去）：

1. **画布动作必须在浏览器里做**。`nodes`、连线、撤销栈、协作同步全在页面内存里，后端直接改文件会和内存状态打架、撤销不了、别人也看不到。
2. **密钥必须留在后端**。pi 拿到的只是一个一次性会话令牌，它请求模型时打到本服务的代理，代理再用项目自己的 `resolve_chat_provider` 取密钥转发，并记用量。
3. **pi 不许有内置工具**。启动带 `--no-builtin-tools`（注意不是 `--no-tools`，后者会把扩展工具也关掉），它唯一的"手"就是画布工具。

---

## 四、进度（8 步计划）

| 步骤 | 内容 | 状态 | 证据 |
|---|---|---|---|
| 0 | 跑通基线测试 | ✅ | `Ran 848 tests`，7 红（既有问题，与本次无关） |
| 1 | 后端骨架：会话、令牌、模型代理、工具清单 | ✅ | commit `db2b1ef`，12 条单测 |
| 2 | pi 技术验证：用自定义 provider 认项目模型 | ✅ | 真起 pi 进程，事件流贯通 |
| 3 | pi 扩展注册画布工具 | ✅ | `bridge.log`：`tools file loaded 11` / `registered 11 tools` |
| 4 | 前端面板 UI | ✅ | `static/css/canvas-agent.css` + `canvas-agent.js` |
| 5 | 对话流式打通 | ✅ | `.tmp/verify_proxy.py`：HTTP 200，SSE 正常；`.tmp/verify_pi.py` 出现 `tool_execution_start` |
| 6 | 工具真正执行（建/连/跑打通到画布） | ✅ | 真机 `00:27:42–00:27:46`：批准后 `canvas_create_node` 返回 `已新建一个「图片生成」节点，id 是 generate_5ymv2g1lhoni` |
| 7 | 审批 + 安全 + 多画布隔离 | ✅ | 真机 `09:57:40–09:57:58`：`canvas_run_node` 等待批准约 17.4 秒后返回 `运行结果：\n- 图片生成：已提交`；只读工具全程免审批 |
| 8 | 收尾（全量测试、文档、提交） | ✅ | 全量 `Ran 872 tests`：5 失败 + 1 错误，均为既有问题；旧版 JS 复跑结果相同（见第八节 P1） |

**已提交的 commit**（按序）：

```
db2b1ef  feat(canvas-agent): 画布助手后端骨架——会话、模型代理、工具清单
3cd0436  feat(canvas-agent): pi 子进程管理、工具桥、面板 UI 与画布动作桥
6d3be5d  fix(canvas-agent): 生成节点参数对齐 runSettings
aa141d6  fix(canvas-agent): 重启后补发会话令牌 + 斜杠技能菜单
7d26b23  fix(canvas-agent): 修选模型「会话不存在」
60e6aa0  fix(canvas-agent): 修通模型代理与工具注册，前端不再卡在发送中
f6c8168  fix(canvas-agent): 前端工具卡去重、流式收口与新建节点提示词落草稿
```

---

## 五、文件清单

### 新增

| 文件 | 作用 |
|---|---|
| `canvas_agent/__init__.py` | 包入口，暴露 `register_canvas_agent(app)` |
| `canvas_agent/routes.py`（约 790 行） | 会话/消息/工具审批/模型代理/pi 内部接口，全部路由 |
| `canvas_agent/pi_manager.py`（约 460 行） | pi 子进程生命周期：启动、JSONL 收发、事件队列、崩溃重启一次 |
| `canvas_agent/pi/canvas-bridge.mjs` | pi 唯一扩展：注册 provider + 11 个画布工具 + 审批轮询 |
| `canvas_agent/system_prompt.md` | 助手人设与红线（中文），每次启动作为 append-system-prompt |
| `static/js/canvas-agent.js`（约 830 行） | 前端面板逻辑（纯原生 JS，IIFE，不依赖框架） |
| `static/css/canvas-agent.css` | 面板样式（`ca-*` 前缀，不改原有 `rh-*`） |
| `tests/test_canvas_agent_core.py` | 会话/令牌/工具清单单测（12 条） |
| `tests/test_canvas_agent_tools.py` | 工具状态机/审批流转/路径守卫单测（12 条） |

### 修改

| 文件 | 改了什么 |
|---|---|
| `main.py` | ① 末尾注册路由 `from canvas_agent import register_canvas_agent`；② `AUTH_PUBLIC_PREFIXES` 加 `"/api/canvas-agent/pi/"`（pi 子进程没有浏览器 Cookie，改用一次性令牌） |
| `static/smart-canvas.html` | 把原来的空 `<aside id="rhAgentPanel">` 换成真实面板 DOM；引入新 css/js |
| `static/js/smart-canvas.js` | **仅在文件末尾追加** `window.CanvasAgentBridge`（11 个动作），未改动任何既有函数 |

---

## 六、关键设计细节

### 6.1 11 个画布工具

只读（不需要审批）：`canvas_get_state`、`canvas_get_selection`、`canvas_get_node`、`canvas_list_assets`、`canvas_focus_node`

写操作（需要审批）：`canvas_create_node`、`canvas_update_node`、`canvas_connect`、`canvas_disconnect`、`canvas_delete_node`、`canvas_run_node`

工具定义在 `canvas_agent/routes.py` 的 `CANVAS_TOOLS`，**前端动作名与之对应**在 `window.CanvasAgentBridge`（`smart-canvas.js` 末尾）。加新工具要同时改这两处 + `system_prompt.md`。

### 6.2 工具调用状态机（这是最容易改坏的地方）

```
pi 调用工具
  → POST /api/canvas-agent/pi/tool        建单，状态 pending_approval（写操作）或 pending_exec（只读）
  → pi 每 700ms GET /pi/tool/{id}         拿状态；最长等 120 秒
  → 前端每 500ms GET /session/{id}/pending
       · 看到 pending_approval → 面板上渲染「批准/拒绝」卡
       · 看到 pending_exec     → 立刻执行 bridge 动作
  → 前端 POST /pi/tool/{id}/result        回填 ok/text/error
  → pi 下一次轮询拿到 done，继续推理
```

状态取值：`pending_approval` → `pending_exec` → `done` / `rejected` / `timeout`。
超时 120 秒（`TOOL_WAIT_LIMIT`），记录 15 分钟后清理（`_TOOL_CALLS` TTL 900 秒）。

### 6.3 会话与令牌

- 存储：`data/canvas_agent/sessions.json`（`data/*` 已被 `.gitignore` 忽略）
- **明文令牌不落盘**：只存 `token_hash`（sha256），重启后为无 token 的会话补发新令牌
- 幂等：同 `canvas_id + user_id` 只有一个会话，重复进来复用
- 消息只保留最近 200 条

### 6.4 pi 子进程启动参数（少一个都会出问题）

```
node <npm 全局>/@earendil-works/pi-coding-agent/dist/bundle/cli.js
  --mode rpc
  --provider canvas-project --model canvas-agent
  --no-builtin-tools --no-context-files --no-mcp
  --thinking <low|off|...>
  --approve                              ← 必须，否则 pi 卡在「信任项目」交互
  --session-dir data/canvas_agent/pi-sessions/<sid>
  --append-system-prompt canvas_agent/system_prompt.md
  -e canvas_agent/pi/canvas-bridge.mjs
环境变量：
  PI_CODING_AGENT_DIR=data/canvas_agent/pi-home/<sid>   ← 必须，否则 EPERM 写不进 ~/.pi
  CANVAS_AGENT_BASE / CANVAS_AGENT_TOKEN / CANVAS_AGENT_SESSION
  CANVAS_AGENT_TOOLS_FILE（可选，工具清单 JSON，省一次 HTTP）
```

### 6.5 模型代理

`POST /api/canvas-agent/pi/llm/v1/chat/completions`
- 鉴权：`Authorization: Bearer <会话令牌>`
- 用 `main.resolve_chat_provider(provider, model, model, api_profile_id)` 取 base/headers/model
- **强制覆盖请求里的 `model` 字段**（防止 pi 传 `canvas-agent` 这个假名去上游）
- 流式透传，`httpx.AsyncClient(trust_env=False)` ← 见坑 3

---

## 七、接手必读：踩过的坑（每一条都花过时间）

1. **`--no-builtin-tools` 不是 `--no-tools`**。`--no-tools` 会把扩展注册的工具一起关掉，表现为模型完全不知道有工具。

2. **pi 启动会崩 `EPERM: mkdir ~\.pi\agent\sessions\...`**。不是权限问题，是它默认往用户目录写。解法：环境变量 `PI_CODING_AGENT_DIR` 指到项目内 + CLI 加 `--approve`，两个缺一不可。

3. **本机环境变量里有坏的代理地址，httpx 默认 `trust_env=True` 会去读，直接抛 `InvalidURL: Invalid port: ':1]'`**。这个异常**不是** `httpx.HTTPError`，普通 `except httpx.HTTPError` 抓不到，会穿出流式生成器 → pi 收到空流 → 表现为"模型不回话、一直转圈"。**所有 httpx 客户端都要 `trust_env=False`**，异常捕获用 `except Exception`。

4. **PowerShell 的 `-replace | Set-Content` 会把多行文件压成一行**。曾经这样毁过 `routes.py`。大批量替换改用 Python 脚本或 `edit` 工具；恢复文件用 `cmd /c "git show HEAD:path > path"`（PowerShell 的 `>` 会写成 UTF-16 带 null 字节）。

5. **验证脚本必须显式设 `CANVAS_AGENT_BASE`**。`pi_manager.backend_base_url()` 默认 `http://127.0.0.1:3000`，自检时若在 3199 起临时服务而没设这个变量，pi 会把请求发给 3000 上跑着旧代码的正式实例，你以为验了新代码，其实验的是旧的。

6. **FastAPI 新版 `include_router` 生成的是 `_IncludedRouter` 对象（`path=None`）**，用 `app.routes` 过滤看不到自己加的路由，不代表没注册。用 `TestClient` 实测状态码验证。

7. **项目自带的 Python 是嵌入式发行版**，`sys.path` 里没有当前目录。`python -c "import main"` 前必须 `sys.path.insert(0, r'C:\AI\Infinite-Canvas')`。

8. **PowerShell 会把 Python 写到 stderr 的内容当成报错**并让退出码变 1（假失败）。验证命令统一 `*> 临时文件` 再读文件。

9. **前端"一直转圈"有两个来源**：① 后端流是空的（见坑 3）；② 上一轮没收到结束信号，界面停在"正在回复"，此时再点发送发不出去。前端已加 90 秒自动放行，但根因是 ①。

10. **`caStop` 按钮初始必须带 `hidden`**，否则打开面板就看到"停止 + 发送"两个按钮并存。

11. **`get_api_provider` 现在强制要求配置组 id**，不传就 500「平台解析必须提供 API 配置组」。建会话时必须传 `api_profile_id`（本机唯一配置组 id = `legacy-shared`）。

---

## 八、验收与收尾（已执行）

### P0 · 真机验收（✅ 2026-12-08 通过）

复验时按这三步依次发消息：①「看看我现在画布上有什么」②「在空白处加一个文生图节点，提示词写赛博朋克城市」③「跑一下刚才那个节点」。

**实测结果（依据 `data/canvas_agent/debug.log` 原文核对）**

| 步骤 | 时间 | 工具 | 结果 |
|---|---|---|---|
| Step 1 只读分支 | 00:11:11–00:11:12 | `canvas_get_state` | 未弹审批，返回「画布上有 79 个节点、27 条连线」 |
| Step 2 写操作 + 审批 | 00:27:42–00:27:46 | `canvas_create_node` | 弹窗批准后返回「已新建一个「图片生成」节点，id 是 generate_5ymv2g1lhoni」 |
| Step 3 运行 + 审批 | 09:57:40–09:57:58 | `canvas_run_node` | 弹窗批准约 17.4 秒后返回「运行结果：- 图片生成：已提交」；09:57:59 `agent_end` / `agent_settled` 正常收口；2026-12-08 10:26 用户确认画布已成功出图 |

> 出图结果是画布侧异步任务，日志只记录到「已提交」；最终画面已由用户在画布确认出图成功，P0 三步至此完整闭环。

### P1 · 收尾（✅ 已完成）

- [x] 三步实际结果已用 debug.log 原文核对并记录在 P0 表，不再口头声称
- [x] 全量测试：实测 `Ran 872 tests`，`failures=5, errors=1`（`test_library_git_sync`、`test_mask_editor`、`test_matting_toolbar`、`test_remove_redraw`、`test_site_announcement`，外加 `test_performance_optimizations` 的 setUpClass 因缺 `static/js/asset-manager.js` 报错）。计划书原记录的「failures=6」与实测差 1 条：用 `git show HEAD:static/js/smart-canvas.js` 换回旧版 JS 复跑，结果同为 5+1，证明差异与本次改动无关；基线以实测 5+1 为准。
- [x] `CANVAS_AGENT_DEBUG`：进程 / 用户 / 系统环境变量均未设置；`data/canvas_agent/debug.log`、`bridge.log` 已删除（`sessions.json` 是运行时会话状态，保留）
- [x] git commit：代码修复一笔 `f6c8168`，本文件的收尾与归档为紧随其后的 docs 提交
- [x] 本文件状态行已改为 `已执行（存档）`

### P2 · 已知未做（不在本次范围，别自己加）

- 语音识别（用户明确说不做）
- 助手会话的历史列表/搜索（现在只有"每个画布一个会话"）
- 多用户同时操作同一个画布的助手并发（现在按 画布+用户 隔离）
- 助手回答里嵌图片预览

---

## 九、怎么跑起来 / 怎么验证

### 启动

用户自己双击 `run.bat`（**不要长期占用 3000 端口**，这是用户明确要求）。

调试模式：
```powershell
cd C:\AI\Infinite-Canvas
$env:CANVAS_AGENT_DEBUG = '1'
.\python\python.exe main.py
```
日志：`data/canvas_agent/debug.log`（事件+模型请求）、`data/canvas_agent/bridge.log`（pi 扩展侧）。

> 不要用 `Start-Process -RedirectStandardOutput`（会报 NO_PROXY 重复键），也不要用 pythonw 后台起（静默失败）。

### 单测

```powershell
cd C:\AI\Infinite-Canvas
.\python\python.exe -m unittest discover -s tests -p "test_canvas_agent*.py" -q   # 24 条
.\python\python.exe -m unittest discover -s tests -p "test_*.py" -q              # 全量，对比基线
```

### 语法检查

```powershell
node --check canvas_agent\pi\canvas-bridge.mjs
.\python\python.exe -m py_compile canvas_agent\routes.py canvas_agent\pi_manager.py
```

### 不登录也能验的链路自检

`C:\AI\Infinite-Canvas\.tmp\` 下有三个脚本（已被 gitignore，需要时重写即可）：

| 脚本 | 验什么 | 关键写法 |
|---|---|---|
| `verify_proxy.py` | 模型代理能流式返回 | 同进程 import main + `uvicorn.Server` 起 3199（`install_signal_handlers = lambda: None`），带 Bearer 令牌请求 |
| `verify_pi.py` | pi 能不能发起工具调用 | 必须同时设 `CANVAS_AGENT_BASE=http://127.0.0.1:3199`，否则验的是 3000 上的旧实例 |
| `probe_stream.py` | 上游模型本身是否正常 | `trust_env=False`，打印 content/reasoning/tool_calls/finish_reason/usage |

---

## 十、给接手者的话（重要）

1. **这个功能的难点不在代码量，在链路**。浏览器、Python、pi 子进程三者之间有四道关卡（登录态、令牌、审批、流式透传），任何一道断了症状都是"转圈不说话"。定位顺序：先看 `debug.log` 有没有 `llm-request` → 再看有没有 `llm-sse` → 再看 `bridge.log` 有没有 `registered 11 tools`。三份日志一对照，问题在哪一层立刻清楚。

2. **别改 `main.py` 里那行 `AUTH_PUBLIC_PREFIXES`**。它放行的只有 `/api/canvas-agent/pi/`，这个前缀下的接口全靠一次性令牌自证；删了会让 pi 一直 401。

3. **别动用户的未提交改动**。`data/asset_library.json`、`static/api-settings.html`、`static/canvas-list.html`、`static/comfyui-settings.html`、`static/index.html` 这几个文件用户手上有未提交的修改，改代码时只 `git add` 自己动过的文件。

4. **遵守 `AGENTS.md`**：改代码要跑测试、要 commit；`marker-only` 不等于 `approved`；报告里不许把"没跑过的验证"写成"已验证"。

5. **本文件状态行随进展更新**。做完 P0 验收改一次，收尾时改成 `已执行（存档）`，不要写完就放着不动。