# 小红书直播录制工具：小红书直播怎么录制 / 怎么下载视频和弹幕

English README: [README.en.md](README.en.md)

搜索关键词：小红书直播录制、小红书直播下载、小红书直播回放下载、小红书直播录像、小红书直播视频保存、小红书直播视频下载、小红书直播弹幕、小红书直播评论、小红书直播评论导出、小红书直播弹幕下载、小红书直播工具、小红书直播录制工具、小红书直播下载工具、小红书直播保存工具、小红书直播提取、小红书直播 FLV、小红书直播流下载、小红书直播自动录制、小红书直播录音、小红书直播解说录制、小红书直播回放保存、小红书直播教学、小红书直播录屏、XHS live recorder、Xiaohongshu live recorder、Xiaohongshu live downloader、小红书 live 录制、小红书直播评论保存、小红书直播数据、小红书直播分析、小红书直播跟播、小红书直播提醒、小红书直播间录制、小红书直播视频提取、小红书直播无水印下载、小红书直播高清下载、小红书直播 1080P 下载、小红书直播高帧率录制。

`小红书直播录制工具 / XHS Live Recorder (Browser Extension)` 是一个 Chrome 浏览器扩展，在已打开的小红书直播间页面上直接录制直播：自动捕获**真实 FLV 视频流**（自动切换到最高画质）和**真实弹幕评论**，停止后导出为本地文件夹。

它录制的是**真实网络流和真实弹幕**，不是录屏：视频流与播放器同源、弹幕来自直播间 WebSocket 评论通道，主播开播时可持续录制（实测 FLV 流稳定 1 小时以上），音画与直播间完全一致。

重要提示：本工具仅用于您有权录制的内容。请遵守平台规则与主播意愿，不要用本工具录制付费内容、侵权内容或用于商业再利用。

## 功能

- 录制小红书直播真实 FLV 视频流（与播放器同源，非录屏）
- 录制直播间真实弹幕评论（昵称 + 时间 + 内容，来自评论通道）
- 每次开始录制自动切换到**最高画质档**（1080P 高帧率 > 蓝光 > 高清，实测高帧率档码率高 31%）
- 页面暂停播放不影响后台下载（扩展在后台直连拉流）
- 停止后按 `输出目录/时间戳_房间号/` 生成文件夹，内含：
  - `video.flv` — 完整直播视频流
  - `comments.ass` — PotPlayer 弹幕（右往左滚动）
  - `comments.srt` — 普通字幕（PotPlayer/播放器加载）
  - `comments.jsonl` — 结构化评论数据（昵称/时间/内容）
- 输出目录可选、可持久化，导出失败显示明确原因（未选目录/授权失败/无数据）

## 安装（加载哪个文件夹，看这里）

本仓库的扩展源码在 **`extension/` 文件夹**里，加载时选择它，不要选仓库根目录。

1. 打开 Chrome，地址栏输入 `chrome://extensions/` 回车
2. 右上角打开**「开发者模式」**开关
3. 点击**「加载已解压的扩展程序」**
4. 在文件选择框中选择本仓库的 **`extension` 文件夹**（里面有 `manifest.json` 的那个），点选择/确定
5. 扩展出现在列表中即安装成功，点击工具栏拼图图标把「小红书直播录制工具」固定到工具栏

> 注意：扩展与网页共用同一直播间时，若重新加载了扩展（`chrome://extensions` 页面的刷新按钮），已打开的小红书直播间页面需要**刷新一次**才能生效（Chrome 注入机制）。

## 使用

1. 打开任意小红书直播间页面（主播**正在直播**时）
2. 点击扩展图标打开控制面板
3. 点「选择」选一个输出目录（不选则回退为浏览器下载）
4. 点「开始录制」→ 面板显示录制中、数据量与评论数持续增长
5. 点「停止并导出」→ 第一次会弹出「是否允许访问文件夹」授权框，**点允许**
6. 完成后到输出目录检查 `时间戳_房间号/` 下的 4 个文件

### PotPlayer 加载弹幕

用 PotPlayer 打开 `video.flv`，把 `comments.ass` 拖进播放器窗口即可（两者同目录同名放置可自动加载）。

## About

一句话简介（复制到 GitHub 仓库 About 栏）：

```text
小红书直播录制工具：Chrome 扩展一键录制小红书直播 FLV 视频流与真实弹幕评论，自动切最高画质，导出 video.flv + comments.ass/srt/jsonl。Xiaohongshu live recorder Chrome extension.
```

推荐 Topics：

```text
xiaohongshu
xiaohongshu-live
live-recorder
live-stream-downloader
chinese-live-streaming
chrome-extension
flv
danmaku
danmaku-downloader
browser-extension
livestream-recorder
```

## 为什么不推荐录屏

- 录屏受系统编码与窗口遮挡影响，画质/帧率损失大，一录就是一整个屏幕
- 本工具直接录制 CDN 上的真实 FLV 流 + 真实弹幕数据，画质与直播间一致、文件是标准格式（FLV/ASS/SRT），后期处理方便

## 目录结构

```text
xhs-live-recorder-extension/
├── extension/                ← Chrome 扩展（加载这个文件夹）
│   ├── manifest.json
│   ├── content_main.js       ← 页面采集：hook FLV URL + 弹幕评论解析
│   ├── content.js            ← 数据转发（零 UI）
│   ├── background.js         ← 后台：FLV 直连拉流 + 数据仓库 + 状态
│   ├── popup.html / popup.js ← 控制面板（开始/停止/选目录/导出）
│   └── icons/
├── specs/                    ← 迭代设计文档（v3.2 / v3.5 / v3.6）
└── README.md
```

## 常见问题

- **主播没在直播**：无 FLV 请求、无评论，数据量为 0 属正常；开播后自动捕获。
- **FLV 地址显示但没数据**：主播下播或流已断时 URL 立即失效（带签名有时效性）；开播中则稳定。
- **评论能录、视频没录**（老版本 bug，v3.2 起已修复）：二进制流曾因消息序列化损坏，现已改为后台直连写库。
- **导出提示授权**：File System Access API 要求授权范围是「整个目录子树」，一次授权即可建子文件夹 + 写全部文件；拒绝后重新点「选择」再试。
- **录制时浏览器占用**：录制期间请保持直播间标签页打开；后台下载不依赖页面播放（页面可暂停）。

## 开发与版本

- 迭代记录见 `specs/`（每版独立 spec：根因 → 方案 → 实施 → 验收）。
- 核心机制：`document_start` 全框架注入 hook FLV URL 与弹窗 WebSocket → background 直连 fetch 写 IndexedDB（二进制不走消息通道）→ popup 停止时读库 + File System Access 写盘（规避 Service Worker 无用户手势权限问题）。