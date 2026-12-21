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