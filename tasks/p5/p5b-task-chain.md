# P5-B 第二步｜任务链接入识别文字（默认关闭）

**日期**：2026-12-21 · **状态**：服务端完成并验证，界面未做

## 1. 改了什么

| 文件 | 改动 |
|---|---|
| `psd_layers.py` | `build_layer_body(...)` 新增 `text_recognition=False`，只把 `textRecognition` 从固定 `"false"` 变为可选 `"true"`；新增 `extract_text_entries()` / `parse_text_recognition()`（真实字段结构解析，`TEXT_RECOGNITION_VERSION = 1`） |
| `main.py` | `CanvasPsdRequest` 新增 `text_recognition: bool = False`；任务构造请求时透传；任务成功后解析 `result_raw`，仅当有可复制正文时写入 `node.psd.textRecognition` |
| `tools/psd_text_recognition.py` | 改为复用 `psd_layers` 的薄封装，避免两套解析逻辑分叉 |
| `tests/test_psd_layers.py` | 新增 6 项：开关默认关闭、开启时只改该字段、嵌套正文优先于描述、缺正文返回 None、坏盒子保留正文、样式白名单 |
| `tests/p5/text_task_copy_probe.py` + `tests/test_psd_text_task_copy.py` | 临时副本里跑**真实 `run_canvas_psd_task`**（假网络）验证三种场景 |

## 2. 没改什么

- 前端一行没动：`smart-canvas.js`、HTML、CSS、i18n 均未修改，**界面暂时没有任何开关**，需要方可以在第二步加。
- 请求体在开关关闭时与历史**逐字段一致**（键集合与取值都不变）。
- 没有新增接口、没有改导出、没有改计费与审计字段。
- `psd_writer.py` 未改动。

## 3. 隔离任务链验证（临时副本 + 假网络，零费用）

| 场景 | 请求体 `textRecognition` | `node.psd.textRecognition` |
|---|---|---|
| 默认关闭（`off`） | `"false"` | **不写入**（字段不存在） |
| 开启且上游返回文字（`on`） | `"true"` | 写入 1 条，`text = "JACKPOT"` |
| 开启但上游无文字（`empty`） | `"true"` | **不写入**，图层结果照常 |

三种场景都只有 **1 次提交**、图层数均为 2，说明开关不影响原有拆分流程。

过程中还排掉一个测试自身的问题：假 `canvas_task_update` 用 `update["status"]` 取值，遇到不含 `status` 的进度回调就抛异常，导致任务被标成失败——改为 `.get()` 后正常。**是夹具的问题，不是产品代码**。

## 4. 测试结果

| 项目 | 结果 |
|---|---|
| `test_psd_layers.py` | 22/22 |
| `test_psd_text_recognition.py` | 12/12 |
| `test_psd_text_task_copy.py` | 3/3 |
| `test_psd_*.py` 全量 | **115/115** |
| `test_canvas_psd*.py` | 25/25 |
| `main.py` 语法（ast，不导入） | 通过 |

## 5. 已知边界

- **没有真实付费跑的端到端**：F2 那次是绕开任务链跑的探针；这一步只在假网络副本里验证逻辑。要确认“付费路径 + 解析 + 持久化”整链，需要再真实调用一次（约 $0.05）。
- 识别正文会进画布 JSON，可见范围按画布现有权限（D5 建议方案），但**关闭开关是默认**，不会自动产生。
- 位置是上游输出画布像素（`output_pixels`），换算到原图还没做消费端逻辑。
- 界面、复制按钮、空态都还没做。

## 6. 下一步

界面：图层编辑弹窗内只读列表 + 逐条复制 + “位置未确认”标记 + 中英文词条 + 390 窄屏与键盘验证。