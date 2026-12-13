# 智能画布图层拆分（`smart-psd`）输出端点改造计划

日期：2026-12-05
状态：已实施（提交 `feat(smart-canvas): 图层拆分层改为画布内可交互分层输出端点`；节点内画布、抽屉、多格式导出、合并与合成图下游均已落地，后端离线测试 22 项通过）

> 目标：将当前画布的图层拆分结果输出形态（`smart-psd` 节点），从“静态叠图卡片 + 独立弹窗编辑”升级为参考图所示的**画布内可交互分层输出端点**：支持节点内直接选层、拖拽移动与 8 手柄缩放、右侧可折叠图层列表抽屉、图层浮动工具栏、多格式导出（全部图片 ZIP / PSD），以及零积分本地「合并」出图并向下游节点传递。

---

## 1. 现状与参考图差异拆解

目前仓库已具备 RunningHub Dola Seedream 5.5 图层拆分异步任务、[`psd_layers.py`](../../psd_layers.py)、[`psd_writer.py`](../../psd_writer.py) 与基础 `smart-psd` 节点，但在输出端点形态和交互链路上有以下 6 处差距：

| 维度 | 当前实现 | 参考图目标效果 | 涉及文件 |
| --- | --- | --- | --- |
| **节点外观与标题** | `node-head` 隐藏，仅靠悬浮 `node-role-label` 显示固定文案 `图层拆分` | 节点上方显示 `<源图名称>_图层` 标题与右侧标签/信息图标 | [`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L15389-L15416)、[`main.py`](../../main.py#L5202-L5203) |
| **画布内图层交互** | 节点内 `.psd-stack` 仅静态展示（`pointer-events: none`），必须双击打开 `#psdEditModal` 才能编辑；且弹窗内也只能平移不能缩放 | 画布节点内**直接点击选层**、**蓝色选框 + 8 手柄缩放**、直接拖拽位移；右上角提供「全屏扩展」与「图层抽屉展开/收起」开关 | [`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L12082-L12137)、[`static/css/smart-canvas.css`](../../static/css/smart-canvas.css#L2494-L2527) |
| **图层列表抽屉** | 仅存在于 `#psdEditModal` 左侧，行内只有眼睛、名字与 ↑↓ 按钮，无缩略图 | 节点**右侧紧贴挂接可折叠面板**（`图层 {N}`），默认收起；每行展示**缩略图 + 图层名称 + 眼睛显隐**，支持选中高亮联动、调序与双击重命名 | [`static/smart-canvas.html`](../../static/smart-canvas.html#L247-L251)、[`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L13588-L13606) |
| **选中图层工具栏** | 节点级悬浮工具栏对 `smart-psd` 显式隐藏（`updateImageActionToolbar`） | 选中图层后在舞台内浮出**图层上下文工具栏**（调序/翻转/复位/`全屏编辑`/删除或隐藏/下载菜单） | [`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L12227-L12247) |
| **导出端点** | 仅有 `POST /api/canvas-psd-export`（导出 `.psd` 且要求 `editor` 权限） | 下载菜单同时支持 **「导出全部图片」（ZIP 打包各层 PNG）** 与 **「导出为 PSD」**，两者均允许只读（`viewer`）成员下载 | [`main.py`](../../main.py#L22971-L22990) |
| **合并与下游输出端点** | 没有合并出图接口；且 `canAutoConnectDraggedNode` 禁止 `smart-psd` 连向下游节点 | 节点底部挂载操作条（提示文案 + `下载` + `合并`），每次点击 `合并` 零积分合成当前可见图层并在右侧新建独立 PNG 节点；同时允许 `smart-psd` 的 `port-out` 连向下游生成节点 | [`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L17448-L17450)、[`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L24328-L24341) |

---

## 2. 整体架构与同步/权限约束

严格遵循仓库协作与同步规范（[节点操作同步设计](../superpowers/specs/2026-09-02-smart-canvas-node-operation-sync-design.md)、[公司内分享与协作授权设计](../superpowers/specs/2026-09-03-smart-canvas-sharing-acl-design.md)）：

```mermaid
flowchart LR
    Src["上游图片节点"] -->|"图层拆分任务<br/>POST /api/canvas-psd-tasks"| Task["服务端异步分层<br/>node.psd 落库并广播 node_fields"]
    Task --> Node["smart-psd 交互输出节点<br/>(画布内选层 / 移动 / 8手柄缩放 / 右侧抽屉)"]
    Node -->|"导出全部图片 (viewer+)"| Zip["POST /api/canvas-psd-export-images<br/>流式返回 layers.zip"]
    Node -->|"导出为 PSD (viewer+ 均允许下载)"| Psd["POST /api/canvas-psd-export<br/>psd_writer.build_psd()"]
    Node -->|"点击「合并」(editor+ · 0 积分)"| Merge["POST /api/canvas-psd-merge<br/>Pillow 合成可见层 → 每次新建独立图片节点"]
    Node -->|"port-out 连线传递"| Down["下游生图 / 抠图 / 放大节点<br/>outputImagesForNode() 返回最新合成图"]
```

### 关键不变量

1. **坐标唯一事实源**：所有图层位置与尺寸继续以 `node.psd.size`（原图/上游画布像素）为唯一基准。画布缩放（`zoom`）或节点外框缩放只影响前端视觉换算，不破坏像素精度。
2. **仅用 `node_fields` 窄操作同步**：拖拽、缩放、显隐、调序、翻转、改名均在操作完成（如 `pointerup`）时执行 `pushUndo()` → 修改 `node.psd` → `scheduleSave()` 增量提交 `node_fields`，绝不回写整张画布快照。
3. **视图态与数据态分离**：当前选中的图层 ID（`psdSelectedLayerId`）、右侧图层抽屉展开/收起状态（`psdDrawerOpen`）、下载菜单开关属于浏览器本地视图状态，**不写入 `node.psd`**，避免协作者之间互相抢焦点或面板闪烁。
4. **旧画布向后兼容**：新增的图层属性（如 `flipX`、`flipY`）和节点属性（如 `psd.mergedFile`、`psd.mergedDirty`、`psd.source.name`）均在读取与归一化时提供安全默认值。
5. **计费隔离**：`合并`、`导出全部图片` 与 `导出为 PSD` 均为纯本地计算，**禁止调用 `begin_usage_event()`**，确保不消耗任何额度。

---

## 3. 分模块修改计划

### 模块一：数据结构扩展与后端端点（`psd_layers.py`、`psd_writer.py`、`main.py`）

#### 1.1 图层结构兼容扩展（[`psd_layers.py`](../../psd_layers.py#L256-L280)）
- 在 `normalize_psd_layers()` 中透传并归一化以下可选字段（默认 `False`）：
  - `flipX: bool`、`flipY: bool`（支持图层工具栏水平/垂直镜像，保证前端 CSS 预览、服务端合并 PNG、PSD 导出三端视觉一致）。
- 新增纯函数 `composite_psd_image(width, height, layers, image_loader)`（或直接抽取/复用 [`psd_writer.py`](../../psd_writer.py#L54-L136) 中的 `_decode_layer_png` 与 `_merge_image`）：
  - 与 `psd_writer._merge_image` 的核心区别：**跳过 `visible == False` 的图层**，支持 `flipX` / `flipY`（`Image.FLIP_LEFT_RIGHT` / `Image.FLIP_TOP_BOTTOM`），按 `layers` 顺序从底向上 `alpha_composite` 到 `(width, height)` RGBA 画布。
  - 同时更新 `psd_writer._decode_layer_png` 支持可选 `flip_x` / `flip_y`，确保合并结果与导出 PSD 完全一致。

#### 1.2 保留源图名称用于标题展示（[`main.py`](../../main.py#L4890-L4903)、[`main.py`](../../main.py#L5199-L5204)）
- `CanvasPsdRequest` 增加可选 `source_name: str = ""`；`run_canvas_psd_task` 写入 `psd.source.name`；`finalize_bound_canvas_task` 中若存在源名称，生成 `<去扩展名源名>_图层` 作为 `node["title"]`（缺省兜底仍为 `"图层拆分"`）。

#### 1.3 新增「合并生成新图片」端点 `POST /api/canvas-psd-merge`（[`main.py`](../../main.py#L22971) 附近）
- 请求体：`CanvasPsdExportRequest`（`canvas_id`, `node_id`；前端先 flush `saveCanvas()` 再请求，与当前 `exportAndSavePsd` 一致）。
- 权限与墓碑校验：在 `CANVAS_LOCK` 中校验 `require_canvas_access(canvas, user, "editor")`，确认节点未在 `deleted_node_ids` 中且存在有效 `node.psd.layers`。
- 合成与落盘：在 `asyncio.to_thread()` 中读取可见图层本地 PNG（复用 `output_file_from_url` 白名单校验）→ 调用 `composite_psd_image` → 保存为 `/assets/output/psd_merged_<hash>.png`。
- 状态更新与广播：更新 `node.psd["mergedFile"] = {"url", "name", "width", "height", "sizeBytes", "mergedAt"}` 与 `node.psd["mergedDirty"] = False`，记录 `record_canvas_server_operation(canvas, "node_fields", node_id)` 并通过 `manager.broadcast_canvas_operation` 广播。

#### 1.4 导出端点升级：允许只读下载 PSD 与新增「导出全部图片（ZIP）」
- **改造 `POST /api/canvas-psd-export`（[`main.py`](../../main.py#L22971-L22990)）**：
  - 放开只读成员（`viewer`）下载 PSD：权限校验改为 `require_canvas_access(canvas, user, "viewer")`；
  - 若当前访问者为 `editor` 以上权限，保持生成文件并更新 `node.psd.exportedFile`（记录 `node_fields` 并广播）；
  - 若为 `viewer` 只读成员，仅在服务端内存/临时响应生成并流式返回 `.psd` 字节（不修改画布 JSON、不写入 `exportedFile`、不触发 `node_fields` 广播），严格守住只读权限边界。
- **新增 `POST /api/canvas-psd-export-images`（[`main.py`](../../main.py#L22971) 附近）**：
  - 权限校验：`require_authenticated(request)` + `require_canvas_access(canvas, user, "viewer")`（允许只读协作者打包导出所有图层图片，不改写画布 JSON）。
  - 打包逻辑：遍历 `node.psd.layers`，按叠放序生成安全文件名（如 `01_背景.png`、`02_浅棕色文字_WIN.png`，过滤非法路径字符并去重），在 `asyncio.to_thread()` 中用 `zipfile.ZipFile` 写入内存/临时文件并以 `application/zip` 响应返回下载。

---

### 模块二：共享图层交互引擎（[`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L13316-L13865)）

目前 `#psdEditModal` 里的 `psdStageWrap` 只实现了拖拽移动。为了**不在节点内舞台和全屏编辑弹窗写两套重复逻辑**，将图层交互抽取为共享控制器（例如 `bindPsdStageInteractions(containerEl, getNode, options)`）：

1. **双向选中**：点击舞台上的 `.psd-layer` 选中对应图层；点击空白底图或节点外区域取消选层；支持 `Delete` / `Backspace` 隐藏或移除非底图图层（带 `pushUndo()` 保护）。
2. **8 手柄缩放盒（Selection Box + 8 Handles）**：
   - 在选中图层上方渲染绝对定位的 `.psd-layer-selection-box`，包含 8 个控制点：`nw, n, ne, e, se, s, sw, w`。
   - 坐标换算：`scaleX = psdSize.width / stackRect.width`、`scaleY = psdSize.height / stackRect.height`（自动免疫画布全局 `zoom` 缩放影响）。
   - 角点拖动默认等比缩放（按原图层宽高比，按住 `Shift` 可切换自由/等比），边中点单轴拉伸；最小尺寸钳制为 `>= 4px`（原图像素）。
3. **平滑预览与精确提交**：
   - `pointerdown` 记录起始几何与 `origRect = {x, y, width, height}`；**`e.stopPropagation()`** 阻断节点拖拽和画布平移。
   - `pointermove` 仅更新选中层 `<img>` 与选框的百分比样式，不重渲染整棵节点树。
   - 首次产生有效位移/缩放时调用 `pushUndo()`；`pointerup` 后写回整型 `x, y, width, height`、标记 `node.psd.mergedDirty = true`，调用 `render()` + `scheduleSave()` 提交 `node_fields` 窄操作。
4. **全屏编辑弹窗对齐**：`#psdEditModal`（现在作为「全屏编辑」入口）直接复用同一套 8 手柄选框、缩略图列表与底层变换逻辑，并保留「原图对照」与「撤销」按钮。

---

### 模块三：画布 `smart-psd` 节点 UI 重构（参考图落地）

涉及文件：[`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L12061-L12137)、[`static/css/smart-canvas.css`](../../static/css/smart-canvas.css#L2469-L2527)、[`static/js/i18n/smart-canvas.js`](../../static/js/i18n/smart-canvas.js#L913-L951)。

为了不破坏 `.image-node` 自身主卡片尺寸计算（`layout.width × layout.height`）、连线端口 `--node-port-y` 和 `.node-resize-handle` 定位，采用与现有 `uploadResourceHeader` 一致的外挂几何策略——**主卡片盒恒等于合成图舞台尺寸，外标题栏、右侧图层抽屉、底部操作条均相对于主卡片绝对定位外挂**：

1. **顶部外置标题栏（`.psd-node-header`）**
   - 位于节点上方（替代或增强默认 `.node-role-label`）：左侧图层图标 + `{sourceName}_图层` 标题（支持双击重命名 `node.title`），右侧保留标签/说明小图标。
2. **主舞台右上角内嵌控制区（`.psd-stage-corner-tools`）**
   - 「全屏编辑」图标按钮（`maximize-2`）：打开 `#psdEditModal`。
   - 「图层面板」胶囊切换按钮（`layers` + `chevron-right`/`chevron-left`）：
     - **默认收起**，不默认挤占右侧画布空间；
     - 用户手动点击该按钮切换展开/收起；**点击展开时默认同时选中当前 `smart-psd` 节点**（更新 `selectedId = node.id`、`syncSelectionUi()`）；
     - **节点失焦（取消选中 / 点击空白处 / 切换到其他节点）时，抽屉自动收起**并清除该节点的局部选中层选框。
3. **选中图层浮动工具栏（`.psd-layer-toolbar`）**
   - 仅当画布内该节点有选中图层时显示（定位在选区附近或舞台中下部悬浮胶囊）：
     - 显隐切换（`eye` / `eye-off`）
     - 层级上移 / 下移（`arrow-up` / `arrow-down`）
     - 水平翻转 / 垂直翻转（`flip-horizontal-2` / `flip-vertical-2`）
     - 复位当前图层位置尺寸（`rotate-ccw`）
     - `全屏编辑`（图标 + 文案）
     - 删除/隐藏当前图层（`trash-2`）
     - 下载（`download`，打开「导出全部图片 / 导出为 PSD」菜单）
4. **右侧附属图层抽屉（`.psd-node-drawer`）**
   - 紧贴节点右侧边缘（`left: calc(100% + 12px); top: 0; height: 100%`），深色半透明面板（与参考图一致），内部滚动：
     - 头部：`图层 {layers.length}`
     - 图层行（自顶向下倒序渲染）：透明棋盘底缩略图（`36×36`）+ 图层名称（单行省略，双击行内改名）+ 右侧眼睛显隐按钮；支持行点击选层、拖拽或快捷键调序。
   - **端口冲突处理**：当右侧抽屉展开时，主卡片右侧 `port-out` 可自动偏移至抽屉外侧或悬浮在抽屉右缘，避免连线与抽屉重叠遮挡。
5. **底部悬浮操作条（`.psd-node-bottom-bar`）**
   - 位于节点正下方外侧（仅在选中该节点或节点已有拆分结果且处于活动状态时常驻/悬浮显示）：
     - 左侧提示胶囊：`调整图层位置或尺寸，合并生成新图片（不消耗积分）`
     - `下载` 按钮（弹出下载菜单：`导出全部图片` / `导出为 PSD`）
     - `合并` 主按钮（高亮白底黑字 CTA，点击触发合并出图）
   - 交互安全：所有外挂栏、抽屉、工具栏均阻止 `mousedown` / `wheel` 冒泡到画布容器，避免滚轮误缩放画布或拖动误平移节点。

---

### 模块四：输出端点与工作流图连线打通

1. **解除 `smart-psd` 下游连线限制**（[`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L17448-L17449)）
   - 将 `if(isSmartPsdNode(sourceNode)) return false;` 改为允许连向下游生图、视频、循环等节点（与 `isSmartImageNode` 一致，禁止连回自身或无效目标）。
   - 同时检查 `portConnectionCandidateTypes()`（`port-out` 点击快捷菜单），让用户可以从 `smart-psd` 右侧端口拉线新建下游节点。
2. **`合并` 按钮的画布输出行为**
   - 用户点击底部 `合并` 后：
     1. 若存在未落盘的图层改动，先 `await saveCanvas()`；
     2. 调用 `POST /api/canvas-psd-merge` 生成合成 PNG 并写入 `node.psd.mergedFile`；
     3. **每次点击都在右侧新建一个独立的标准图片节点**（偏移错落排布避免完全重叠，自动建立从 `smart-psd` 到新节点的 `port-out` 连线，并选中新生成的图片节点），同时弹出 Toast 提示「已合并生成新图片」。
3. **直接连线传递语义（`outputImagesForNode`）**（[`static/js/smart-canvas.js`](../../static/js/smart-canvas.js#L24328-L24341)）
   - 当前 `outputImagesForNode` 对 `smart-psd` 会回落到 `node.images`（把全部 20+ 个单独图层都传给下游模型，不符合预期）。
   - 改为针对 `isSmartPsdNode(node)`：
     - 优先返回未过期的 `node.psd.mergedFile`（`!node.psd.mergedDirty`）；
     - 若图层被修改过或尚未合并，在发起下游生成前的准备阶段（参考 `C+` 复合层传递思路）自动调用一次 `/api/canvas-psd-merge`，确保下游永远拿到“当前画布所见即所得”的合成整图；如果 `mergedFile` 不存在且处于同步预览读取（如缩略图列表）时，暂时回退 `psd.source` 预览而不抛出异常。

---

## 4. 分阶段实施顺序

1. **Phase 1：后端能力补齐**
   - 在 `psd_layers.py` / `psd_writer.py` 实现支持 `visible` 与 `flipX/flipY` 的 `composite_psd_image`。
   - 在 `main.py` 新增 `POST /api/canvas-psd-merge` 与 `POST /api/canvas-psd-export-images`，升级 `POST /api/canvas-psd-export` 支持只读成员流式下载 PSD，并完善源名称标题透传与权限/墓碑校验。
   - 补充离线单元测试（合并合成像素、隐藏层剔除、翻转、ZIP 打包内容与只读/编辑权限检查）。
2. **Phase 2：共享图层交互控制器 + 8 手柄缩放**
   - 在 `smart-canvas.js` 提取通用的阶段拖拽/8 手柄缩放/选区工具条逻辑，先接入并验证 `#psdEditModal`，确认 `zoom` 换算、`pushUndo`、`node_fields` 同步及 PSD 导出像素对齐。
3. **Phase 3：画布内 `smart-psd` 节点 UI 重构**
   - 重构 `smartPsdBodyHtml()` 与对应 CSS，落地：外置标题栏、舞台角标、内嵌选区与浮动工具栏、右侧可折叠缩略图抽屉（默认收起、展开选中、失焦收起）、底部「下载 / 合并」操作条与下载二级菜单。
   - 补齐 `static/js/i18n/smart-canvas.js` 中英文词条，验证亮/暗主题与画布缩放/拖拽事件隔离。
4. **Phase 4：输出端点与下游连线打通 + 回归验证**
   - 开放 `smart-psd` 下游连线、`合并` 每次新建输出节点、`outputImagesForNode` 合成传递。
   - 进行语法检查、单元测试、双标签页协同同步测试、只读/编辑权限测试及浏览器端到端验证。

---

## 5. 测试与验收清单

- **后端测试**：
  - `.\python\python.exe -m unittest tests/test_psd_layers.py tests/test_psd_writer.py tests/test_canvas_psd_task.py` 全部通过，并新增合并 PNG 与 ZIP 导出、只读 PSD 下载测试。
  - 语法检查：`.\python\python.exe -c "import ast, pathlib; ast.parse(pathlib.Path('main.py').read_text(encoding='utf-8')); print('OK')"`。
  - 验证合并、ZIP 导出与 PSD 导出 **不写用量事件、不扣费**。
- **前端与交互验收**：
  - 拆分完成后节点呈现参考图样式：外标题栏、主图 + 右上角控制、底部操作条；右侧 `图层 N` 抽屉默认收起，手动点击切换展开时自动选中该节点，失焦或切选其他节点后自动收起。
  - 画布任意缩放比例下，点击图层出现 8 手柄选框，拖拽位移与四角/四边缩放跟手，松手后撤销（Ctrl+Z）精确恢复。
  - 「下载 → 导出全部图片」下载完整图层 ZIP；「下载 → 导出为 PSD」在 Photoshop 中图层位置、尺寸、顺序与显隐与画布所见一致。
  - 每次点击「合并」均在右侧新建一个独立标准图片节点并建立连线，可继续连线给下游生图/抠图/放大；直接从 `smart-psd` `port-out` 连线到生图节点也能拿到最新合成结果。
  - 双标签页打开同一画布：A 拖动/隐藏图层后 B 实时更新；B 在只读权限下无法保存图层修改或触发合并写入，但可正常预览、导出全部图片（ZIP）及下载 PSD（不回写画布节点）。

---

## 6. 已确认的设计决策

1. **点击「合并」后的输出行为**：每次点击均在 `smart-psd` 右侧新建一个独立的标准图片节点并建立连线，不复用覆盖旧输出节点。
2. **右侧图层抽屉显隐策略**：默认收起；点击右上角 `图层 >` 手动切换展开，展开时同步选中当前 `smart-psd` 节点；节点失焦时自动收起。
3. **只读（`viewer`）成员导出 PSD 权限**：允许只读成员下载 PSD（只读流式/临时导出，不写回 `node.psd.exportedFile` 或修改画布状态）。

## 2026-12-05 视觉返工（节点内分层输出面板 v3）

首版交付后按真实截图返工。三个结构性问题、两个样式陷阱，都值得记住：

1. 抽屉从 `position:absolute` 覆盖画布改成 `.psd-main` 里的流式兄弟节点，画布不再被挤到一边、也不再多出大片深色空带；抽屉底部那排与节点底栏完全重复的按钮删除，命令统一收敛到底栏（ZIP / PSD / 合并）。
2. 节点盒高改为「按画布实际可用宽度反推」：`inner = width - pad*2 - (drawer ? drawerW + gap : 0)`、`height = round(inner * srcH / srcW) + head + bar + gaps`。之前按盒宽算高，抽屉一展开画布就上下各留约 54px 棋盘空带。
3. 抽屉缩略图按图层自身包围盒裁切（外层用 `aspect-ratio`，`img` 用百分比负偏移），修掉「整图 cover 后透明图层缩略图全黑」。
4. 样式陷阱 A：`lucide.createIcons()` 会把 `<i data-lucide>` 换成 `<svg>`，只给 `i` 写尺寸不生效，svg 保留 24px 默认尺寸把按钮文字盖成灰糊一团。凡是放 lucide 图标的容器都要 `i, svg` 双写尺寸。
5. 样式陷阱 B：`<button>` 背景写成 `transparent` 或半透明时，Chrome 判定「没有自定义外壳」，继续用原生 appearance 画浅灰立体按钮——标题栏图标、抽屉眼睛、底栏 ZIP/PSD/合并 会集体变成灰方块。自定义按钮必须显式 `appearance:none`。

验收方式：把 `static/css/smart-canvas.css` 内联进一次性 HTML（`file://` 下 `<link>` 的样式表会因跨域读不到 `cssRules`，且 headless 复用 profile 会命中过期缓存，容易得到「同一文件两次不同结果」的假象），用 PIL 造 1280x720 底图加 5 张透明图层，按真实几何手算 contain 尺寸，Chrome headless 2x 截图逐版比对。产物只作临时文件，不入库。

## 2026-12-14 视觉返工（作品浮出画布 v4）

用户再次用参考截图对比 v3：v3 仍是一整块深色卡片（顶栏 + 内嵌抽屉 + 底栏三层灰），作品缩在卡片里。按参考图重做为「作品直接浮在画布上」：

1. **节点盒只装内容，不再画卡片**：`node.w` 改为「作品宽度」，盒高 = 作品高（按 `psd.size` 宽高比换算）+ `PSD_GAP(10)` + `PSD_BAR_H(40)`。右侧抽屉是独立玻璃面板（232 宽），展开时**在作品右侧额外加一列**，作品本身不变窄（v3 是抽屉挤占作品宽度）。CSS 常量与 JS 的 `PSD_GAP/PSD_BAR_H/PSD_DRAWER_W` 必须同步。
2. **标题与操作外挂**：`.psd-node-title` 在节点上方（`top:-31px`，同时充当拖动把手，作品区域留给图层手势）；放大编辑/图层开关收进右上角 `.psd-node-tools` 胶囊（`top:-38px`）。`.node-body` 因此改为 `overflow:visible`。
3. **抽屉行重做**：行高 40、30px 缩略图带透明棋盘格、名称 12px、圆形选中框手柄；缩略图改为「按包围盒图片直接 `object-fit:cover`」——v3 按整张画布反算百分比偏移，而服务端每层给的是自身包围盒尺寸（`psd_layers.py` 顶部实测），所以透明层会缩成空白/错位。调序按钮默认 `width:0`，悬停才让出 52px，否则 232px 抽屉里的图层名只剩四五个字。
4. **底部悬浮胶囊**：提示 + 「下载」二级菜单（导出全部图片 / 导出为 PSD）+ 白色「合并」主按钮，替代 v3 平铺的 ZIP/PSD/合并三个小按钮。菜单用 `:hover` / `:focus-within` 打开，隐藏延迟 0.25s 让鼠标穿过按钮与菜单间 10px 缝隙；列表滚动位置记在 `psdDrawerScroll`（重渲染后恢复）。
5. **层叠陷阱 C**：节点内浮层（下载菜单/操作条）必须显式 `z-index`（`.psd-bar` 40、`.psd-menu` 41）。图层图片的内联 `z-index:1..n` 会从 `.psd-canvas` 逃逸到节点层叠上下文参与排序，不抬升时菜单会被作品图片盖住（离线预览页复现过一次）。
