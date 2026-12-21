# P5 F2 真实调用结果｜识别出 JACKPOT，定位命中，实扣 $0.048

**日期**：2026-12-21 · **授权**：用户明确同意本次真实调用（上限 $0.20）· **实际扣费**：**$0.048**
**执行方式**：临时副本 + 合成图 S1，不写真实画布、不占用日常画布

## 1. 是否按批准执行

| 项目 | 实际情况 |
|---|---|
| 站点 / 配置组 | 国际站 `runninghub.ai` / 配置组「现有共用账户」（`legacy-shared`） |
| 图片 | `rh-output/p3_synthetic_S1.png`，1600×1000，SHA-256 `0776836a…15a9c`，与 P3 记录一致 |
| 参数 | 提示词「仅提取顶部绿色横幅中央的白色英文标题，保留原位，不提取上方数字。」；`resolution=1k`；`maxImages=2`；`textRecognition="true"`；`watermark="false"` |
| 次数 | **1 次提交、0 次重试** |
| 环境 | 系统临时目录副本（复制 main.py 与必要依赖），密钥只经环境变量传入、不落盘；运行结束临时目录自动删除 |
| 副作用 | 未写真实画布、未产生协作记录；原始回包只存本机 `rh-output/p5-f2/raw.json`（未提交） |

## 2. 真实回包结构（本次发现的关键事实）

顶层：`taskId / status / results[] / usage / taskUsageList[]`。

每个 `results[i]`：

| 字段 | 本次取值 | 说明 |
|---|---|---|
| `url` | 图片地址 | 底图与文字层各一条 |
| `outputType` | `png` | |
| `size` | `1295x810`（底图）/ `1084x967`（文字层裁图） | 字符串，非数组 |
| `background` | `opaque` / `transparent` | |
| `boundingBox` | `{"absolute":[…], "normalized":[…]}` | 图层级包围盒 |
| `description` / `name` | `顶部绿色横幅中央的白色粗体英文标题“JACKPOT”` | 是描述，不是识别正文 |
| **`textRecognition`** | **`{"text":"JACKPOT","lines":[…]}`** | **真正的识别结果在这里；顶层 `text` 为 `null`** |

`textRecognition.lines[0]`：

```text
runs[0].text  = "JACKPOT"
runs[0].style = {similar_font_family:"Cal Sans", foreground_color:"#F4F4F5",
                 bold:false, italic:false, underline:false, font_size:39.9, letter_spacing:"0"}
bounding_box.absolute          = ["566","100","730","148"]   ← 字符串坐标
unrotated_bounding_box.absolute= ["566","100","730","148"]
rotation_angle = "0"
```

**重要**：之前 P5-A 的离线摘要器只看顶层 `text`，在真实回包上会误报“有字段但为空”。现已修正为同时识别 `textRecognition.text` 嵌套结构，并补了按真实结构编写的夹具测试。

## 3. 判读结果

| 维度 | 结果 |
|---|---|
| 正文 | `JACKPOT` **精确匹配**（无去空白差异、无大小写差异） |
| 干扰项 | **未出现** `16,347,963`，未误选上方数字 |
| 位置 | 文字框 `[566,100,730,148]`（输出 1295×810）→ 换算原图 `(699.3,123.5,901.9,182.7)`，中心 `(800.6,153.1)` |
| 目标 T5 | `[600,110,1000,190]`，中心 `(800,150)` —— 命中 |
| 干扰区 X3 | `[600,30,1000,90]` —— 无重叠 |
| 判定器结论 | `targeted_extraction_pass = true`（`exact_text` + `center_inside_target` + `no_distractor_or_overlap`） |

## 4. 费用与用量

- 回包 `usage.thirdPartyConsumeMoney = "0.048"`，`taskUsageList[0].usage` 同值；
- 授权上限 $0.20，实际 **$0.048**，余量充足；
- 未发生重试、未产生第二笔。

## 5. 结论的边界（必须写明）

- **单次单图**，不能据此声称“稳定精准”或推导成功率；模型有波动。
- 只验证了**按描述模式 + 整图 + 1K + 2 张上限**这一个组合；颜色、字号、粗体等样式字段明显粗糙：`similar_font_family` 给了 “Cal Sans”（并非原字体），`bold=false`（原图是粗体），`foreground_color=#F4F4F5`（原图接近白色描边），`font_size=39.9` 是近似值 —— 说明**样式可作参考、不可直接还原**。
- 本次没有做“识别关闭”的对照，不构成开关对照实验。
- `textRecognition` 只出现在**文字层**上；底图层没有该字段。
- 未验证双框、E 组、其他分辨率与图片。

## 6. 交付

| 项目 | 内容 |
|---|---|
| 探针 | `tools/psd_f2_real_probe.py`（必须 `--confirm-spend` 且 `--max-usd` > 0 才会发请求） |
| 离线工具修正 | `tools/psd_text_probe_offline.py` 支持嵌套 `textRecognition` |
| 测试 | `test_psd_text_probe.py` **20/20**；PSD 离线全量 **94/94** |
| 原始回包 | `rh-output/p5-f2/raw.json`（本机，未提交） |

## 7. 对下一步的影响

- **P5-B 的关键未知已消除**：真实字段叫 `textRecognition`，含 `text`、`lines[].runs[].text`、`bounding_box`（字符串坐标）、`style`（近似样式）。
- 解析器要按这个结构读；**不能**再假设顶层 `text`、也不要用 `description` 当正文。
- 位置可信、正文可信；但样式不可还原，符合之前“像素优先 + 可编辑副本”的方案判断。
- 剩余待验：多目标/多行、双框、其他分辨率、识别关闭对照；以及 P5-B 的展示与复制接入。