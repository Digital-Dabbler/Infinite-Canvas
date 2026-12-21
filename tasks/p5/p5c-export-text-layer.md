# P5-C 接入生产｜导出 PSD 追加可编辑文字层（默认隐藏）

**日期**：2026-12-21 · **状态**：代码与离线测试完成；Photoshop 实机验证被 COM 故障阻塞

## 1. 做了什么

导出 PSD 时，把 `node.psd.textRecognition` 里的文字**额外**写成 Photoshop 可编辑文字层，原有的像素层原样保留。

| 位置 | 改动 |
|---|---|
| `psd_layers.py` | 解析时把文字框换算到画布像素（`boxCanvas`，逐行也换算），记录 `outputSize`；新增 `build_text_layer_specs()` / `merge_text_layer_specs()`（纯函数，便于离线测试） |
| `psd_writer.py` | 支持「文字层规格」：Pillow 渲染像素 + 内置 TySh 模板 → 普通图层记录 + `8BIMTySh` 附加块；文字层默认隐藏，且**不参与合并预览** |
| `main.py` | `build_canvas_psd_file` 导出前追加文字层；任务链解析时传入画布尺寸 |

关键决定：

- **逐行成层**：识别结果每行都有自己的框，按行拆层位置才对得上（用户那次的 `15 / 12 / 10 / 9` 会变成 4 个文字层）。
- **默认隐藏**：导出视觉与原来源一致，不会出现重影/错位；需要改字时在 Photoshop 图层面板打开那一层。
- **不替换**：文字层是新增，原像素层保留，导出图不会因字体差异变形。
- **字体**：含中文用 `MicrosoftYaHei`，纯拉丁用 `ArialMT`；字体文件缺失时整层跳过，导出照常完成。

## 2. 测试

`tests/test_psd_text_export.py` **9/9 通过**：

| 用例 | 覆盖 |
|---|---|
| 坐标换算 | 输出画布 1295×810 → 画布 1600×1000 按比例 |
| 逐行成层 | 两行 → 两层，位置自上而下 |
| 无 `boxCanvas` | 跳过而不是猜位置 |
| 中文字体 | 自动选微软雅黑，层名带「文字：」 |
| 插入位置 | 文字层贴到对应来源层上方 |
| 来源缺失 | 追加到最顶层 |
| PSD 结构 | 含 `TySh`、文本为 UTF-16BE、块长度为偶数 |
| 隐藏标志 | 图层 flags bit0 = 1 |
| 预览不受影响 | 隐藏文字层不改变合并预览字节 |

全量：`test_psd_*.py` **124/124**、`test_canvas_psd*.py` **25/25**、创建面板 23/23。

过程中修了一个自己引入的回归：`build_psd([], ...)` 原本会产出一个合法的空图层 PSD（有测试锁定），我加的「没有图层就报错」把它破坏了，已撤销。

## 3. 未完成：Photoshop 实机验证

生成了一份样张 `rh-output/p5-f2/export_15129.psd`（1600×1000，6 层：背景 + 原数字层 + 4 个隐藏文字层 `文字：15 / 12 / 10 / 9`），结构自检通过：

```text
0 luni
1 luni
2 luni + TySh   hidden=True
3 luni + TySh   hidden=True
4 luni + TySh   hidden=True
5 luni + TySh   hidden=True
```

但**没能用 Photoshop 打开确认**：自动化接口报 `CO_E_SERVER_EXEC_FAILURE`（COM 无法创建 Photoshop.Application），`GetActiveObject` 也是 `MK_E_UNAVAILABLE`。当前机器上 Photoshop 进程正在运行并打开了用户自己的文档（`主界面最新栅格.psd`），我没有去结束它。

所以「Photoshop 能打开、文字层可编辑」这条**目前只有此前的同类验证背书**（P5-C 用同一套 TySh 逻辑经 Photoshop 26.10 实测通过），新接线本身未实机复核。

## 4. 如何验证

打开 `rh-output/p5-f2/export_15129.psd`，图层面板里应看到 4 个隐藏的文字层「文字：15 / 12 / 10 / 9」，点开可见、双击可改字。若打不开或文字层异常，请把报错告诉我。

## 5. 边界

- 字号按行框高度/识别字号推算，字体只能近似，与像素层里的原字不完全一致（因此默认隐藏）。
- 粗体/斜体、字距、行距、对齐未做。
- 旧节点（本次升级前产生的识别结果）没有 `boxCanvas`，导出**不会**生成文字层——这是刻意的不猜位置。
- 生产依赖 `tools/psd_text_layer_writer` 的 TySh 模板与渲染函数（延迟导入），属于临时安排，后续可迁到独立模块。