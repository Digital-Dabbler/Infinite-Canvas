# 第四阶段第二轮 P4-04 阻塞报告｜提交安全复测与最小修复范围

> **后续状态（2026-12-20）**：用户已明确批准“仅改前端提交/确认、文案与测试，复测后继续 P4-05～06，到 P4-B 停止”。本报告保留为修复前证据；修复、复测与最终状态见 [第二轮结果报告](round2-results.md)。

**日期**：2026-12-20 · **起始 HEAD**：`25380d7`（第二轮未改生产代码）
**结论**：**P4-04 不通过，停在 P4-04。** 未开始 P4-05 隔离提交接线、P4-06 结果复核，也未到 P4-B。按 [P4 计划 §6.2、§8](plan.md#L146-L160) 与 [执行清单](todo.md)，下列共享提交风险需另批最小修复并复测后才能继续。

本轮全程离线：不启动服务、不登录、不读真实画布/密钥、不上传、不生成、不产生费用。使用生产 `submitPsdDecompose/saveCanvas/psdCanCommitCanvasTask/startPsdTaskPoll/psdSourceInfo` 与内存替身；探针、日志均为工作区 `rh-output/` 下的运行时证据，未混入提交。

## 1. 已通过的风险检查

| 编号 | 已验证子项 | 结果 |
|---|---|---|
| Q18（I 子项） | 生产 `psdSourceInfo`：当前选第 2 张、裁切 `crop.result.url`、已有 PSD 自身 `source`、空 PSD 上游连接，均解析到预览同一 URL；选择第一张回第一张；`source_url` 不新增框/截图参数 | 通过；完整预览到提交的 I/V 联调留待 P4-05 |
| Q19 | 普通图片一次点击：1 次撤销、仅建 1 个结果节点、1 条入边、保存确认后 1 次 POST/1 次轮询；空闲空 PSD 复用自身且不新建/不连线；保存挂起时再次调用提交不会新建第二个节点、撤销或 POST | 通过（本轮 I 替身；真实浏览器留待后续入口验收） |
| Q20 | 保存内部抛错、缺操作基线、确认基线中目标被删：不发出生成 POST、不轮询、不复活；保存失败仍记录 800ms 重试计时器，但没有自动生成 | 通过 |
| Q21（部分） | 保存中删除来源或改变来源 URL：不发 POST、不轮询，原画布目标清理；保存中切画布：不发 POST、不轮询，画布 B 节点/连线未被修改 | 通过上述子项；撤权、旧画布残留与迟到响应见阻塞 |
| Q22（部分） | HTTP 409 拒绝清理临时节点、保留旧 pending；`canvas_bound:false` 保留新任务为 `bindFailed`、不轮询；轮询失败只移除本任务，仍有并行任务时不标记整节点失败；后端 25 项绑定/异常/收口测试通过 | 通过上述子项；无 ID、超时/未知受理见阻塞 |
| Q23（部分） | 成功后旧 pending 与新任务按 ID 合并保留；轮询失败不误删其他 pending；节点已删除时不写回 | 通过上述子项；失败分支并行任务见阻塞 |

补充：`python -m unittest discover -s tests -p 'test_canvas_psd_task.py'` 25/25；既有 `test_psd_create_panel.js` 23 项与 `test_psd_regions.js` 15 项未受本轮影响。

## 2. 阻塞项（Q21/Q22/Q23 不通过）

以下均为**生产函数 + 全内存替身**的调用顺序/状态观察；不是对真实用户画布或上游扣费的复现。日志见 `rh-output/p4-round2-probe.log`，来源/轮询探针见 `rh-output/p4-round2-aux.js`。

### B1｜保存期间撤回编辑权，仍发送生成 POST

- 场景：`canvasSharing.role='editor'` 开始提交；保存悬起期间变为 `viewer`，随后释放保存成功；模拟任务响应正常。
- 实际：仍调用 `POST /api/canvas-psd-tasks` 一次，并收到任务后调用轮询、写入 `serverManaged:true`。
- 原因：`submitPsdDecompose` 把**保存前捕获的 `submissionRole`** 传给 `psdCanCommitCanvasTask`（约 J 15046–15103），没有在保存后重新读取当前 `canvasSharing.role`。真实后端 ACL 应拒绝越权请求，但客户端仍发出了无效请求；与计划 Q21“保存中撤权阻断无效请求”不符。
- 注意：若撤权发生在请求已发出之后，客户端无法撤回在途请求，应由服务端权限拒绝；本项仅指**发 POST 前已变 viewer**。

### B2｜未知受理被当作明确失败，删除占位并丢失追踪

已验证三种分支：

1. **网络错误/超时拒绝**：`fetch` 发出一次后抛 `TypeError('network timeout')`；无 `task_id`，catch 删除新建的 PSD 占位及连线、清空 pending。实际请求可能已到服务端建账并绑定到该节点，随后被客户端删掉，可能留下无法回写或无法追踪的付费任务。
2. **HTTP 200，`{ok:true, canvas_bound:true}` 但没有 `task_id`**：与明确失败走同一路径，占位和连线被清除；复用在已有空 PSD 时只保留旧 pending，不记录本次未知尝试。
3. **响应含 `task_id` 但 `ok:false`**：代码先要求 `task.ok` 才记录 ID，仍按无 ID 删除占位，没有保留可核对的任务 ID。

另外静态核对：`submitPsdDecompose` 的生成 `fetch` **没有 AbortController/客户端超时**；若连接一直悬起，提交停在 await，节点保持 `running:true`，没有“受理状态待确认”终态。此为代码事实，未伪装成真实网络耗时复现。

与计划 §6.2.3 的差异：网络超时、丢响应或缺 ID 不是明确拒绝；不得自动清节点/加单，应保留可追踪状态。当前仅 `canvas_bound:false` 且已有 ID 的分支保留了节点。

### B3｜失败分支覆盖或删除并行 pendingTasks

- 在保存悬起时向本次创建的节点加入另一并行任务 `concurrent`，随后网络超时：catch 执行 `delete live.pendingTasks` 并删除节点；并行任务随之丢失。
- 在保存悬起时给复用的空 PSD 增加并行任务，随后超时：catch 用 `originalPendingTasks` 快照整表覆盖，`concurrent` 丢失，只剩 `old`。
- 无论保存失败还是网络超时，catch 均可能整表恢复/删除 `pendingTasks`，而不是仅处理本次任务。复现见 Q23“concurrent task on reused node then timeout”及“concurrent task during save then save failure”。

### B4｜切画布与迟到响应的上下文隔离不完整（次要但需并入修复）

- 保存期间 A→B：未发 POST/轮询，B 的节点、连线内容未改；但成功保存已把旧的空 PSD 占位与连线写入 A，catch 在切换后的全局上下文里又调用 `scheduleSave()`，使当前 B `canvasDirty=true`、编辑修订递增。没有观察到 B 节点/连线损坏，旧 A 的占位残留尚未回收。
- 生成请求发出后、响应前切到 B：响应释放后仍对旧节点/当前全局执行 `scheduleSave()`，B 再次变脏并递增修订，且以旧节点 ID 启动 `startPsdTaskPoll`；当前 B 的节点/连线未被改动。成功轮询只 `render()`，失败轮询在当前 B 找不到旧节点而返回；风险主要是误标当前画布需保存和跨上下文调度，不能宣称“迟到响应完全隔离”。

## 3. 建议的最小修复范围（尚未修改）

仅修改前端提交局部与必要文案/测试，**不改后端路由、保存协议、任务恢复系统、ACL、价格、用量账本**：

1. **在发送前复核当前身份**：`psdCanCommitCanvasTask` 同时接收保存前角色与当前 `canvasSharing.role`，要求两者均为 `editor/owner`，并与后台 ACL 拒绝保持双保险；不把客户端角色检查当服务端权限替代。
2. **区分“未发请求/明确拒绝”与“发出后结果不明”**：
   - 保存/确认失败或未发 POST：回滚本次新建占位与入边。
   - 服务端明确 4xx 拒绝且未返回任务 ID：可按现有逻辑回滚本次占位。
   - 已 POST 但网络错误、无 ID、响应解析失败、5xx 或含 ID 但状态自相矛盾：保留占位（包括其连接），置为可读的“提交状态待确认”，不显示成功、不写成功轮询、不自动重发；若响应已给 `task_id`，按该 ID 保留 `bindFailed/待核对`，不删。
   - 需要服务端支持“按客户端请求号查找无 ID 任务”属于另批接口改动，本轮不提出、不假称可自动核对。
3. **局部更新并行任务**：失败清理只撤销本次请求拥有的临时项；禁止用 `originalPendingTasks` 整表覆盖或 `delete pendingTasks`。若节点上仍有本次以外的 pending，不删除节点；撤销记录仍只加一次。
4. **固定捕获上下文**：保存、提交和响应各阶段都核对捕获的 `canvasId/canvas/sourceId/sourceUrl`；若用户已切换画布/换源，只结束或标记捕获上下文内的旧占位，**不再调用当前画布的 `scheduleSave/render` 或按旧 ID 启动当前轮询**。旧 A 已保存占位的清理由获批准后确定的最小策略处理；不引入整图回写或跨画布操作。
5. 增加 `tests/test_psd_round2_submit.js`（或等价独立测试）固化本轮场景：正常图片/空 PSD 复用、双击挂起、保存失败/缺基线/目标删、撤权、换源、切画布、显式 HTTP 拒绝、网络超时、缺 ID、含 ID 但 `ok:false`、绑定失败、轮询失败、并行 pending。复测后再进入 P4-05。

**若仅需先恢复安全、不进入 P4-05**：可只批准上述最小修复并停在 P4-04 复测；若计划一次继续第二轮，请明确“同意最小修复范围，复测后继续 P4-05～06，到 P4-B 停止”。两项边界不同，本报告不替用户授权。

## 4. 证据与未测边界

- 探针脚本（临时运行，不改业务）：`rh-output/p4-round2-probe.js`、`rh-output/p4-round2-aux.js`；输出：`rh-output/p4-round2-probe.log`。
- 本轮无生产代码提交、无测试基线放宽、无上传/生成、无 RunningHub 调用、无费用；未读取真实画布或凭据。
- P4-05 隔离模拟提交、P4-06 单框结果位置复核、Q24–Q25/Q29/Q30 全部尚未开始；R 类真实质量仍未测。
- 本轮未重复 E/F，也未创建任何浏览器调试入口。P4-A 生产 `region` 入口保持 `PSD_REGION_PROTOTYPE_ENABLED=false`。
