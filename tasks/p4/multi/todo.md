# 框选拆分多框执行清单

对应 [计划](plan.md)。全部未执行；本清单不是上传或付费授权。每项先补失败样例，再改实现、回归并记录证据。

## 第一轮：路线可行性

- [x] **M0 基线与边界**（小，无依赖）。核对官方模型详情、现有请求构造、P4 R1–R7 和 P5 开关。记录当前测试通过数与旧失败；保护现有工作区差异。核对 [UI 自查清单](../../../docs/UI自查清单.md)、节点同步与共享设计。产出字段差异表，不发请求。
- [x] **M1 双框判分**（小，依赖 M0）。在 `tools/psd_probe_offline.py` 旁增独立 E 夹具，保留 A–D 口径。E 中 T1 和 X1 都是目标，英文标签是干扰项；覆盖 2/2、缺右侧、重复左侧、两鱼合层、夹标签五例。核对模板“鲤鱼”与位置，不沿用旧通用分数。
- [ ] **M2 双框实测**（小，依赖 M1 和另批授权）。S1 整图、两条分开的鱼、1K、最多 3 张含底图、文字关闭、一次。核实各自可独立操作、位置正确、不夹邻居或标签、框外保留、底图无明显残影、费用能核对；受理或扣费不明立即停止。记录脱敏结果。
- [ ] **检查点 A**：未授权或未通过则不开放生产双框；可按批准范围做隔离交互，不能改为多次付费兜底。

## 第二轮：编辑、预览和提交

- [x] **M3 选区状态**（中，依赖 M1，实施需批准）。`static/js/psd-regions.js`、`tests/test_psd_regions.js`：配置可用上限，区分新增与重画，稳定编号与局部撤销。测 1/2/3/4 框、第五框拒绝、删除后续号、四向拖动、接边、重叠、包含及冲突回滚。
- [ ] **M4 交互（进行中：视图已支持多框显示/切换与拒绝提示，独立描述与窄屏验收待补）**（中，依赖 M3）。`static/js/psd-region-view.js`、`static/smart-canvas.html`、对应 CSS 与中英词条：所有框及缩略图双向选择、独立描述、编号和冲突提示。浏览器核实快速切框、删除非活动框、重画取消、输入法、缩放平移与窄屏横滚不丢数据。
- [ ] **M5 预览与提交**（中，依赖 M3/M4）。`static/js/psd-regions.js`、`static/js/smart-canvas.js`、`tests/test_psd_round2_submit.js` 等：完整文本与上限校验；冻结所有框和设置。测 2000/2001、显式张数不足/刚好/默认、空框、未开放组合、活动框切换。双击确认只产生一次 POST、一个结果节点；保存失败、切图、撤权应阻止不安全提交，受理不明不自动重发。
- [ ] **检查点 B**：对照 Q32、Q33、Q35 模拟部分、Q36，保留单框开关关闭多框时的原测试。无意外外发、无跨画布写入。

## 第三轮：结果与放行

- [ ] **M6 按框初核**（中，依赖 M5）。`psd-regions.js`、`smart-canvas.js` 和测试：逆序返回、同名、跨框、漏框、多层、缺框坐标、不同分辨率、并行任务及已删节点，按 Q34 核对。核实无自动补单、无误删层。
- [ ] **M7 文字及浏览器回归**（中，依赖 M6）。`tests/p4/production_check.js`、`tests/p4/browser_check.js`、文字夹具。检查同文不同位置、复制、隐藏文字层、导出及未启用识别时的兼容；若发现同文去重问题，单列修复和复测。实际读取视口宽度而非截图名，断言真实页面状态、键盘、深浅色、中英文、390px、125% 和网络请求计数。
- [ ] **M8 分档验收**（中，依赖检查点 A、M7）。双框先行，三框、四框分别用已知位置的分离目标验证；空描述、混合描述、清单多目标、文字开启各自登记适用范围。真实试验逐批另批，未测组合不可提交。更新使用说明、Q31–Q36 与扩展验收记录，演练退回单框。
- [ ] **检查点 C**：记录实际开放框数、未测组合、实扣和限制；仅已验收档位可对外称完成。

## 基础验证命令（实施时运行）

```powershell
node --test tests/test_psd_regions.js tests/test_psd_create_panel.js tests/test_psd_round2_submit.js tests/test_psd_text_panel_static.js
node static/js/i18n/validate-i18n.js
node tests/p4/browser_check.js
node tests/p4/production_check.js
.\python\python.exe -B -m unittest discover -s tests -p 'test_psd_*.py'
.\python\python.exe -B -m unittest discover -s tests -p 'test_canvas_psd*.py'
git diff --check
git diff --cached --check
```

浏览器脚本执行前先确认隔离环境与网络拦截，禁止指向日常画布；另对修改的 JS 做 `node --check`。各轮分别提交，不打包缓存戳或测试产物。
