# P5-C 可行性验证｜PSD 原生可编辑文字层（本机 Photoshop 26.10 实测）

**日期**：2026-12-21 · **探针提交**：见下方提交号 · **状态**：可行性已确认，**尚未做成正式写出器**

用户要求“直接一点、快速拿到结果”，所以本轮跳过调研阶段，直接用本机 Photoshop 2025（26.10.0）做闭环验证。**没有上传、没有调用 RunningHub、没有费用、没有改生产代码**：`psd_writer.py`、`main.py`、前端与导出接口均未改动。

## 1. 结论

**可以做。** PSD 原生可编辑文字层在本机 Photoshop 中可被正常识别、改字、保存、关闭重开后继续编辑。关键技术点有三个：

1. 文字层真正的文本存在 `TySh` 附加块里，同一段文字存了**两份**：
   - 描述符 `TEXT` 条目：`u32 字符数（含结尾 NUL）` + UTF-16BE 文本 + `0x0000`
   - `EngineData` 里的 `/Text (...)`：`BOM` + UTF-16BE 文本 + `0x000D` + `)`
2. Photoshop 另有一个 `Txt2` 附加块保存**文本引擎缓存**。只要它存在，Photoshop 就优先用它——只改 `TySh` 会继续显示旧文字。**必须删除 `Txt2`**，Photoshop 会从 `TySh` 重建。
3. 文本长度变化后，必须重算：两个文本各自的前缀长度、`tdta` 长度、`8BIM` 块长度、图层 extra 长度、图层信息段长度、图层与蒙版段长度。

## 2. 实测证据（Photoshop 26.10.0）

| 步骤 | 实测结果 |
|---|---|
| 生成参照文件 | JSX 新建 800×500、一个 `ArialMT 48pt` 黄色文字层 `JACKPOT`，存为 `ref_text.psd`（91,942 B，2 层） |
| 等长替换（JACKPOT→WELCOME，直接改字节） | Photoshop 打开：`layer[0] name=WELCOME kind=LayerKind.TEXT text=WELCOME` → **它读的是 TySh，不是缓存像素** |
| 变长替换但保留 `Txt2`（→`HELLO EDITED TEXT`） | 两份 TySh 都已改，Photoshop 仍显示 `JACKPOT` → **Txt2 优先** |
| 变长替换并删除 `Txt2` | Photoshop 打开：`kind=LayerKind.TEXT text=HELLO EDITED TEXT`，文件从 91,982 B 降为 78,802 B |
| 在 Photoshop 改字 | 改为 `第2次编辑 OK 2026`，图层边界由 `301,165,521,201` 变为 `301,159,744,205` → **Photoshop 重新排版渲染** |
| 保存 → 关闭 → 重开 | `reopen_kind=LayerKind.TEXT reopen_text=第2次编辑 OK 2026`，层数仍为 2 |
| 重开后再改一次 | 改为 `reopen edit ok` 成功 → **可反复编辑** |
| 导出预览 | 改字后导出 PNG 正确显示中文＋英文黄色文字 |

## 3. 一个必须解决的副作用

用字节替换得到的文件，**文字对象是新的，但图层缓存像素还是旧的**：直接导出 PNG 会看到旧字 `JACKPOT`（见 `rh-output/p5c-spike/patched_preview.png`），只有在 Photoshop 里改一次字才会重绘正确。

对产品的含义：正式写出器不能只塞一个 TySh 就完事，**必须同时用 Pillow 把文字光栅化成该层通道**，让“打开前看到的”和“打开后能编辑的”一致。这跟现有 `psd_writer.py` 的像素层逻辑是同一套，属于可做范围。

## 4. 尚未覆盖

- 只验证了**单行、单一字体/字号/颜色/位置**（模板里带的 `ArialMT 48pt / FFD54A / (300,200)`）。换字体、换色、改字号、位置、多行、字距行距，都需要额外定位并改写 TySh 描述符与 EngineData 的对应字段，未做。
- 字体依赖目标机器已安装同名 PostScript 字体；缺字体时 Photoshop 会替换并提示，与 P3 已知的“缺字体”限制一致。
- 未测透明度/混合模式/图层样式、未测 PSB 大文件、未测 CC 2018 兼容性。
- 探针只做字节级结构操作，**没有接入 `psd_writer.py`，也没有产品入口**。

## 5. 交付与复现

- [tools/psd_text_layer_probe.py](../tools/psd_text_layer_probe.py)：解析 PSD、替换 TySh 两份文本、删除 `Txt2`、重算长度；可作 CLI 复现：
  `.\python\python.exe -B tools/psd_text_layer_probe.py --in ref.psd --out out.psd --old JACKPOT --new "新文字"`
- [tests/test_psd_text_layer_probe.py](../tests/test_psd_text_layer_probe.py)：7 项离线测试，覆盖两份文本替换、长度前缀、CR 终止符与 BOM 保留、未命中不改、等长不改尺寸、丢失 `Txt2`、保留 `Txt2` 选项，以及重建后结构可再次解析。
- 实测产物（未跟踪，运行时证据）：`rh-output/p5c-spike/ref_text.psd`、`ref_not2.psd`、`ref_edited.psd`、`patched_preview.png`、`edited_preview.png`，以及 JSX 脚本。

## 6. 建议的下一步（需批准）

范围为 **P5-C 写出行原型**，不接生产导出：以本探针为基础，实现“给定文字、字体、字号、颜色、左上角坐标、画布尺寸 → 生成含 1 个背景层 + N 个图片层 + 1 个可编辑文字层的 PSD”，并用 Photoshop 实测位置/颜色/字号/多行是否符合，再决定是否开放为“含可编辑文字副本”。

验收底线：单行先过，再扩多行；字体缺失必须可降级为像素层并明确告知；不得覆盖现有像素导出。