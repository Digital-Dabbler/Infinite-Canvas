# P5 F1 隔离观察结果｜W09 本地模拟通过

**日期**：2026-12-21 · **隔离夹具提交**：`de891ed` · **任务副本集成提交**：`9af4931` · **起始提交**：`6bda618`
**状态**：用户明确选择“批准 F1 隔离观察，到 W09 停止”；已交付隔离观察夹具、实际 PSD 任务函数的临时副本验证与 W09 模拟测试，**停在 W09**。F2 未批准、未运行；未上传、未调用 RunningHub、未产生费用。

**范围边界**：只在测试隔离范围新增代码，不修改 `main.py`、生产前端、任务队列、账务、价格、权限或 PSD 写出器。夹具使用生产纯函数 `psd_layers.build_layer_body` 作为“关闭基线”构造器，并使用 `psd_layers.parse_layer_decomposition_results` 验证普通解析行为；没有启动服务、读取真实画布/凭据或访问外部主机。另在一个不含 `API/.env`、用户数据或真实配置的临时复制目录中，导入未改动的 `main.py` 副本并以运行时替身驱动实际 `run_canvas_psd_task`。**这些都只是测试，不是生产接入口；F2 真实调用仍未批准。**

## 1. 交付物

| 文件 | 作用 |
|---|---|
| [tests/p5/f1_observation_isolated.py](../../tests/p5/f1_observation_isolated.py) | 仅测试隔离使用的 `F1Observer` 与 `ObservationRefused`；默认关闭基线之上只在指定任务复制并切换 `textRecognition:"true"`，一次性内存观察，不保存原响应 |
| [tests/test_psd_f1_isolated.py](../../tests/test_psd_f1_isolated.py) | 9 项 W09 模拟测试；全部使用合成请求/回包和假上传、假提交、假等待函数 |
| [tests/p5/f1_task_copy_probe.py](../../tests/p5/f1_task_copy_probe.py) + [tests/test_psd_f1_task_copy.py](../../tests/test_psd_f1_task_copy.py) | 4 项实际任务函数副本测试：每次在临时目录复制未改动的主服务源码并导入；以假上传、假提交、假等待、假落盘/终态回调驱动实际 `run_canvas_psd_task`，仅在该子进程运行时挂接 F1 观察 |

`F1Observer` 行为：

- 由 `approved_task_id` 限定唯一目标；目标不一致或空标识直接拒绝。
- `build_body` 先调用注入的基线构造器，要求结果 `textRecognition=="false"`；普通任务返回原关闭基线，不占用观察次数；只有获批目标第一次调用得到仅开关改为 `"true"` 的副本。
- 目标重复构造请求在发送前抛 `duplicate_request`；不会构造第二份实验请求。
- `observe_success` 必须在已认领请求、未停用、未观察过之后调用；使用现有离线白名单摘要器，只返回结构计数，不返回原正文、URL、未知键名或任务标识。
- `observe_error` 只返回异常类型和固定 `<redacted>`，不返回消息；成功或错误观察任一次发生后，不允许再观察。
- `deactivate()` 永久关闭且幂等；关闭后普通基线仍为 `false`，目标观察被拒绝。快照只含状态布尔。

## 2. W09 逐项证据

| 要求 | 模拟结果 |
|---|---|
| 默认路径关闭 | `psd_layers.build_layer_body(...)` 的 `textRecognition` 为 `"false"`；普通任务经过隔离观察器仍返回同一关闭请求，`request_claimed=False` |
| 只在指定任务开启 | 同一模拟输入、`prompt/resolution/max_images` 完全相同；仅目标任务的副本 `textRecognition="true"`；除该字段外所有键值相同 |
| 只允许单次 | 假传输列表只收到 1 个请求；目标第二次构造立即抛 `duplicate_request`，不会出现第二个传输调用；重复观察抛 `already_observed` |
| 未批准任务无法观察 | 目标未认领前观察抛 `request_not_claimed`；普通任务观察/报错抛 `task_not_approved`；错误目标构造直接 `target_mismatch` |
| 不带 URL 的文字也能在解析前观察 | 合成回包包含带 URL 文字、无 URL 数字 `16,347,963`、仅描述项：观察摘要显示非空文字 2、无 URL 文字 1、图文共存 1、仅描述 1；随后普通解析只得到 1 个有 URL 的图片层且无 `text` 字段，原始回包未被修改 |
| 成功/错误均脱敏 | 合成回包内敏感标记未出现在摘要 JSON；异常消息含 `Bearer <marker> https://...` 时观察结果只留 `RuntimeError` 与 `<redacted>`；基线构造器抛含标记异常时只得到固定 `base_builder_failed`，不携带标记 |
| 可停用 | 目标尚未认领即停用：构造目标请求返回关闭基线 `"false"`，观察抛 `observer_disabled`；目标已认领后停用：观察同样拒绝；重复停用幂等 |
| 零外联（模拟流程） | 测试中把 socket 替换为抛 `NETWORK_GUARD` 的守卫，先反向触发确认拦截，再在该守卫下执行假上传→请求构造→假提交→假等待→观察→普通解析→结果计数，流程通过且没有网络调用 |
| 与生产隔离 | 扫描夹具源文件不含 socket/requests/httpx/urllib/aiohttp/main/生产解析/写出器导入；扫描 `main.py`、`psd_layers.py`、`psd_writer.py`、生产前端文件均不含 `F1Observer` 或夹具模块名 |

**关键说明**：普通解析确实会跳过无 URL 的文字项（见 P5-A 静态核对及本测试验证）；因此若未来批准 F2，观察点必须在普通解析之前，且不能把原始回包写入正常日志、异常或前端响应。

## 3. 实际任务函数的临时副本验证

任务副本测试不会在当前仓库导入 `main.py`，而是在系统临时目录创建 `p5-f1-copy-*`：

- 只复制 `main.py`、`psd_layers.py`、`psd_writer.py`、`runninghub_cost_book.py`、`runninghub_pricing.py`、`canvas_agent/` 及本阶段的离线观察模块；不复制 `API/.env`、`data/`、`assets/`、前端或真实媒体。
- 子进程使用独立最小环境、临时 `HOME/TEMP`，复制脚本若不在临时副本内则拒绝运行；`main_module_isolated=True`。导入主服务产生的目录只在临时目录内，测试结束自动清理。
- 未改 `main.py` 或任何生产源码；只在临时子进程运行时用假函数替换上传、提交、等待、落盘、终态回调和配置组查询，替换 `httpx.AsyncClient`，并将 `socket.create_connection` 设为抛 `NETWORK_GUARD`。实际副本中的 `run_canvas_psd_task` 顺序仍为构建请求→提交→等待→解析前观察→普通解析→落盘→终态回调。
- 异常场景中，假等待抛出的含合成凭据/地址的异常先交给 `observe_error`，边界只向任务函数放行固定 `upstream_failed`；任务失败状态与终态回调都只出现该固定原因，不出现标记。

| 任务场景 | 实测 |
|---|---|
| 获批目标任务 | 假传输只提交 1 次，`textRecognition="true"`，其余字段与生产纯构造基线相同；解析前摘要看到 1 条无 URL 文字；仅保存 1 个有 URL 的图片层；终态 `succeeded`、层数 1；输出不含原正文/敏感标记；无真实网络调用 |
| 普通任务 | 提交 1 次且 `textRecognition="false"`；没有观察摘要；未认领目标开关；层数 1；无真实网络调用 |
| 停用后目标任务 | 提交 1 次且 `textRecognition="false"`；无观察摘要；`enabled=False`、`request_claimed=False` |
| 目标任务等待异常 | 提交 1 次且开关为 `"true"`；`observe_error` 只留 `RuntimeError`/`<redacted>`，观察进入终态；任务最终 `failed`，`failed_error` 与 `finalized_error` 均为固定 `upstream_failed`；无图片层落盘；输出无标记；无真实网络调用 |

这证明 **F1 观察门控与解析前/错误路径在临时副本的实际 PSD 任务函数中可运行**；但未验证真实 HTTPS/上传、轮询超时与恢复、用量事件/实扣、真实画布 ACL、数据库/协作回写和真实上游返回。副本测试使用 `event=None`，不能替代 F2 的真实调用或账务验收。

## 4. 验证记录

| 命令 | 结果 |
|---|---|
| `.\python\python.exe -B -m unittest discover -s tests -p 'test_psd_f1_isolated.py'` | **9/9 通过**；首次导入属 TDD 红色失败（模块尚未创建），实现后通过 |
| `.\python\python.exe -B -m unittest discover -s tests -p 'test_psd_f1_task_copy.py'` | **4/4 通过**；实际任务函数临时副本，首次因探针不存在失败，实现后通过 |
| `.\python\python.exe -B -m unittest discover -s tests -p 'test_psd_f1_*.py'` | **13/13 通过**（隔离夹具 9＋任务副本 4） |
| `.\python\python.exe -B -m unittest discover -s tests -p 'test_psd_*.py'` | **65/65 通过**（P5-A 52＋F1 13） |
| `node --test tests/test_psd_regions.js tests/test_psd_create_panel.js tests/test_psd_round2_submit.js` | **62/62 通过** |
| `node static/js/i18n/validate-i18n.js` | **1720 keys** 通过 |
| 夹具/测试/`main.py` AST 与 `git diff --cached --check` | 通过 |

本轮没有运行真实服务、浏览器提交、上传、生成或 Photoshop；当前仓库未导入或调用 `main.py`，只在临时复制目录导入未改动副本并以假网络运行任务函数。

## 5. 未完成与下一步（停 W09）

- **F2 未批准**：没有真实外发、没有 RunningHub 调用、没有实扣、没有临时真实响应；不能把本地合成回包当作识别证据。
- **生产任务链未改，真实调用未验证**：本轮通过临时副本中的运行时挂接驱动实际任务函数；没有在生产任务执行器中加入开关/观察钩子，也没有真实网络、上传、轮询、用量事件、ACL 或回写。若进入 F2，需另获批准并重做真实外发的受限验证，禁止直接使用当前夹具对真实服务调用。
- **真实字段未知**：结构摘要只使用测试键作白名单，真实返回的文字字段、单位、样式、无图条目仍需 F2 或合规脱敏样本核实。
- **W10 及 P5-B/C/D 未开始**：真实同模型样本、可复制文字、框内定位、可编辑 PSD 与原效果恢复仍全部未验证。
- 文档提交为随后独立 docs 提交；回退：撤销 `9af4931` 移除任务副本测试，撤销 `de891ed` 移除隔离夹具和测试，均不影响生产或已有 P4/P5-A 工具。
