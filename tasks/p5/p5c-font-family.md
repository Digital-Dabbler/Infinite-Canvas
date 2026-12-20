# P5-C 字体族与缺字体降级

**日期**：2026-12-21 · **状态**：原型通过，未接入生产

本轮把字体族变成可参数，并确认“请求字体不在机器上”时的实际表现。

## 1. 做法

`apply_text_spec(..., font_name="MicrosoftYaHei")` 会改写 EngineData 里**两份** `/FontSet` 的首项 `/Name`：

- 一份在样式运行内，一份在文档资源内；
- 只改名称、不改 `/Font` 索引（样式运行仍指向索引 0），因此不需要重排字体表；
- 名称按 UTF-16BE 写入，保留原有 BOM。

**关键坑**：一开始只改了第一份 `/FontSet`，Photoshop 回读仍是 `ArialMT`。两份都改后才变为 `MicrosoftYaHei`。

## 2. Photoshop 26.10 实测

| 用例 | 设定 | 回读 / 预览 |
|---|---|---|
| 微软雅黑 | `微软雅黑标题` / 72pt / FFD23C，字体 `MicrosoftYaHei` | `font=MicrosoftYaHei size=72 color=FFD23C`，PNG 为雅黑字形 |
| Arial | `ARIAL SAMPLE 2026` / 56pt / 28DC78，字体 `ArialMT` | `font=ArialMT`，颜色字号正确 |
| **缺字体** | 字体名改为 `NoSuchFont-Regular`（本机未安装） | 文件正常打开、文字完整、回读 `font=NoSuchFont-Regular`；视觉仍是我们渲染的那张图，用户一旦编辑文字，Photoshop 会提示替换字体 |

也就是说：**缺字体不会损坏文件**，但“可编辑后的字形”会与预览不一致。产品侧必须在导出时告知用户该字体是否存在，或直接降级为像素层。

## 3. 仍未解决

- 粗体/斜体：`/Font` 需要指向 Bold/Italic 的字体条目，或设置 `FauxBold`，本轮未做。
- 字距、行距、对齐、下划线等样式未参数化。
- 模板依赖仍在：需要一份 Photoshop 生成的 PSD 作 TySh 模板；产品化要内置常量。
- Pillow 渲染与 Photoshop 渲染非逐像素一致（同字体同字号下接近）。

## 4. 验证与提交

| 项目 | 结果 |
|---|---|
| `tests/test_psd_text_layer_probe.py` | **18/18 通过**（新增：两份字体表都改名、不传字体名时保留模板字体、改名后长度仍为偶数） |
| `test_psd_*.py` 全量 | **83/83 通过** |
| Photoshop 实机 | 三个用例符合，含缺字体场景 |

复现：`build_text_psd(..., font_path="C:/Windows/Fonts/msyh.ttc", font_name="MicrosoftYaHei")`。

## 5. 下一步

1. 内置 TySh 模板，去掉外部 PSD 依赖。
2. 粗体/斜体与基本样式（字距、行距、对齐）。
3. 再评估「含可编辑文字副本」导出是否开放，以及缺字体时的降级文案。