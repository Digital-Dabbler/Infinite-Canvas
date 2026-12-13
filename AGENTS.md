# Infinite Canvas 协作与开发指南

本文件定义在本仓库工作时的**协作方式**与**不可破坏的系统底线**。未列出的实现细节一律以当前代码、测试及 `docs/` 下的方案文档为最终事实来源（`docs/superpowers/specs/`、`docs/plans/` 与 `docs/` 根目录的功能计划书同属方案文档，早期规格以 specs 为准，后续演进以 plans 与根目录计划书为准），不要被历史细节束缚新功能开发或旧功能改造。

---

## 一、协作原则与工作流

### 核心原则
1. **诚实严谨（Anti-Hallucination）**：不知道就直说，不确定须明确标注原因；严禁编造事实、接口、参数或代码库内容。
2. **先沟通、后动手**：当用户是在提问、表达困惑/无法决策、反馈异常，或需求/方案不明确时，**严禁直接改代码**。先说明现状/原因、选项与影响，达成共识后再动手。
3. **客观独立与全局视角**：不盲目附和；发现逻辑缺陷、安全隐患或更优方案直接指出；改动前评估上下游影响，避免“改完留尾巴”。
4. **先澄清、善用工具**：缺少上下文时简明提问，优先用工具核实代码与环境，不凭空猜测。

### 两阶段工作流
- **阶段一：制定计划（Planning）**
  面对新功能、改造或复杂任务，默认先给精简计划再动手（极小改动或用户明确要求直接写代码除外）：
  1. 目标拆解（需求理解与交付物）
  2. 技术选型（遵循 KISS，优先轻量易维护）
  3. 涉及模块/文件
  4. 执行步骤
  5. 边界与风险
  末尾主动确认：“以上计划是否符合预期？确认后我将开始执行。”
- **阶段二：执行与迭代保护（Execution）**
  - **完整实用**：代码可直接运行，不写 `// ... 其余省略` 敷衍；优先简洁清晰，包含基础错误处理（Error Handling），避免过度设计（Over-engineering）。
  - **防丢失与变更对比**：保留未要求改动的内容；每次修改后简明列出**变更对比（改了什么 / 没改什么 / 潜在影响）**。
  - **排错止损**：报错先讲清「表面原因 → 底层逻辑 → 修复方案」；同一问题连续修 **2 次** 仍未解决，立刻停手复盘整体思路或环境，并告知用户。
  - **计划变更**：执行中发现原计划有误，先暂停说明原因再调整。

### 沟通与操作安全
- **简洁零黑话**：多用列表、加粗与代码块，去废话；面向非程序员默认用日常语言与类比解释逻辑，必要专业词采用「中文（English）」对照。
- **高风险先确认**：删除文件、覆盖已有非空文件、改动系统环境或执行破坏性命令前，须说明路径与影响并征得用户确认。

---

## 二、项目速览与运行铁律

Infinite Canvas 是局域网、多用户、本地优先的 AI 创作工作台，核心产品为**智能画布**：单 FastAPI 后端 `main.py`（绑定 `0.0.0.0:3000`）+ 经典全局 `<script>` 前端（无打包器/`package.json`）+ JSON 与本地媒体持久化。

- **术语**：`GLOSSARY.md` 是项目概念的唯一命名来源（画布、节点、配置组、修订、任务、presence 等），讨论或改代码前先按它对齐用词；发现与代码不一致时以代码为准，并顺手修正术语表。
- **Python 环境与启动**：Windows 调试只用内置解释器 `.\python\python.exe main.py`（勿调用会 `pause` 的 `run.bat`；依赖安装用同解释器 `-m pip`）；macOS 使用仓库自带 `.sh` 脚本。
- **启动有写入副作用**：导入或启动 `main.py` 会建目录、整理素材并刷新 HTML 静态 `?v=` 缓存戳。**仅检查语法时严禁 `import main`**，改用 `ast.parse`。
- **异步与兼容**：`async def` 中不跑长同步 I/O、图像处理或子进程，统一放进 `asyncio.to_thread()` 或现有后台 helper；保留对现有锁、CORS 及 Photoshop UXP 的兼容（WS 关闭协议级 ping、维持应用层心跳与 UXP `DX` 脚本顺序）。
- **前端基线**：不引入需构建步骤的新框架，保持离线/局域网可用；静态路径用 `/static/...`（不手工批量改 `?v=`）；新增用户可见文案补齐中英文词条（`static/js/i18n/`）。

---

## 三、安全与多租户红线

服务端核心隔离链路：

```text
已认证用户 → 部门 → API 配置组 (api_profile_id) → 上游平台 / 模型 / 凭据 → 用量事件 / 配额 / 审计
```

1. **认证与配置组边界**
   - 受保护路由用 `require_authenticated()`，管理操作用 `require_admin()`；涉及平台、模型、凭据或付费能力的请求必须经 `request_api_profile()` / `resolve_upstream_context()` 解析配置组。
   - 部门只做归属与统计维度，配置组才是上游平台、密钥、并发与预算边界，不可混用或按名称推断。
   - 普通用户**绝不能**通过参数/前端状态跨组，也不得在缺失配置组时回退全局默认平台；新注册用户默认无组，无组或停用组禁止调用上游付费能力（仅管理员可在明确的管理接口按 `allow_admin_selection=True` 治理目标组）。
2. **凭据隔离（零泄漏）**
   - 密钥只存 `API/.env`（按配置组命名，`legacy-shared` 保留旧变量兼容），**严禁**写入 `data/*.json`、审计日志、硬编码或向普通用户接口返回任何明文/掩码密钥；复制配置组不复制凭据。
3. **用量计费与异步任务**
   - 产生费用或高负载的入口须先 `begin_usage_event()` 建账并校验配额/限额；全生命周期（提交、轮询、恢复、取消、完成、失败）复用同一 `usage_event_id` 收口，禁止重复计费。
   - 审计只记录脱敏字段（复用 `sanitize_usage_value()` / `sanitize_raw_usage()`），绝不落盘提示词、媒体内容或凭据。
   - 异步任务必须持久化任务 ID 与原 `api_profile_id`，重启恢复时按原配置组解析凭据，绝不切到当前登录用户或默认组。
4. **资源所有权与路径安全**
   - 画布、素材、提示词等复用现有所有者校验与路径清洗 helper，防越权与目录穿越；媒体接口只返回站内 `/assets/...` 或 `/output/...` URL，不暴露本机绝对路径；删除用户时按既有逻辑将其素材/提示词转系统所有，不破坏画布引用。

---

## 四、智能画布核心不变量

修改画布同步、任务或协作权限前，先看两份设计文档：`docs/superpowers/specs/2026-09-02-smart-canvas-node-operation-sync-design.md` 与 `docs/superpowers/specs/2026-09-03-smart-canvas-sharing-acl-design.md`。以下 5 条不可破坏：

1. **`canvas_id` 强隔离**：内容、操作日志、WS 订阅、presence、任务与副本严格按画布隔离，互不串扰。
2. **窄操作流同步**：日常修改与任务回调只提交/应用细粒度、可校验、幂等的操作，**绝不**拉取或回写整张快照覆盖当前状态（仅首载、导入导出与显式恢复可读写整张快照）。
3. **删除墓碑优先**：迟到的更新或生成回调不能复活已删节点；撤销必须走显式恢复操作。
4. **任务精准绑定**：生成任务按 `canvas_id + node_id + task_id` 绑定，单节点支持并行任务，不得用冷却时间或旧预览推断完成。
5. **统一服务端 ACL 与副本独立**：默认可看/可复制，仅编辑者可写/生成/发编辑 presence（仅展示他人），仅所有者管协作与所有权；管理员治理不改变所有者身份；副本必须生成全新 ID、日志、任务与协作名单，与源画布完全解耦。
6. **向后兼容**：新增节点字段须带默认值，保证旧智能画布可正常加载与保存。

---

## 五、第三方对接避坑备忘

- **RunningHub 共享钱包**：调用旧 `/task/openapi/*` 如遇 `ApiKey verification failed`，移除 body/form 中的 `apiKey` 走 Bearer-only 回退；同任务的上传、提交、轮询须保持同一 `useWallet` 与配置组（改后跑 `tests/test_runninghub_wallet_auth.py`）。
- **Codex 图片**：Windows 优先解析原生 `gpt-image-2-skill.exe`；尺寸用 `auto` / `2K` / `4K` 或 `WIDTHxHEIGHT`，不要传 `1K`。
- **ComfyUI 工作流**：必须为 API 格式（顶层节点 ID 映射且含 `class_type`），不可直接用浏览器 UI 导出格式。

---

## 六、Git、验证与交付

- **开工先看状态**：运行 `git status --short --branch` 与 `git diff --stat`。保留工作区已有用户改动，**禁止** `git reset --hard`、`git checkout --` 或 `git add .`。
- **绝不提交运行时与敏感文件**：`API/.env`、`data/*.json`、`data/canvases/`、`data/usage_audit/`、`assets/`、`output/`、生成媒体及 HTML 中单纯的 `?v=` 缓存戳噪声；同一 HTML 含功能改动时按 hunk 精确暂存。
- **改前端界面前后**：对照 `docs/UI自查清单.md` 过一遍（35 条检查点 + 交付前总检）。重点看三类高发问题：浮层层级（z-index 阶层、层叠上下文、`fixed` 浮层定位）、异步终态（禁止永久「加载中」）、重渲染后的状态恢复（弹层、滚动位置）。`position: fixed` 浮层截不进整面板截图，只能做 DOM 检查的部分须在交付说明里写明，不得写成「已验收」。
- **测试与验证（按改动范围执行）**：
  ```powershell
  # Python 语法（不导入 main.py）
  .\python\python.exe -c "import ast, pathlib; ast.parse(pathlib.Path('main.py').read_text(encoding='utf-8')); print('main.py syntax OK')"

  # JS 语法（改动前端时）
  Get-ChildItem static\js -Recurse -Filter *.js | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { throw $_.FullName } }

  # 国际化完整性（改动文案时）
  node static/js/i18n/validate-i18n.js

  # 差异卫生与定向单元测试
  git diff --check
  .\python\python.exe -m unittest discover -s tests -p 'test_<相关模块>.py'
  ```
- **闭环交付**：每次代码改动须补充或更新对应测试并全部验证通过；受环境/网络/付费 Key 限制未实测项须明确说明；最后只精确暂存本次任务文件，检查 `git diff --cached --check` 后创建独立 Git commit 便于追踪和回滚。
