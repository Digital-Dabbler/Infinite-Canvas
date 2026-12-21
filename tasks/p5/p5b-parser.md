# P5-B 第一步｜真实识别结构的解析器

**日期**：2026-12-21 · **状态**：解析层完成，尚未接入任务与界面

F2 拿到真实回包后，第一步是把「真实字段」变成「干净数据」。这一步只写纯函数，不碰生产代码。

## 1. 新增解析器

`tools/psd_text_recognition.py`：

| 函数 | 作用 |
|---|---|
| `extract_entries(results)` | 从 `results[]` 提取文字条目：编号、正文、逐行信息、包围盒、坐标空间 |
| `describe_for_ui(entries)` | 给界面的最小视图：可复制正文 + 是否已确认位置 + 样式提示 |

按真实回包落实的规则：

- 只认 `textRecognition`，**不把 `description` / `name` 当正文**；
- `textRecognition.text` 为空时回退到 `lines[].runs[].text` 拼接；
- 坐标是**字符串**，统一转成浮点；反序、非数字、长度不足一律视为「位置未确认」，但正文保留；
- `style` 走白名单（相似字体、颜色、粗斜体、字号、字距等），字号保留两位小数；
- 同文去重；单条上限 2000 字、最多 50 条；
- 位置一律标注为 `output_pixels`（上游输出画布像素），不冒充原图坐标。

## 2. 用真实回包验证

直接拿 `rh-output/p5-f2/raw.json` 跑：

```text
entries = [('text-1', 'JACKPOT', (566.0, 100.0, 730.0, 148.0))]
ui      = {count: 1, has_position: true, style_hint: {similar_font_family: "Cal Sans", ...}}
```

正文、盒子、样式提示都被正确取出，且没有把描述文字混进来。

## 3. 测试

`tests/test_psd_text_recognition.py`：**12/12 通过**

| 用例 | 覆盖 |
|---|---|
| 读嵌套而非描述 | 正文只来自 `textRecognition` |
| 字符串坐标 | `"566"` → `566.0`，空间标记为 `output_pixels` |
| 样式白名单 | 只保留已知键，字号归一 |
| 空识别/顶层 null | 不产出条目 |
| 缺 `lines` | 回退顶层正文，位置标记未确认 |
| 多行 | 保留逐行文本，盒子取首行 |
| 重复正文 | 只保留一条 |
| 坏盒子 | 反序/非数字/长度不足 → 位置未确认但正文保留 |
| 超长 | 截到 2000 字上限 |
| 非字典/缺字段 | 安全跳过 |

## 4. 还没做的（需要你点头才动）

- **接入任务链**：把 `textRecognition` 写进 `node.psd`，需要改 `psd_layers.parse_layer_decomposition_results` 与任务回写，属生产改动。
- **界面展示**：把条目接进图层编辑器（逐条复制、位置未确认提示），要改 `smart-canvas.js` 与 HTML/CSS，并补中英文词条。
- **持久化与权限**：识别正文会进入画布数据，需按 D5 规则确认可见范围与共享提示。

## 5. 提交

- `tools/psd_text_recognition.py`、`tests/test_psd_text_recognition.py`
- 全量离线测试：`94 + 12 = 106` 项通过（见提交时输出）
- 零网络、零费用、生产代码未改动