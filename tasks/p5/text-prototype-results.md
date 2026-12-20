# P5-B 隔离文字交互原型结果｜预研原型完成，未接入生产

**日期**：2026-12-21 · **原型与测试提交**：`6c8701b` · **起始提交**：`b715c81`
**授权范围**：F2 暂缓后，用户明确选择“做 P5-B 隔离交互原型”。本结果只做独立测试页、样式与合成数据的交互验证；**不是 P5-B 的正式验收，也未修改生产弹窗/主脚本/后端**。不运行 F2，不上传、不调用 RunningHub、不产生费用。

## 1. 交付物

| 文件 | 作用 |
|---|---|
| [psd-text-prototype.html](../../tests/p5/psd-text-prototype.html) | 独立“文字校样台”测试页；只引用 tests/p5 本地 CSS/JS，不加载生产脚本 |
| [psd-text-prototype.css](../../tests/p5/psd-text-prototype.css) | 深/浅主题、校样条布局、纯文本换行、焦点轮廓、响应式与 reduced-motion 规则 |
| [psd-text-prototype.js](../../tests/p5/psd-text-prototype.js) | 合成条目归一化、纯文本 DOM 渲染、复制与失败回退、空态、中英切换、主题切换、清除状态 |
| [text_browser_check.js](../../tests/p5/text_browser_check.js) | 仅本地静态服务 + 无头 Chrome 的真实浏览器验收脚本 |
| [test_psd_text_prototype.js](../../tests/test_psd_text_prototype.js) | 6 项 Node 纯函数/静态边界测试 |

**视觉取向**：作为内部“文字校样台”，采用深蓝墨色工作台＋琥珀编号边脊；每条合成文字是一张编号校样条，正文用等宽字体原样显示。浅色模式为暖纸色。两主题均只用本地系统字体与 CSS，不加载外部资源。所有页面文字明确写着“合成样例 · 不接服务 / 位置未确认”，不代表真实识别或生产界面定稿。

## 2. 交互与浏览器证据（22 项通过）

| 方面 | 已实际验证 |
|---|---|
| 页面与数据边界 | 仅请求 `/tests/p5/psd-text-prototype.html`、CSS、JS 三个本地资源；外部请求 0、未捕获 JS 异常 0、console error 0；HTML/JS 不引用生产路径，JS 不使用 `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`fetch`/XHR/WebSocket Tunタ |
| 原文原样显示 |  peek 5 条合成条目按 ID 稳定渲染：ンポ 1/5 均为 `JACKPOT` 但独立行；数字 `16,347,963 beams`、中文/换行/`0007`/标点、含 `<img ...>` 与 `<script>...` 干部职工的类 HTML 文本均通过 `textContent` 原文显示；没有生成 `img`/`script` 子元素， оно `window.__psdTextProt委員otypeXss`，兄弟 undef。 |
| 长文本与选取 | 计算样式 `white-space: pre-wrap`、`overflow-wrap: anywhere`；正文可选中；390/320 窄屏无横向溢出、预格式文本不产生横向滚动。 |
| 逐条复制 | 真实鼠标点第 4 条，模拟 Clipboard 边界收到完整原串（含换行、类 HTML、尾随空格、中文）；行、徽标、live region 同一 原 success 文案，林显示字符数；不出现“开始拆分/生成”等交锋蚓入口。 |
| Clipboard 拒绝后回退 | 让 Clipboard API 拒绝、`execCommand('copy')` 返回真，实际走 fallback：临时文本域值精确、读取整个选择、调用 `copy` 并移除；无 拼残留 textarea。 |
| 双重失败与手动回退 | Clipboard 拒绝且 `execCommand` 返回假：行状态 `failed`，徽标“自动复制失败”，live 提示“原名已选中，请按 Ctrl+C；也可鼠标手动选择”；原文选区 `JACKPOT`，焦点回到对应 `<pre>`，dashed 轮廓可见；未出现“已复制第 5 条”的成功文案；此前已复制成功的第 4 条状态保留。 |
| 清除状态 | 点击清除按钮后所有行回 `idle`、反馈清空、主状态区显示已清除；按钮按其 disabled 状态不可重复误点（初始无状态时 disabled）。 |
| 键盘 | 从主题按钮实际按 Tab 到首条复制按钮，焦点轮廓 `solid`；Enter 触发第 1 条；再 Tab 到第 2 条，Space 拷贝 `16,347,963`；验证逐条对应关系，不是全局文本。 |
| 空态 | 切换到“无可用文字”后列表移除、显示空态“没有可展示的文字”，摘要“无可用文字 · 空白状态”，复制按钮数 0，清除按钮禁用；不显示点击后无效果的空按钮。 |
| 中英切换 | 英文后 document lang/title、标题、副标题、摘要、按钮、aria-label、说明均变英文；合成原文逐项不变（含中文/标点/类 HTML 原串）。 |
| 深浅主题 | 深浅切换更新根 `data-theme`、应用主题和按钮标签/颜色；不重写正文。 |
| 窄屏与触达 | 390×844 英文浅色、320×568 英文浅色：文档/车身 scrollWidth 不超过视口；所有复制按钮/行/控件在视口内；移动按钮与控件高度 ≥44px；字体 14px。 |

### 2.1 边界说明

- 浏览器测试中的 Clipboard API 与 `execCommand` 使用边界替身，分别确定性触发成功、拒绝、fallback 成功、双重失败和手动选区；**实际操作系统剪贴板写入/读取未在本轮实测**。非安全上下文（如局域网 HTTP）下真实浏览器可能不具备 `navigator.clipboard`，原型会直接走回退；无法复制时必须保留手动选文路径，不能显示成功。
- 当前只用合成条目，无真实识别字段、模型正文、真实样式、字体、坐标或可编辑 PSD；D1–D6 产品规则未正式确认。
- 页面为独立测试产物，不在生产导航、弹窗或任务链中出现；不开放任何生产入口。

## 3. 验证记录

| 命令 | 结果 |
|---|---|
| `node --test tests/test_psd_text_prototype.js` | **6/6 通过**（首次 TDD 因模块未创建失败，实现后通过；另含文件/边界静态检查） |
| `node --test tests/test_psd_regions.js tests/test_psd_create_panel.js tests/test_psd_round2_submit.js tests/test_psd_text_prototype.js` | **68/68 通过**（既有 P4 62＋原型 6） |
| `node tests/p5/text_browser_check.js` | **22/22 通过**；首次因 UMD 工厂未传 root、Enter 原生激活用 rawKeyDown 两次失败，分别修复工厂传参与 keyDown 文本后通过 |
| 既有 Python 离线测试 | F1 后 65/65；本轮未改任何 Python/后端文件 |
| `git diff --cached --check` | 通过 |

证据截图在工作区 `rh-output/p5-text-evidence/`（运行时产物，不提交）：

- [桌面深色：文字校样台](<C:/AI/Infinite-Canvas/rh-output/p5-text-evidence/p5-proto-00-desktop-dark.png>)
- [桌面浅色](<C:/AI/Infinite-Canvas/rh-output/p5-text-evidence/p5-proto-01-desktop-light.png>)
- [复制成功状态](<C:/AI/Infinite-Canvas/rh-output/p5-text-evidence/p5-proto-02-copy-success.png>)
- [双重失败：自动选择原文与手动回退](<C:/AI/Infinite-Canvas/rh-output/p5-text-evidence/p5-proto-03-copy-failure.png>)
- [无文字空态](<C:/AI/Infinite-Canvas/rh-output/p5-text-evidence/p5-proto-04-empty.png>)
- [390px 英文浅色](<C:/AI/Infinite-Canvas/rh-output/p5-text-evidence/p5-proto-05-mobile-390-en-light.png>)
- [320px 英文浅色](<C:/AI/Infinite-Canvas/rh-output/p5-text-evidence/p5-proto-06-mobile-320-en-light.png>)
- [浏览器报告](<C:/AI/Infinite-Canvas/rh-output/p5-text-evidence/browser-report.json>)

## 4. 边界与下一步

- 这是 **P5-B 预研原型**，不改变任务卡状态：P5-03（真实结构固定夹具与解析归一并）、P5-04（隔离任务/回写/权限验证）、P5-05（生产弹窗/主脚本真实接入与浏览器验收）均未做；W18–W21 的生产验收仍未测。
- F2 仍未批准：真实上传、RunningHub 调用、真实文字字段、成本与质量均未验证；W10 及 P5-C/D 未开始。
- 回退：撤销 `6c8701b` 只移除 `tests/p5` 原型与测试文件，不影响生产、P5-A、F1 或 P4 单框入口。
- 后续若要成为正式 P5-B，需要先有 F 样本/真实字段与 D1–D6 确认；本原型的 DOM 结构、样式、复制回退测试可作为设计参考，但**不能直接替换生产实现**或把模拟原型当成已交付文字功能。
