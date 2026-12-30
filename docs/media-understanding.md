# 动图与短视频理解设计文档

本文档说明 `nota-bot` 对动图（GIF / APNG / 动态 WebP）与短视频（MP4 / MOV / WebM 等）的统一处理管道、设计原则、关键参数、安全边界与后续演进方向。

---

## 1. 设计原则

- **单附件单分镜，控制图片数与 Token**：QQ 群聊单批最多可附带 6 张图片，若将动图或视频直接拆成大量散图发送，极易触碰接口上限。初看统一拼成有序分镜 PNG，保留完整时序同时维持紧凑体积。
- **主会话只追加纯文本、保前缀缓存**：主会话（`PiBridge`）通过无状态识图前置将静态图、分镜图以及二次高清查帧转为纯文本摘要后再进入主会话；后台 `ClaudeBridge`（`Read` 工具）直接读取归一化后的分镜 PNG 原图。
- **输出确定性，复用识图缓存**：`ffmpeg` 分镜输出字节完全确定性，配合提示词哈希隔离的 SHA-256 `visionCache`（`src/pi-bridge.ts`），重复动图或短视频可直接命中缓存，且静态图 / 动图分镜 / 视频分镜 / 高清查帧互不冲突。
- **显式边界，不静默降级**：体积超限（`50MB`）、时长超限（`180s`）抛出 `VideoLimitError` 并向用户返回明确中文原因；格式错误或缺少 `ffmpeg`/`ffprobe` 直接抛错，不静默吞掉或降级为残缺行为。
- **会话隔离与最小暴露**：短期缓存的原视频按 `sessionId` 隔离访问权限；对外提示词与工具返回值只暴露不透明的 `videoId`，不泄露本机目录路径。

---

## 2. 端到端数据流

```text
QQ / 钉钉 通道消息（含直接发送与引用回复）
  │
  ├─ 统一入站编排 ──► ingestInboundMedia / fetchAndNormalizeVideo (src/media/ingest.ts)
  │                    ├─ 图片 / 动图 ──► saveNormalizedImage (src/media/image.ts)
  │                    │                    ├─ 静态 JPEG / PNG：直接落盘
  │                    │                    ├─ 单帧 GIF / WebP / APNG / BMP：转为单帧 PNG
  │                    │                    └─ 多帧动图：均匀抽帧 + 白底透明合成 + 自适应网格分镜 PNG
  │                    │                         文件名标签：-storyboard-{cols}x{rows}-{frames}f.png
  │                    │
  │                    ├─ 短视频 ───────► saveNormalizedVideo (src/media/video.ts)
  │                    │                    ├─ 容器探测与 50MB / 180s 限流校验（VideoLimitError）
  │                    │                    ├─ ffprobe 读取时长、宽高、旋转角（90°/270° 自动交换宽高）与软字幕轨
  │                    │                    ├─ 智能选帧：> 6s 做 4fps 场景检测 + 32×32 灰度去重（≤ 6s 均匀抽帧）
  │                    │                    ├─ 快速 seek 渲染 1–3 张分镜 PNG
  │                    │                    │    文件名标签：-vstoryboard-{cols}x{rows}-{frames}f-{start}s-{end}s.png
  │                    │                    ├─ 可选提取内嵌软字幕（src/media/subtitle.ts，上限 4000 字）
  │                    │                    └─ 原视频按 SHA-256 写入 VideoCache（24h / 30 个 LRU / 会话隔离）
  │                    │
  │                    └─ 汇总 [视频元信息] / [视频内嵌字幕] 与幂等 cleanup()（中途失败自动回滚清理）
                            │
                            ▼
主会话识图（PiBridge.describeImages）& 后台代码助手（TaskAgent 保留后缀 + ClaudeBridge 标注时间段）
  └─ 媒体语义提示词统一来自 src/media/prompts.ts
                            │
                            ▼（当分镜小字看不清或用户追问某时间点细节）
MCP 工具 view_video_frames (src/media/tools.ts)
  └─ 校验 sessionId → extractVideoZoomFrames (1–4 张独立 ≤ 1280px 高清单帧)
     → 无状态聚焦识图（PiBridge.describeImages + buildZoomVisionPrompt）→ 返回纯文本 → 立即删除临时单帧
```

---

## 3. 核心模块与规格

媒体能力已收敛为独立领域模块 `src/media/`，按依赖方向从底向上分层：

```text
src/media/
├── types.ts        # 轻协议（零 ffmpeg 依赖）：MEDIA_DIR、StoryboardInfo、parse/formatStoryboardTag、
│                   # formatClockTime、planStoryboardLayout、VideoLimitError 等
├── ffmpeg.ts       # 共享的 ffprobe 路径解析与带超时子进程执行封装
├── subtitle.ts     # 内嵌软字幕提取与 SRT 时间戳压缩（上限 4000 字）
├── image.ts        # 图片魔数探测与动图自适应分镜归一化
├── video.ts        # 视频探测、智能选帧、分镜渲染与高清查帧
├── cache.ts        # VideoCache（会话隔离 + 24h / 30 条 LRU）
├── ingest.ts       # 统一 fetch 限流、批量入站归一化、元信息/字幕块拼装与幂等清理
├── prompts.ts      # 媒体语义提示词（VIDEO_TOOLS_PROMPT、分镜识图与标注、高清查帧提示词）
├── tools.ts        # view_video_frames MCP 工具定义（保持 VideoVisionFn 依赖倒置）
└── index.ts        # 对外统一出口
```

### 3.1 动图分镜归一化（[src/media/image.ts](../src/media/image.ts)）

- **格式探测**：`detectImageFormat` 通过魔数识别 JPEG、PNG、APNG（扫描 `IDAT` 前的 `acTL` 块）、GIF（`GIF87a`/`GIF89a`）、WebP、BMP。
- **自适应网格规划**（`planStoryboardLayout`）：
  - `2–4` 帧：全保留（`2×1` / `1×2`、`3×1` / `1×3`、`2×2`）
  - `5–6` 帧：全保留（竖屏/方图 `3×2`，横屏 `2×3`）
  - `≥ 7` 帧：竖屏（`ratio < 0.8`）最多 `8` 帧 `4×2`；横屏（`ratio > 1.25`）最多 `8` 帧 `2×4`；方图最多 `9` 帧 `3×3`
  - 复合图最长边限制在 `1920px`，格距与外边距 `6px`（浅灰 `0xD1D5DB`），且**不放大原图**。
- **透明通道处理**：多帧先合成到白色背景再执行 `tile`，避免黑字透明表情包变黑底难以辨认。
- **文件名元数据**：`-storyboard-{cols}x{rows}-{frames}f.png`，通过 `parseStoryboardInfo` 解析，供下游识别。

### 3.2 短视频智能选帧与软字幕（[src/media/video.ts](../src/media/video.ts)、[src/media/subtitle.ts](../src/media/subtitle.ts)）

- **支持格式**：MP4、MOV、WebM、MKV、AVI、FLV（`detectVideoFormat`）。
- **硬性上限**：
  - 单视频体积 ≤ **`50MB`**（通道下载前先校验 `Content-Length`，避免大文件吃满内存）
  - 单视频时长 ≤ **`180s`**（3 分钟）
  - 每批最多处理 **`2`** 个视频（去重）
- **手机竖屏旋转修正**：读取 `videoStream.tags.rotate` 与 `side_data_list[].rotation`，`90° / 270°` 时自动交换宽高，避免竖屏录屏被误判为横屏或压扁。
- **智能选帧（时长 > `6s` 启用）**：
  1. **低清降帧场景检测**（`detectSceneChanges`）：`fps=4,scale=320:-2,select='gt(scene,0.18)',showinfo`，捕捉瞬时弹窗与页面切换。
  2. **候选点融合**（`selectCandidateTimestamps`）：合并首尾帧、均匀保底点与场景切换点，间距 `< 0.8s` 合并（保留首尾并优先保留场景点），候选池上限 `32`。
  3. **批量灰度缩略图去重**（`extractGrayThumbnails` + `deduplicateAndCapCandidates`）：单次 `ffmpeg` 以 `-fps_mode passthrough` 输出 `32×32` 灰度原始像素，相邻保留帧平均像素差 `< 5.0` 视为静止重复帧剔除；全程静止视频保留首尾 `2` 帧。
  4. **均衡分片建图**（`buildVideoSegmentsFromTimestamps`）：按留存帧数均衡拆为 `1–3` 张分镜图（`≤ 30s` 1 张、`≤ 90s` 2 张、`≤ 180s` 3 张），每张使用多输入 `-ss` 快速 seek + `concat` + `tile` 渲染。
- **极短视频（`≤ 6s`）**：跳过场景扫描，直接调用 `planVideoStoryboards` 均匀抽帧。
- **内嵌软字幕**：探测到文本字幕轨（`srt` / `subrip` / `ass` / `ssa` / `mov_text` / `webvtt` / `text`）时用 `ffmpeg -map 0:s:0 -f srt -` 提取，经 `parseSrtToCompactText` 去标签、去连续重复、压缩到 `4000` 字以内，以 `[视频内嵌字幕]` 块前置注入提示词。

### 3.3 短期缓存与二次高清查帧

- **会话隔离缓存**（[src/media/cache.ts](../src/media/cache.ts)）：
  - 默认目录：`join(MEDIA_DIR, "video-cache")`；索引持久化于 `index.json`。
  - 以原视频 SHA-256 前 12 位作为 `videoId`（跨会话同视频复用磁盘文件，但 `sessionIds` 列表严格隔离访问权）。
  - 默认 TTL **`24 小时`**、容量上限 **`30` 个**（按最近访问 LRU 淘汰并同步删除原文件）。
- **高清截帧**（`extractVideoZoomFrames`）：根据 `startSec` / `endSec`（按视频时长安全钳位）与 `count`（`1–4`，默认 `2`）截取独立 PNG 单帧，最长边 `≤ 1280px`、不放大、不拼宫格。
- **MCP 工具**（[src/media/tools.ts](../src/media/tools.ts)）：
  - 注册于现有 `HostToolServer`（`scopes: ["chat"]`），无需新增独立 MCP 服务。
  - 通道下载带缓存的视频后向提示词前置 `[视频元信息（如需放大看某时间段细节，可调用 view_video_frames）]\n- videoId=..., 时长 mm:ss`。
  - 调用 `view_video_frames` 时省略 `videoId` 默认取当前会话最近一次缓存的视频；识图结果返回后在 `finally` 中立即清理临时单帧 PNG。

### 3.4 识图与后台 Agent 感知

- **`PiBridge`**（[src/pi-bridge.ts](../src/pi-bridge.ts)）：
  - 调用 `buildVisionPrompt`（[src/media/prompts.ts](../src/media/prompts.ts)）按分镜标签自动追加阅读顺序（从左到右、从上到下）与时间段说明；
  - 公开 `describeImages(images, { signal?, prompt? })` 供 `view_video_frames` 复用，自定义 `prompt` 单独计算哈希隔离缓存。
- **`TaskAgent`**（[src/task-agent.ts](../src/task-agent.ts)）：暂存图片副本时保留 `-storyboard-...` 与 `-vstoryboard-...` 后缀，确保主回合清理临时文件后后台异步任务仍能识别分镜元信息。
- **`ClaudeBridge`**（[src/claude-bridge.ts](../src/claude-bridge.ts)）：调用 `formatStoryboardImageItem`（[src/media/prompts.ts](../src/media/prompts.ts)）在图片列表中内联标注动图/视频分镜的行列、帧数、时间段与阅读顺序。

---

## 4. 通道接入规则

两条通道均复用 [src/media/ingest.ts](../src/media/ingest.ts) 中的 `fetchAndNormalizeVideo`、`ingestInboundMedia` 与 `getMediaUserErrorMessage` 统一完成下载前 `Content-Length` 限流校验、`[视频元信息]` / `[视频内嵌字幕]` 拼装、错误提示映射以及幂等临时文件清理（中途失败自动回滚清理）。

| 通道 | 入口文件 | 动图支持 | 视频支持 | 限制与保护 |
| :--- | :--- | :--- | :--- | :--- |
| **钉钉** | [dingtalk-parser.ts](../src/dingtalk-parser.ts)、[dingtalk-api.ts](../src/dingtalk-api.ts)、[dingtalk.ts](../src/dingtalk.ts) | `picture` / `richText` / 引用图片 | `msgtype: "video"`、视频扩展名 `file`、引用回复视频 | 每批最多 `2` 个视频，下载前校验 `Content-Length ≤ 50MB` |
| **QQ** | [qq-parser.ts](../src/channels/qq-parser.ts)、[qq.ts](../src/channels/qq.ts) | 当前与引用图片、群聊背景图片 | 当前与引用 `video/*` 或视频扩展名附件 | 每批最多 `2` 个视频；**不**将群聊旁听背景里的视频写入 `GroupContextBuffer`，避免误下载无关视频 |

---

## 5. 运行依赖与后续可扩展方向

- **外部依赖**：运行环境需安装 `ffmpeg` 与 `ffprobe`（位于 `PATH` 或与 `ffmpeg` 同目录）。
- **当前明确未做（按需演进）**：
  - **ASR 语音转文字**：无内嵌字幕的口播/讲解视频暂不包含音频转写（待有可用 ASR 接口后，抽取音轨生成时间轴字幕并复用现有 `[视频内嵌字幕]` 注入机制即可）。
  - **> 3 分钟长视频异步化**：若未来需要支持 10 分钟以上长视频，可参照 `TaskAgent` 改为后台异步处理后回流主会话推送。
  - **第三方视频外链解析**：当前仅处理直接发送或引用的视频文件，不支持自动拉取 B 站/抖音等分享链接。
