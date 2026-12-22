# 画布性能隔离测量工具（V3 P0）

只用于本机排障与性能对照：**不读取真实画布、不使用真实凭据、不调用任何上游或付费接口、不碰运行中的正式服务**。它只在 127.0.0.1 上起一份从 `git archive HEAD` 抽出的源码副本，用合成素材和独立浏览器配置测量。

## 组成

| 文件 | 作用 |
|---|---|
| `generate_synthetic.py` | 生成合成素材：1920×1080 PNG 粘贴图、800 张 640×400 JPG、300 节点/800 图片引用的大板模板 |
| `isolated_server.py` | 抽取 HEAD 源码到工作目录，起随机端口的回环服务，建四张合成画布并写状态文件 |
| `cdp.mjs` | 无依赖 CDP 客户端（Node 内置 WebSocket） |
| `measure.mjs` | 场景测量：粘贴（冷/暖 × 空板/大板）与单图下载，含 `Page.startScreencast` 带时间戳画面序列 |
| `analyze_frames.py` | 用 PIL 离线分析画面序列：节点首帧、可辨识新图首帧 |

工作目录默认 `.tmp/canvas-perf/`（已在 `.gitignore`），含源码副本、合成素材、临时浏览器配置、截图与结果。**不要提交工作目录内容**。

## 用法

```powershell
# 1) 生成合成素材（幂等，已存在则跳过）
.\python\python.exe -B tools\canvas-perf\generate_synthetic.py --workdir .tmp\canvas-perf

# 2) 起隔离服务（写 workdir\server_state.json，含仅本机使用的随机会话）
.\python\python.exe -B tools\canvas-perf\isolated_server.py --workdir .tmp\canvas-perf

# 3) 测量。E1_N 每组样本数，E1_GROUPS 逗号分隔
$env:PERF_N='5'; $env:PERF_GROUPS='fresh/paste/empty,warm/paste/empty,fresh/paste/large,warm/paste/large,fresh/download/download_empty,warm/download/download_empty,fresh/download/download_large,warm/download/download_large'
node tools\canvas-perf\measure.mjs --workdir .tmp\canvas-perf --tag p0-baseline

# 4) 帧分析并合并结果
.\python\python.exe -B tools\canvas-perf\analyze_frames.py --workdir .tmp\canvas-perf --tag p0-baseline
```

测量结果在 `workdir\results\<tag>.json`，画面序列在 `workdir\frames\<trialId>\`，截图在 `workdir\results\`。

## 测量口径与已知近似

- **起算点**：页面内派发的合成 `ClipboardEvent('paste')`（带与源文件同字节的 `File`）。**这不是物理 Ctrl+V，也不读系统剪贴板。**
- **节点首帧 / 图片首帧（DOM 口径）**：`requestAnimationFrame` 里第一次观察到新节点在 DOM、以及 `.node-img` 已 `complete` 且边界非零的那一帧。它是“该帧回调开始时”的时间，**不等于该帧已合成上屏**，最多偏一帧。
- **画面口径**：`Page.startScreencast` 的逐帧 JPEG 与 `metadata.timestamp`（CDP 单调时钟）。用任一带 `wallTime` 的网络事件求 `wallTime - timestamp` 偏移，再换算成相对粘贴起点的毫秒。分析脚本在节点区域比较前后帧，给出“最后无节点帧 / 首个有节点帧 / 首个可辨识新图帧”。**帧会丢**：脚本记录帧间隔，间隔过大时该次标 `frameGapRisk`，只作区间证据。
- **截图开销**：`startScreencast` 本身可能加负载。用 `--noscreencast` 跑同场景对照可量化（P0 校准项）。
- **下载首字节**：Chrome 把下载交给浏览器进程，页面 Network 域通常看不到该请求；本工具只拿到 `Browser.downloadWillBegin` / `downloadProgress`。**因此“点击→首个含字节”是进度通知口径，不是网络首字节**，P3 需另加回环代理观测。
- **服务端耗时**：本工具不埋点业务代码，只报浏览器侧区间。
- 缓存分组：`fresh` 每次新临时浏览器配置；`warm` 同一配置先预热到全部图片与预览空闲。服务端预览缓存会跨试次累积，首次启动后需先跑一轮预热。

## 安全边界

- 服务只绑定 `127.0.0.1` 的随机端口，浏览器加 `--host-resolver-rules` 阻断非本机解析。
- 管理员口令每次随机生成，只经环境变量传给子进程；`server_state.json` 含本机会话令牌，**不要打印、提交或外传**。
- 一切素材由脚本合成，画布由脚本创建；不复制 `data/`、`assets/`、`output/` 内的真实内容。
- 用完停止自身记录的 PID；不要终止正式服务进程。
