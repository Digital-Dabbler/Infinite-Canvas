# P5-B 第三步｜识别文字界面（只读展示 + 逐条复制）

**日期**：2026-12-21 · **状态**：界面完成，浏览器人工验收未做

## 1. 改了什么

| 文件 | 改动 |
|---|---|
| `static/smart-canvas.html` | 图层编辑弹窗左侧栏新增 `#psdTextPanel`（标题、条数、列表、说明文字），默认 `hidden` |
| `static/js/smart-canvas.js` | 新增 `psdTextEntries` / `psdTextRowHtml` / `renderPsdTextPanel`；`renderPsdEditor` 里调用；列表点击委托处理复制 |
| `static/css/smart-canvas.css` | 新增 `.psd-text-*` 样式（面板、行、正文 `pre-wrap`、位置未确认徽标、复制按钮、说明） |
| `static/js/i18n/smart-canvas.js` | 新增 7 个中英词条（标题、条数、说明、复制、已复制、复制失败、位置未确认） |
| `tests/test_psd_text_panel_static.js` | **9 项**渲染逻辑测试（见下） |

## 2. 行为

- 节点没有 `psd.textRecognition`（旧节点、未开开关、或上游没识别到字）时，**整块面板隐藏**，不占高度、不影响原有图层操作。
- 有结果时显示「识别文字 N 条」，每条一行：正文（多行按 `pre-wrap` 保留换行）、右侧复制按钮。
- 条目缺有效包围盒时显示「位置未确认」徽标——不假装文字来自框内。
- 复制走已有的 `copyTextToClipboard()`（本机非安全上下文会用 textarea 兜底），成功/失败都给 toast，按钮短暂变绿。
- 只读：不改 `node.psd`、不触发保存、不调任何接口。

## 3. 测试

`node --test tests/test_psd_text_panel_static.js` **9/9 通过**。测试不是复制实现，而是用 `vm` 从 `smart-canvas.js` **抽取真实函数体**执行：

| 用例 | 覆盖 |
|---|---|
| 空列表 / 旧节点无字段 | 面板隐藏、列表清空、条数为空 |
| 有结果 | 面板展开、条数文案正确、行数正确 |
| 文本含 `<img onerror>` | 被转义为 `&lt;img`，不生成真实标签 |
| 一条有框一条无框 | 只有一个「位置未确认」徽标 |
| 空文本 / null 条目 | 被过滤，不产生空行 |
| 两条结果 | 复制按钮索引为 0、1 |
| 渲染入口 | `renderPsdEditor` 确实调用 `renderPsdTextPanel(node)` |
| 样式 | `white-space:pre-wrap` 与 `[hidden]{display:none}` 存在 |

其他检查：`node --check` 通过、i18n 校验 `1727 keys` 通过、PSD 离线全量 `115/115` 通过。

## 4. 没做的验收（必须写明）

- **没有在真实浏览器里看过这个面板**：需要登录态画布 + 一个带 `textRecognition` 的 PSD 节点，目前没有这样的节点（真实端到端没跑过）。
- 因此**深色/浅色主题、390px 窄屏、键盘 Tab 顺序、长文本滚动**都还没人工确认，只由 CSS 与逻辑测试保证结构正确。
- 复制在局域网非安全上下文（`http://192.168.6.28:3000`）依赖 textarea 兜底，未实测。

## 5. 下一步

需要一次**真实付费调用**（约 $0.05，需你点头）产生一个带识别文字的节点，然后我就能：
1. 在浏览器里实际验收面板（主题、窄屏、键盘、复制）；
2. 顺带验证「付费路径 + 解析 + 持久化 + 界面」整条链。

如果不想再花钱，也可以让我在本地用假数据注入一个节点来做视觉验收，但那样验证不到后端回写。

## 6. 真实端到端（2026-12-21，用户批准，上限 $0.20）

用**产品自己的 `run_canvas_psd_task`** 跑了一次真实调用（临时副本 → 真实网络）：

| 环节 | 结果 |
|---|---|
| 阶段 | `upload → submit → waiting → collect → done` |
| 图层 | 2 层，名称「背景」「顶部绿色横幅中央的白色英文标题“JACKPOT”」 |
| 图层地址 | 全部为站内 `/output/...`，说明逐层下载与落盘正常 |
| 识别文字 | 1 条，`text="JACKPOT"`，`box=(565,100,730,150)`，`space=output_pixels` |
| 样式提示 | `Cal Sans` / `#F9F9F9` / `font_size=40.2` / 非粗体（与原图粗体不符，仍是近似） |
| 落盘结构 | `node.psd` 同时含 `layers` 与 `textRecognition{version:1,entries:[…]}` |

**唯一被替换的环节**是「写回画布 JSON」（改为捕获结果），因为本次在临时副本执行，不应污染真实画布；写回本身已在隔离任务链测试中覆盖。

**费用**：本次未捕获回包 `usage` 字段，无法给出精确值；同参数上一次实测为 **$0.048**，按官方价表 1K 两张约 $0.04–0.08。如实标注为“未精确计量”。

## 7. 视觉验收（无头 Chrome，真实 CSS + 真实函数）

新增 `tests/p5/psd-text-panel-harness.html` + `tests/p5/psd_text_panel_browser.js`：从 `smart-canvas.html` 抓真实面板结构、从 `smart-canvas.js` 抽真实渲染函数、加载真实样式与图标库，三种视口截图。

| 视口 | 结果 |
|---|---|
| 1280×800 浅色 | 2 行完整可见，条数「2 条」，「位置未确认」徽标只出现在无框条目，复制图标正常 |
| 390×760 浅色 | 同上，无横向溢出 |
| 1280×800 深色 | 面板深色背景、正文浅色、徽标可辨 |

**这一步抓到两个真实缺陷并已修复**：

1. 多行正文的 `.psd-text-value` 用了 `max-height + overflow`，在 flex 行里被压成 0 高，第二行“看得见框、看不见字”→ 改为 `min-height:1.3em`、去掉内部滚动。
2. `.psd-text-row` 默认 `flex-shrink:1`、面板 `max-height` 用百分比，导致条目被裁在列表底部（`clipped=true`）→ 改为 `flex:0 0 auto` + 列表 `max-height:26vh` 自滚动；现在 `clipped=false`、末行完整可见。

## 8. 仍未验证

- 面板**没有在运行中的应用里**看过：本机服务是改动前启动的 `python main.py`（无热重载），要看到新面板需重启服务。我没有擅自重启。
- 因此「弹窗内的真实布局（与舞台并排）」只在 harness 中模拟，未在真实弹窗内确认。
- 复制在局域网非安全上下文下的 textarea 兜底未实测；键盘 Tab 顺序未逐项确认。
