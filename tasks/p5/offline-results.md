# 第五阶段第一轮离线结果｜文字判定准备与证据缺口（P5-A）

**日期**：2026-12-21 · **工具与测试提交**：`c572dde` · **起始提交**：`52859de`
**状态**：已按 [第五阶段计划](plan.md) 完成第一轮 **P5-00～P5-02**，停在 **P5-A**。用户指令“开始执行第五阶段计划”本轮按第一轮离线准备执行；未进入 F1/F2、P5-B、P5-C 或 P5-D。

> **后续状态（2026-12-21）**：用户随后单独批准 F1 隔离观察；隔离夹具与 W09 模拟结果见 [F1 隔离结果](f1-isolation-results.md)。本报告保留 P5-A 时点记录（当时 F1/W09 未开始），F2 与后续轮次仍未批准。

**边界**：没有修改生产代码、i18n、后端、任务/账本/价格/权限/PSD 写出器；没有登录真实账号、读取真实画布或密钥、安装依赖、启动服务或执行 Photoshop。F 组没有新增真实调用，上传 0、生成 0、费用 $0、无未结算占用。

## 1. P5-00 基线与真实样本核对

- 起始 `HEAD=52859de`，分支 `fix/canvas-node-field-deletion-sync`；原有 `static/api-settings.html`、`static/smart-canvas.html` 工作区缓存戳差异和未跟踪的 `.workbuddy/`、`rh-output/` 保留不动。
- [P3 结果 §9](../p3/results.md#L124-L131) 明确 F 组未执行；本次会话也没有用户提供的、经授权且可核实同模型/识别开启的终态样本。未扫描个人目录或真实画布采样；不把即梦 PSD、截图、旧 A–D 或 P5 计划中的合成预期当成真实样本。
- 历史官方详情记录（[P4 计划 §1](../p4/plan.md#L31)）显示 2026-12-20 核对过 `textRecognition` 字段；本轮不改参数、不跑 F，故没有重新调用官方详情页，也没有预测实时字段或价格。F2 前必须重新核对。

以下为当前提交通道静态核对（行号基线 `10f48ff`，本轮未改这些文件）：

| 代码 | 观察到的现状 | 留给后续的约束 |
|---|---|---|
| [psd_layers.py:42–69](../../psd_layers.py#L42-L69) | 请求体写死 `"textRecognition": "false"`，没有识别开关入参 | 不能靠前端请求响应判断真实文字字段；不能用修改提示词冒充启用识别 |
| [main.py:19605–19645](../../main.py#L19605-L19645)、[23874–23936](../../main.py#L23874-L23936) | 轮询返回原始成功结果后进入图层解析；任务保存文字字段前没有专门的脱敏观察器 | 正式接识别前需 F1 验证指定隔离任务的观察点与日志卫生 |
| [psd_layers.py:197–201](../../psd_layers.py#L197-L201)、[176–253](../../psd_layers.py#L176-L253) | 没有 URL 的条目被跳过；解析结果只保留层字段，不保留独立文字字段 | 未来不能把无图正文悄悄丢弃或伪装成图片；需另审纯文字返回形态 |
| [main.py:5262–5325](../../main.py#L5262-L5325)、[psd_layers.py:256–283](../../psd_layers.py#L256-L283) | `node.psd` 随新建媒体输出；规范化会重排图层并稳定 ID | 无图文字须有独立数据结构与权限/持久化设计，不能塞进图层数组当图片 |
| [psd_writer.py:138–176](../../psd_writer.py#L138-L176)、[96–136](../../psd_writer.py#L96-L136)、[tests/test_psd_writer.py:174–184](../../tests/test_psd_writer.py#L174-L184) | `luni` 只是层名；当前写像素通道；合并函数忽略 `visible`；现有隐藏标志测试与 2019 Adobe 规范中记录存在核查必要 | P5-C 必须核对规范、标志位、默认合成与显隐互斥，不能凭当前写出器或旧测试直接承诺 Photoshop 可编辑与原效果恢复 |
| [smart-canvas.js:534–589](../../static/js/smart-canvas.js#L534-L589)、[14836](../../static/js/smart-canvas.js#L14836)、[15207](../../static/js/smart-canvas.js#L15207) | 已有纯文本复制助手，但局域网 HTTP 可能无法用安全上下文剪贴板；来源在开放与提交前后可能变化 | 后续复制版须测失败回退与同源；不改变 P4 已开放的单框入口 |

## 2. P5-01 独立文字判定工具

新增 [psd_text_probe_offline.py](../../tools/psd_text_probe_offline.py) 与 [test_psd_text_probe.py](../../tests/test_psd_text_probe.py)，不调用旧的 `score_layers`，不导入生产路由或网络库。工具中的 `observations`/`payload` 是**离线合成夹具格式**，不宣称是真实上游响应结构。

### 2.1 正文判分（W03）

| 合成观测 | 分类/结果 | 判定含义 |
|---|---|---|
| `JACKPOT` | `exact`，`exact_match=True`，`distractor_present=False` | 精确正文命中 |
| `"  JACKPOT\n"` | `surrounding_whitespace`，`trim_only_match=True`，精确为假 | 仅首尾空白差异，不记为精确通过 |
| `jackpot` | `case_mismatch` | 大小写差异，不改写为命中 |
| `JACK POT`、`JACKPOT!`、`JACKPOTS`、额外行 | 不精确、不首尾空白命中 | 不擅自去内部空白/标点或截取 |
| `16,347,963` | `distractor`，干扰项存在，不含目标 | 上方数字不被当成标题 |
| `JACKPOT 16,347,963` | `mixed_text`，`both_present=True` | 同时保留“含正确内容”和“排除干扰失败”两个事实 |
| `["JACKPOT","16,347,963"]` | `verdict=exact_with_distractor`，目标定位不通过 | 两个返回项都存在时不能宣称干净命中 |

工具不把原串作为分类结果输出；判分只是文本规则，不是识别准确率统计。

### 2.2 位置换算与反例（W04–W05）

固定合成算例：输出 `800×500`，原图 `1600×1000`（横纵各 ×2）：

| 项目 | 输出文字框 | 换算回原图 | 结果 |
|---|---|---|---|
| F 目标 T5 | `[300, 55, 500, 95]` | `[600, 110, 1000, 190]` | 精确映射，中心 `(800, 150)` 在 T5 内 |
| 上方干扰 X3 | `[300, 15, 500, 45]` | `[600, 30, 1000, 90]` | 精确映射，中心 `(800, 60)` 在 X3 内 |
| T5 原图框再传一次 | 原图尺寸当输出尺寸 | `[600, 110, 1000, 190]` 不再乘倍率 | 不二次放大 |

工具约定：只有显式 `space="output_pixels"` 才按“输出画布像素→原图”换算。`space` 缺失/`unknown` 返回 `space_unknown`；`object_local` 等未证实空间返回 `unsupported_space`；`kind="element"` 的大元素框返回 `element_box_only`；缺 `box`、零面积、非有限数（此条由底层校验覆盖）不当成有效文字框。测试还验证：

- 正文精确但框落在 X3/框外：不通过；
- 正文错误但框在 T5：不通过（大小写/空白差异的定位会显示 `inside_target`，但 `targeted_extraction_pass=False`）；
- 框与 T5、X3 都有正面积重叠：`cross_zone`，不通过；
- 两条重复标题候选：`multiple_candidates`，不通过；
- 唯一精确标题框中心在 T5 且无干扰项、与 X3 无正面积：才返回 `targeted_extraction_pass=True`。

以上只是合成规则，不证明真实上游文字框存在、单位正确或模型能定位。

### 2.3 结构观察（W06）

工具支持顶层 `results`、嵌套 `data.results`/`result.layers`、顶层列表 `$` 等合成形态，输出只含白名单容器路径和计数。区分：

| 合成输入 | `container_state` | 意义 |
|---|---|---|
| `{}` / 无可识别容器 | `not_seen` | 没看到可观察的返回容器，不等于没有文字 |
| `{"results": []}` | `empty` | 看到容器但其列表为空 |
| `{"results":[{"description":"..."}]}` | `seen_no_text_field` | 有结果项但没有识别到的文字字段，可能只有描述 |
| `{"results":[{"text":"   "}]}` | `seen_text_empty` | 有文字字段但空白 |
| `{"results":[{"text":{"..."}}]}` | `seen_text_nonstring` | 字段存在但类型未知，不能当空正文或擅自转字符串 |
| 带非空字符串的条目 | `seen_text_present` | 记录条目数、含非空文字、无 URL 文字、文字与 URL 共存、仅描述计数 |

观测不假设真实字段一定叫 `text`；CLI 默认键只是合成夹具参数，实际 F 观察前按真实契约另行确认。

## 3. P5-02 脱敏与断网保护

### 3.1 W07 脱敏

合成标记 `SYNTHETIC_MARKER_9f3c` 同时放入：

- 文字值、URL 路径、未知动态键名（`<marker>_KEY`）、描述与字体值；
- 异常消息 `Bearer <marker> https://example.invalid/?token=<marker>`；
- CLI `structure` 的输入、JSON 报告、标准输出与标准错误；
- CLI `evaluate` 的观测备注（不应回转输出）。

实际结果：摘要/判分 JSON、`--output` 文件、stdout/stderr 均不含标记、URL 或原始动态键；`other_fields_ignored` 仅增加计数。错误输出只有 `{"error_type":"ValueError","message":"<redacted>"}`，不回显异常文字或地址。工具只输出白名单路径/计数/判定枚举，不回显原文、层名、URL 值或未知键名。

### 3.2 W08 零网络与文件范围

- 测试先把 `socket.socket` 替换为会抛 `NETWORK_GUARD` 的守卫，主动尝试创建 socket 验证拦截确实触发；随后运行判分与结构函数仍通过，证明工具无需 socket。
- CLI 测试只读取临时夹具、只写入指定的临时输出；没有读取画布记录、生产配置、素材目录或 `.env`。
- 源文件检查确认不导入 `requests`、`httpx`、`socket`、`urllib.request` 或生产服务模块；未访问任何外部主机、上传、提交任务或启动真实生成。
- 这是离线工具与测试替身证据，不是浏览器/真实控制台隔离验收；F1 仍需在隔离测试副本单独做端到端断网检查。

## 4. 验证记录

| 命令 | 结果 |
|---|---|
| `.\python\python.exe -B -m unittest discover -s tests -p 'test_psd_text_probe.py'` | **17/17 通过** |
| `.\python\python.exe -B -m unittest discover -s tests -p 'test_psd_*.py'` | **52/52**（旧 35＋新 17） |
| `node --test tests/test_psd_regions.js tests/test_psd_create_panel.js tests/test_psd_round2_submit.js` | **62/62** 既有回归通过 |
| `node static/js/i18n/validate-i18n.js` | **1720 keys** 通过 |
| `ast.parse` 工具、测试与 `main.py` 语法 | 通过（未导入/启动主服务） |
| `git diff --cached --check` | 通过 |

本轮没有运行真实服务、浏览器提交或 Photoshop；没有新增生产文件或修改已有生产功能、价格、审批或计费逻辑。没有运行 `test_canvas_psd_task.py`（会导入主服务且有目录副作用，本卡未要求）。

## 5. W 验收状态与能力结论

| 编号 | 状态 | 证据 |
|---|---|---|
| W01 | 通过 | D：基线、暂存范围、前两文件差异与授权边界核对 |
| W02 | 通过 | D/静态：历史官方记录、请求固定 false、无图跳过、写出器像素/显隐/合并风险定位 |
| W03 | 通过 | U：精确、首尾空白、大小写、标点/内部空白、干扰项、混合与并存计数 |
| W04 | 通过 | U：800×500→1600×1000 的 T5/X3 固定算例、防二次缩放 |
| W05 | 通过 | U：字对位错、位对字错、跨区、缺单位、仅元素框、缺框、多候选均不通过 |
| W06 | 通过 | U：顶层/嵌套/根列表、无图正文、图文混合、仅描述、空字段与未观察区分 |
| W07 | 通过 | U＋CLI：值/键/URL/异常/输出文件脱敏 |
| W08 | 通过 | U：socket 守卫反向验证、零外联、仅临时夹具读写 |
| W09–W30 | 未测 | F1/F2、复制版、原生 PSD、Photoshop 与发布均未开始/未授权 |

| 能力问题 | 当前结论 |
|---|---|
| 能否从真实上游返回文字并可复制？ | **未验证**：没有同模型识别开启样本；现有生产路径固定关闭，解析器会跳过无图文字 |
| 能否按框精准定位 T5 并排除 X3？ | **未验证**：仅有合成判定规则和坐标换算；真实返回单位/字段未知 |
| 能否导出 Photoshop 原生可编辑文字层？ | **未验证**：现有写出器是像素层＋`luni` 层名；需 P5-C 原型和 Photoshop 实机 |
| 能否保持金色描边/发光/阴影原效果？ | **未验证**：没有真实样式数据、原效果备份或 Photoshop 对照；合并函数忽略隐藏层风险仍在 |

**结论**：P5-A 的离线判定、反例和隐私保护已完成；**不据此开放任何文字功能，也不声称真实文字识别、复制、定位或可编辑 PSD 已可用。**

## 6. 下一决策与文件

- 停止在 **P5-A**；未进入 P5-B/C/D，未运行 F1/F2，不自动申请上传或费用。
- 待用户评审：[计划 D1–D6](plan.md)、本报告与 [F 组审批单](todo.md#f-approval)。
- 若已有合规脱敏样本：用户提供来源与允许范围后，按 §2/计划 §2 判读，无需重复调用；若没有样本且决定推进，先单独批准 F1 隔离观察实现（W09）并停，真实外发与费用再走 F2（W10）。
- 新文件：`tools/psd_text_probe_offline.py`、`tests/test_psd_text_probe.py`、`tasks/p5/offline-results.md`；工具/测试提交 `c572dde`，文档提交为随后独立提交。
- 回退：撤销 `c572dde` 仅移除离线探针和测试，不影响生产；P4 单框入口与此前生产文件保持不变。
