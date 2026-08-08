// xhs-live-recorder - background.js (MV3 service worker)
// 唯一状态源 + 数据仓库：接收 content 转发来的 FLV chunk / 评论，存 IndexedDB；
// 与 popup 双向通信（状态查询 / 启停命令）；停止时组装导出文件。
(() => {
  'use strict';

  const NS = 'xhs-live-recorder';
  const BG = 'xhs-live-recorder-bg';

  // ---------- IndexedDB ----------
  const DB_NAME = 'xhs-live-recorder-bg';
  const DB_VERSION = 3;   // v3.2：统一 schema（popup 与 background 同 DB，版本必须一致且完整）
  const STORE_CHUNKS = 'chunks';
  const STORE_COMMENTS = 'comments';
  const STORE_SESSION = 'session';
  const STORE_DIR = 'output-dir';

  let dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(STORE_CHUNKS)) {
          const s = d.createObjectStore(STORE_CHUNKS, { keyPath: 'key' });
          s.createIndex('sessionId', 'sessionId', { unique: false });
        }
        if (!d.objectStoreNames.contains(STORE_COMMENTS)) {
          d.createObjectStore(STORE_COMMENTS, { keyPath: 'id', autoIncrement: true });
        }
        if (!d.objectStoreNames.contains(STORE_SESSION)) {
          d.createObjectStore(STORE_SESSION, { keyPath: 'key' });
        }
        if (!d.objectStoreNames.contains(STORE_DIR)) {
          d.createObjectStore(STORE_DIR, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function dbPut(store, value) {
    return openDb().then((d) => new Promise((resolve, reject) => {
      const tx = d.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }));
  }

  function dbGet(store, key) {
    return openDb().then((d) => new Promise((resolve, reject) => {
      const tx = d.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  }

  function dbGetAll(store, query) {
    return openDb().then((d) => new Promise((resolve, reject) => {
      const tx = d.transaction(store, 'readonly');
      const req = query !== undefined ? tx.objectStore(store).getAll(query) : tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    }));
  }

  function dbDelete(store, query) {
    return openDb().then((d) => new Promise((resolve, reject) => {
      const tx = d.transaction(store, 'readwrite');
      tx.objectStore(store).delete(query);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }));
  }

  function dbClear(store) {
    return openDb().then((d) => new Promise((resolve, reject) => {
      const tx = d.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }));
  }

  // ---------- 状态（唯一来源） ----------
  const state = {
    recording: false,
    startedAt: 0,
    endedAt: 0,
    roomId: '',
    url: '',
    bytes: 0,
    commentCount: 0,
    flvUrl: '',
    streamActive: false,
    sessionId: '',
    autoRetry: true,            // v3.7：断流自动重试（popup 写入 chrome.storage.local，启动时读取）
    segments: [],               // v3.7：分段列表 [{segId,startedAt,endedAt,url,bytes,chunkCount}]
    currentSegId: '',           // v3.7：当前分段
    tabId: null,                // v3.8：录制标签页（刷新用）
    lastReloadAt: 0,            // v3.8：上次强制刷新时间（30s 限频）
    lastDataMs: 0,              // v3.8：最后读到 FLV 数据的时间（看门狗用）
    channel: 'direct',          // v4.0：下载通道 'direct'(FSA 直写输出目录) | 'download'(浏览器下载)
    writtenBytes: 0             // v4.0：本次录制实际写盘字节（FSA 通道实时累计）
  };

  // 断流判定阈值：10 秒无新数据视为断流（网络抖动 2~3 秒不误判）
  const STALL_TIMEOUT = 10000;
  const STALL_CHECK_MS = 4000;
  const RETRY_BACKOFF_MS = 5000;
  // v3.8：无流看门狗——距最后数据 30 秒仍无流 → 强制刷新页面重新抓流（限频 30s 防风控）
  const WATCH_CHECK_MS = 10000;
  const NO_DATA_RELOAD_MS = 30000;
  const RELOAD_MIN_INTERVAL = 30000;

  // FLV 拉流状态（background 直接 fetch，绕开消息序列化）
  const flvStream = {
    controller: null,   // AbortController
    reader: null,       // ReadableStreamDefaultReader
    seq: 0,
    activeUrl: '',
    downloading: false,
    retryTimer: null,
    lastUrlChange: 0,
    lastDataAt: 0,      // v3.7：最后读到数据的时间（断流判定）
    gotData: false,     // v3.7：当前段是否读到过数据（无数据的重试不产生新段）
    stallTimer: null,   // v3.7：无数据心跳检测
    // v4.0：流式直写硬盘
    writer: null,       // WritableFileStream（video.flv）
    directOk: false,    // 当前是否已打开 FSA 直写
    segDirName: '',     // 当前段目录名（时间戳_房间号）
    // v4.0.1：downloads 兜底通道管理
    downloadIds: [],    // 浏览器下载项 id（停止/切段时强制取消）
    dlActive: false     // 兜底下载进行中（防并发）
  };

  function setSessionFromUrl(url) {
    if (url) {
      state.url = url;
      const m = url.match(/\/livestream\/([^/?#]+)/);
      state.roomId = m ? m[1] : '';
    }
  }

  // ================= FLV 拉流（background 直连，v3.7 分段 + 断流自动重试） =================
  function flvHeaders() {
    return {
      'Referer': 'https://www.xiaohongshu.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36',
      'Accept': '*/*'
    };
  }

  // 打开新分段（上一段有数据才产生新段；首段由 record-started 创建）
  function openSegment(url) {
    const segId = 'seg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    state.currentSegId = segId;
    state.segments.push({
      segId,
      startedAt: Date.now(),
      endedAt: 0,
      url: url || '',
      bytes: 0,
      chunkCount: 0
    });
    return segId;
  }

  function currentSegment() {
    return state.segments[state.segments.length - 1] || null;
  }

  function closeSegment() {
    const seg = currentSegment();
    if (seg && !seg.endedAt) seg.endedAt = Date.now();
    persistSegments(); // v3.8：段描述持久化（数据不丢：段信息随 DB 保存）
  }

  // v3.8：分段描述持久化到 session 表（SW 崩溃/重启后可恢复段列表）
  function persistSegments() {
    void dbPut(STORE_SESSION, { key: 'segments', value: state.segments });
  }

  // 断流处理：关闭当前段 + writer → 若 autoRetry 且仍在录制 → 请求新 URL + 兜底重试
  function onStreamBroken(reason) {
    clearFlvRetry();
    void closeVideoWriter(); // v4.0：完成当前段文件
    closeSegment();
    flvStream.reader = null;
    flvStream.controller = null;
    flvStream.downloading = false;
    state.streamActive = false;
    if (!state.recording) return;
    console.log('[xhs-rec] FLV 断流(' + reason + ')，当前段已关闭');
    // 断流时实时读取用户设置（录制中切换也生效）
    chrome.storage.local.get('autoRetry').then((pref) => {
      state.autoRetry = pref.autoRetry !== false; // 默认开启
      if (!state.autoRetry) {
        console.log('[xhs-rec] 自动重试已关闭，停止等待');
        // v3.8：放弃重试 → 已录数据自动落盘（未授权则保留，popup 可兜底导出）
        tryAutoExportOnStop();
        return;
      }
      // 通知页面重新上报最新 FLV URL（播放器重连会产生新签名请求，hook 会捕获）
      forwardToContent({ type: 'req-flv-url' });
      // 兜底：周期性用已知 URL 重试（成功读到数据则自动开新段）
      scheduleFlvRetry();
    }).catch(() => {
      forwardToContent({ type: 'req-flv-url' });
      scheduleFlvRetry();
    });
  }

  // ================= v4.0 通道与文件直写 =================
  // 判定当前可用通道：输出目录已授权 → direct（FSA 直写）；否则 → download（chrome.downloads 兜底）
  async function getDirChannel() {
    try {
      const dirRow = await dbGet(STORE_DIR, 'outputDir');
      const dirHandle = dirRow && dirRow.handle ? dirRow.handle : null;
      if (!dirHandle) return { ch: 'download', dir: null, dirName: '' };
      let perm = 'prompt';
      try { perm = await dirHandle.queryPermission({ mode: 'readwrite' }); } catch (e) { perm = 'prompt'; }
      if (perm === 'granted') return { ch: 'direct', dir: dirHandle, dirName: dirRow.name || '' };
      return { ch: 'download', dir: dirHandle, dirName: dirRow.name || '' };
    } catch (e) {
      return { ch: 'download', dir: null, dirName: '' };
    }
  }

  function segDirNameFor(ms) {
    return `${bgStampOf(ms)}_${state.roomId || 'room'}`;
  }

  // 打开视频文件（FSA 直写）；失败返回 false → 上层切 downloads
  async function openVideoWriter(subDirName) {
    const ch = await getDirChannel();
    if (ch.ch !== 'direct' || !ch.dir) return false;
    try {
      const dir = await ch.dir.getDirectoryHandle(subDirName, { create: true });
      const fh = await dir.getFileHandle('video.flv', { create: true });
      const w = await fh.createWritable();
      flvStream.writer = w;
      flvStream.directOk = true;
      flvStream.segDirName = subDirName;
      state.channel = 'direct';
      return true;
    } catch (e) {
      console.log('[xhs-rec] FSA 直写打开失败，切浏览器下载：', (e && e.message) || e);
      flvStream.writer = null;
      flvStream.directOk = false;
      state.channel = 'download';
      return false;
    }
  }

  // 关闭当前 writer（完成当前段文件）
  async function closeVideoWriter() {
    const w = flvStream.writer;
    flvStream.writer = null;
    flvStream.directOk = false;
    if (w) {
      try { await w.close(); } catch (e) { /* ignore */ }
    }
  }

  // 一次性触发浏览器下载兜底（video.flv 或评论文件，段目录结构一致）
  function downloadViaBrowser(filename, url) {
    try {
      chrome.downloads.download({
        url,
        filename,
        conflictAction: 'uniquify'
      }, (id) => {
        if (chrome.runtime.lastError) {
          console.log('[xhs-rec] downloads 启动失败：', chrome.runtime.lastError.message);
          return;
        }
        // v4.0.1：记录下载项 id（停止/切段时可强制取消）
        if (id != null && flvStream.downloadIds.indexOf(id) < 0) {
          flvStream.downloadIds.push(id);
        }
      });
      return true;
    } catch (e) {
      console.log('[xhs-rec] downloads 兜底失败：', (e && e.message) || e);
      return false;
    }
  }

  // v4.0.1：强制取消所有进行中的浏览器下载（停止录制/切换时调用，避免下载"停不下来"）
  function cancelBrowserDownloads() {
    const ids = flvStream.downloadIds.slice();
    flvStream.downloadIds = [];
    flvStream.dlActive = false;
    for (const id of ids) {
      try {
        chrome.downloads.cancel(id, () => {});
      } catch (e) { /* ignore */ }
    }
  }

  // v4.0：评论文件补写（停止时调用；FSA 直写目录 / downloads 兜底）
  async function writeCommentsFiles(seg, comments) {
    if (!comments || comments.length === 0) return 0;
    const subDirName = segDirNameOf(seg);
    const parts = [
      ['comments.jsonl', new Blob([comments.map((c) => JSON.stringify({
        relative_ms: c.relative_ms, capture_time_ms: c.capture_time_ms, server_time: c.server_time,
        room_id: state.roomId || 'room', msg_id: c.msg_id, comment_id: c.comment_id,
        nickname: c.nickname, user_id: c.user_id, text: c.text
      })).join('\n')], { type: 'application/x-ndjson' })],
      ['comments.ass', new Blob([bgBuildAss(comments)], { type: 'text/plain' })],
      ['comments.srt', new Blob([bgBuildSrt(comments)], { type: 'text/plain' })]
    ];
    let written = 0;
    if (state.channel === 'direct') {
      try {
        const ch = await getDirChannel();
        if (ch.ch === 'direct' && ch.dir) {
          const dir = await ch.dir.getDirectoryHandle(subDirName, { create: true });
          for (const [name, blob] of parts) {
            const fh = await dir.getFileHandle(name, { create: true });
            const w = await fh.createWritable();
            await w.write(blob);
            await w.close();
            written += 1;
          }
          return written;
        }
      } catch (e) {
        // 回落到 downloads
      }
    }
    for (const [name, blob] of parts) {
      let url = '';
      try {
        url = URL.createObjectURL(blob);
        if (downloadViaBrowser(`${subDirName}/${name}`, url)) written += 1;
      } catch (e) { /* ignore */ }
      finally {
        if (url) { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }
      }
    }
    return written;
  }

  function segDirNameOf(seg) {
    return `${bgStampOf(seg && seg.startedAt ? seg.startedAt : Date.now())}_${state.roomId || 'room'}`;
  }

  async function startFlvStream(url) {
    // 只有录制中才允许拉流
    if (!state.recording || !url) return;
    // 同一 URL 已在下载中 → 跳过
    if (flvStream.downloading && flvStream.activeUrl === url) return;

    await stopFlvStream(); // 中断旧的（切换清晰度/重新触发/断流重试）

    // v3.7 分段：上一段读到过数据且当前无打开的新段 → 重连成功 = 开新分段（不拼接）
    if (flvStream.gotData) {
      const seg = currentSegment();
      if (!seg || seg.endedAt) {
        // 若当前"已关闭"的段是空段（重试 404 未读到数据）→ 复用，不产生垃圾空段
        if (seg && seg.chunkCount === 0) {
          seg.startedAt = Date.now();
          seg.endedAt = 0;
          seg.url = url || seg.url;
        } else {
          openSegment(url);
        }
      }
    }
    state.flvUrl = url;
    state.streamActive = true;
    void dbPut(STORE_SESSION, { key: 'flvUrl', value: url });

    // v4.0：当前段目录名（时间戳_房间号）→ 优先 FSA 直写，失败走浏览器下载
    const subName = segDirNameFor(currentSegment() ? currentSegment().startedAt : Date.now());
    const ch = await getDirChannel();
    if (ch.ch === 'direct') {
      const ok = await openVideoWriter(subName);
      if (ok) {
        state.channel = 'direct';
      } else {
        state.channel = 'download';
      }
    } else {
      state.channel = 'download';
    }
    if (state.channel === 'download') {
      // 兜底通道：浏览器自行下载（不建立本地流，避免双重拉流；监测交给 downloads.onChanged）
      // v4.0.1：防并发——进行中同 URL 不重复触发；新 URL 先取消旧的
      if (flvStream.dlActive) {
        if (flvStream.activeUrl === url) return;
        cancelBrowserDownloads();
      }
      flvStream.activeUrl = url;
      flvStream.dlActive = true;
      flvStream.downloading = false;
      console.log('[xhs-rec] 使用浏览器下载通道：' + subName + '/video.flv');
      downloadViaBrowser(subName + '/video.flv', url);
      return;
    }

    const controller = new AbortController();
    flvStream.controller = controller;
    flvStream.activeUrl = url;
    flvStream.seq = 0;
    flvStream.downloading = true;
    flvStream.lastUrlChange = Date.now();
    flvStream.lastDataAt = Date.now();
    clearFlvRetry();
    startStallCheck();

    try {
      const resp = await fetch(url, {
        signal: controller.signal,
        headers: flvHeaders()
      });
      if (!resp || !resp.ok || !resp.body) {
        throw new Error('HTTP ' + (resp && resp.status));
      }
      const reader = resp.body.getReader();
      flvStream.reader = reader;
      for (;;) {
        if (!state.recording) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          flvStream.gotData = true;
          flvStream.lastDataAt = Date.now();
          state.lastDataMs = Date.now();
          state.bytes += value.byteLength;
          const seq = flvStream.seq++;
          const seg = currentSegment();
          if (seg) {
            seg.bytes += value.byteLength;
            seg.chunkCount += 1;
          }
          // v4.0：流式直写硬盘（await = 背压，内存恒定）；不再进 IndexedDB
          if (flvStream.writer) {
            await flvStream.writer.write(value);
            state.writtenBytes += value.byteLength;
          }
        }
      }
    } catch (e) {
      stopStallCheck();
      flvStream.reader = null;
      flvStream.controller = null;
      flvStream.downloading = false;
      await closeVideoWriter(); // 完成当前段文件
      if (e && e.name === 'AbortError') {
        // 主动中止（切新流/停止/record 重置），不算断流
        state.streamActive = false;
        return;
      }
      console.log('[xhs-rec] FLV 流中断：', (e && e.message) || e);
      onStreamBroken((e && e.message) || 'error');
      return;
    }
    stopStallCheck();
    flvStream.reader = null;
    flvStream.controller = null;
    flvStream.downloading = false;
    await closeVideoWriter(); // 自然结束 → 完成当前段文件

    // 流自然结束（done）且仍在录制 → 按断流处理（自动重试）
    if (state.recording) {
      onStreamBroken('ended');
    } else {
      state.streamActive = false;
    }
  }

  // 无数据心跳：每 4s 检查一次，超过 10s 无新数据 → 断流
  function startStallCheck() {
    stopStallCheck();
    flvStream.stallTimer = setInterval(() => {
      if (!flvStream.downloading) return;
      if (Date.now() - flvStream.lastDataAt > STALL_TIMEOUT) {
        console.log('[xhs-rec] 10s 无数据，判定断流');
        stopStallCheck();
        if (flvStream.controller) {
          try { flvStream.controller.abort(); } catch (e) { /* ignore */ }
        }
        // abort 会走 catch(AbortError) → 不触发；这里直接按断流处理
        flvStream.controller = null;
        flvStream.reader = null;
        flvStream.downloading = false;
        onStreamBroken('stall');
      }
    }, STALL_CHECK_MS);
  }

  function stopStallCheck() {
    if (flvStream.stallTimer) {
      clearInterval(flvStream.stallTimer);
      flvStream.stallTimer = null;
    }
  }

  function clearFlvRetry() {
    if (flvStream.retryTimer) {
      clearTimeout(flvStream.retryTimer);
      flvStream.retryTimer = null;
    }
  }

  // 自动重试：5s 后用已知 URL 重新拉（成功读到数据 → startFlvStream 内自动开新段）
  function scheduleFlvRetry() {
    if (!state.recording) return;
    if (!state.autoRetry) return;
    clearFlvRetry();
    flvStream.retryTimer = setTimeout(() => {
      flvStream.retryTimer = null;
      if (!state.recording) return;
      const url = state.flvUrl;
      if (url) {
        console.log('[xhs-rec] 自动重试拉流：' + url.slice(0, 80) + '...');
        void startFlvStream(url);
      } else {
        // 没有已知 URL，再请求页面提供
        forwardToContent({ type: 'req-flv-url' });
        scheduleFlvRetry();
      }
    }, RETRY_BACKOFF_MS);
  }

  async function stopFlvStream() {
    clearFlvRetry();
    stopStallCheck();
    flvStream.lastUrlChange = Date.now();
    cancelBrowserDownloads(); // v4.0.1：停止/切换时取消进行中的浏览器下载
    if (flvStream.controller) {
      try { flvStream.controller.abort(); } catch (e) { /* ignore */ }
      flvStream.controller = null;
    }
    flvStream.reader = null;
    flvStream.downloading = false;
    // v4.0：关闭 writer 完成当前段文件
    await closeVideoWriter();
  }

  // v4.0：浏览器下载兜底通道监测（中断 → 自动重试；完成 → 清状态）
  chrome.downloads.onChanged.addListener((delta) => {
    if (delta.state && delta.state.current === 'interrupted') {
      const id = delta.id;
      flvStream.downloadIds = flvStream.downloadIds.filter((x) => x !== id);
      if (state.recording && state.channel === 'download' && flvStream.dlActive) {
        console.log('[xhs-rec] 浏览器下载中断，自动重试...');
        flvStream.dlActive = false;
        scheduleFlvRetry();
      }
    } else if (delta.state && delta.state.current === 'complete') {
      const id = delta.id;
      flvStream.downloadIds = flvStream.downloadIds.filter((x) => x !== id);
      if (state.recording && state.channel === 'download') {
        // 完成（浏览器对长连接流通常不断）——正常段结束，无动作
      }
    }
  });

  // ================= v3.8 无流看门狗：30s 无数据 → 强制刷新页面重新抓流 =================
  // 播放器断流后不自动重连 + 旧 URL 签名失效 → 仅靠重试旧 URL 永远恢复不了。
  // 强制刷新页面后 document_start hook 必然捕获新 FLV 请求；限频 30s 防风控。
  let streamWatchTimer = null;

  function startStreamWatch() {
    stopStreamWatch();
    streamWatchTimer = setInterval(() => {
      if (!state.recording) return;
      if (!state.autoRetry) return; // 关闭自动重试：不刷新
      // v4.0：浏览器下载兜底通道由 downloads.onChanged 驱动，不需要页面刷新看门狗
      if (state.channel === 'download') return;
      // 数据正在流动 → 无需处理
      if (flvStream.downloading && Date.now() - flvStream.lastDataAt < STALL_TIMEOUT) return;
      const lastData = state.lastDataMs || state.startedAt || Date.now();
      if (Date.now() - lastData >= NO_DATA_RELOAD_MS) {
        forceReloadTab();
      }
    }, WATCH_CHECK_MS);
  }

  function stopStreamWatch() {
    if (streamWatchTimer) {
      clearInterval(streamWatchTimer);
      streamWatchTimer = null;
    }
  }

  function forceReloadTab() {
    const tabId = state.tabId;
    if (tabId == null) return;
    // 限频：距上次刷新不足 30s 则跳过
    const now = Date.now();
    if (now - state.lastReloadAt < RELOAD_MIN_INTERVAL) return;
    state.lastReloadAt = now;
    console.log('[xhs-rec] 30s 无流数据，强制刷新页面重新抓流 (tab ' + tabId + ')');
    closeSegment();
    try {
      chrome.tabs.reload(tabId, { bypassCache: true });
    } catch (e) {
      console.log('[xhs-rec] 刷新失败：', (e && e.message) || e);
    }
  }

  // 写入 chunk（异步队列，避免消息过载）
  function idbPutChunk(rec) {
    return dbPut(STORE_CHUNKS, rec).catch(() => {});
  }

  // ---------- 消息处理 ----------
  // v4.0.1：只接受「录制中的标签页」上报的数据，防止其他直播间标签页/iframe 串扰触发并发下载
  function fromRecordingTab(sender) {
    if (!state.tabId) return true;
    if (!sender || !sender.tab) return true;
    return sender.tab.id === state.tabId;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== BG) return;

    switch (message.type) {
      case 'flv-chunks':
        // v3.1 遗留的二进制转发入口：消息序列化会损坏二进制，已废弃，忽略
        sendResponse({ ok: true });
        break;

      case 'comments':
        if (!fromRecordingTab(sender)) { sendResponse({ ok: true }); break; }
        handleComments(message.comments || []);
        sendResponse({ ok: true });
        break;

      case 'flv-url':
        if (!fromRecordingTab(sender)) { sendResponse({ ok: true }); break; }
        if (message.url) {
          state.flvUrl = message.url;
          // 录制中收到新 FLV URL → 立即（重新）拉流，满足"每次点击重新触发 + 切清晰度 + 断流后新 URL 恢复"
          if (state.recording) {
            void startFlvStream(message.url);
          } else {
            void dbPut(STORE_SESSION, { key: 'flvUrl', value: message.url });
          }
        }
        sendResponse({ ok: true });
        break;

      case 'stream-start':
        state.streamActive = true;
        sendResponse({ ok: true });
        break;

      case 'stream-end':
        state.streamActive = false;
        sendResponse({ ok: true });
        break;

      case 'record-started':
        // v3.8：区分「新会话」与「页面刷新/SW 恢复」——恢复时绝不能清库/重置分段（否则已录数据丢失）
        if (state.recording) {
          // v4.0.1：恢复只认「原录制标签页」——其他直播间标签页加载时也会发 record-started，必须忽略
          if (sender && sender.tab && state.tabId && sender.tab.id !== state.tabId) {
            sendResponse({ ok: true, ignored: true });
            break;
          }
          // 恢复场景：保留数据与分段，仅更新 tab/URL，重新请求流
          if (sender && sender.tab) {
            state.tabId = sender.tab.id;
            if (sender.tab.url) setSessionFromUrl(sender.tab.url);
          }
          if (state.segments.length === 0) openSegment('');
          forwardToContent({ type: 'req-flv-url' });
          scheduleFlvRetry();
          sendResponse({ ok: true, resumed: true });
          break;
        }
        state.recording = true;
        state.startedAt = message.startedAt || Date.now();
        state.bytes = 0;
        state.commentCount = 0;
        state.streamActive = false;
        state.flvUrl = '';
        state.sessionId = 's-' + state.startedAt + '-' + Math.random().toString(36).slice(2, 8);
        state.lastDataMs = 0;
        state.lastReloadAt = 0;
        state.writtenBytes = 0;   // v4.0
        state.channel = 'direct'; // v4.0
        // v3.8：新会话绝不清理旧数据（数据永不丢失）——旧会话数据保留到导出成功才按 session 删除
        if (state.segments.length > 0) persistSegments();
        state.segments = [];
        flvStream.gotData = false;
        flvStream.lastDataAt = 0;
        openSegment('');
        if (sender && sender.tab) {
          state.tabId = sender.tab.id;
          if (sender.tab.url) setSessionFromUrl(sender.tab.url);
        }
        // 停止旧流（不清理数据）
        void stopFlvStream();
        void dbPut(STORE_SESSION, { key: 'session', value: { sessionId: state.sessionId, startedAt: state.startedAt, roomId: state.roomId, url: state.url } });
        void dbPut(STORE_SESSION, { key: 'tabId', value: state.tabId });
        void dbPut(STORE_SESSION, { key: 'recording', value: true });
        startStreamWatch();
        sendResponse({ ok: true });
        break;

      case 'record-stopped':
        state.recording = false;
        state.endedAt = message.endedAt || Date.now();
        stopStreamWatch();
        void stopFlvStream();
        closeSegment();
        void dbPut(STORE_SESSION, { key: 'recording', value: false });
        void dbPut(STORE_SESSION, { key: 'endedAt', value: state.endedAt });
        // v3.8：停止后自动落盘（数据不丢；目录未授权则保留等待 popup 导出）
        tryAutoExportOnStop();
        sendResponse({ ok: true });
        break;

      case 'log':
        console.log('[xhs-rec]', message.message);
        sendResponse({ ok: true });
        break;

      case 'content-ready':
        // 顶层 content 就绪
        sendResponse({ ok: true });
        break;

      case 'get-state':
        sendResponse({
          ok: true,
          recording: state.recording,
          startedAt: state.startedAt,
          endedAt: state.endedAt,
          roomId: state.roomId,
          url: state.url,
          bytes: state.bytes,
          commentCount: state.commentCount,
          flvUrl: state.flvUrl,
          streamActive: state.streamActive,
          autoRetry: state.autoRetry,
          segmentCount: state.segments.length,
          channel: state.channel,
          writtenBytes: state.writtenBytes
        });
        break;

      case 'start':
        // popup 请求开始 → 转发给 content（由其 postMessage 给 MAIN）
        forwardToContent({ type: 'start' }, message.tabId);
        sendResponse({ ok: true });
        break;

      case 'stop-export':
        // popup 请求停止：停流/关 writer（当前段文件已落盘）→ 补写各段评论文件 → 返回统计
        void (async () => {
          state.recording = false;
          state.endedAt = Date.now();
          stopStreamWatch();
          // 通知页面 content 停止采集（content_main 停止评论解析/URL上报）
          forwardToContent({ type: 'stop' }, message.tabId);
          await stopFlvStream();
          closeSegment();
          persistSegments();
          // 等最后一波评论落库
          await new Promise((r) => setTimeout(r, 800));
          // v4.0：评论补写——按段分组写入各段目录（video.flv 已实时落盘）
          let commentFiles = 0;
          try {
            const allComments = await dbGetAll(STORE_COMMENTS);
            const segList = state.segments.slice();
            if (allComments.length > 0) {
              for (const seg of segList) {
                const segComments = allComments.filter((c) => c.segId === seg.segId);
                if (segComments.length > 0) {
                  commentFiles += await writeCommentsFiles(seg, segComments);
                }
              }
            }
          } catch (e) {
            console.log('[xhs-rec] 评论补写失败（评论已保留在库中）：', (e && e.message) || e);
          }
          void dbPut(STORE_SESSION, { key: 'recording', value: false });
          void dbPut(STORE_SESSION, { key: 'endedAt', value: state.endedAt });
          sendResponse({
            ok: true,
            recording: false,
            bytes: state.writtenBytes,
            commentCount: state.commentCount,
            writtenBytes: state.writtenBytes,
            channel: state.channel,
            commentFiles,
            startedAt: state.startedAt,
            endedAt: state.endedAt,
            roomId: state.roomId,
            flvUrl: state.flvUrl,
            segments: state.segments
          });
        })();
        return true; // async

      case 'delete-session':
        // v3.8：导出成功后按 sessionId 删除已导出数据（绝不误删未导出数据）
        void (async () => {
          const ids = Array.isArray(message.sessionIds) ? message.sessionIds : [];
          const d = await openDb();
          const tx = d.transaction(STORE_CHUNKS, 'readwrite');
          const store = tx.objectStore(STORE_CHUNKS);
          const idx = store.index('sessionId');
          let deleted = 0;
          for (const sid of ids) {
            await new Promise((resolve, reject) => {
              const req = idx.openCursor(IDBKeyRange.only(sid));
              req.onsuccess = () => {
                const cur = req.result;
                if (cur) {
                  cur.delete();
                  deleted += 1;
                  cur.continue();
                } else {
                  resolve();
                }
              };
              req.onerror = () => reject(req.error);
            });
          }
          await new Promise((resolve) => { tx.oncomplete = resolve; });
          // 评论为小数据，导出成功后整体清理（避免跨 session 引用残留）
          if (ids.length > 0) {
            await dbClear(STORE_COMMENTS);
          }
          sendResponse({ ok: true, deleted });
        })();
        return true; // async

      case 'clear-data':
        // v3.8 兼容：旧 popup 全清入口改为按当前 session 清理（数据保护优先）
        void (async () => {
          await dbClear(STORE_COMMENTS);
          if (state.sessionId) {
            const d = await openDb();
            const tx = d.transaction(STORE_CHUNKS, 'readwrite');
            const store = tx.objectStore(STORE_CHUNKS);
            const idx = store.index('sessionId');
            await new Promise((resolve, reject) => {
              const req = idx.openCursor(IDBKeyRange.only(state.sessionId));
              req.onsuccess = () => {
                const cur = req.result;
                if (cur) { cur.delete(); cur.continue(); } else { resolve(); }
              };
              req.onerror = () => reject(req.error);
            });
            await new Promise((resolve) => { tx.oncomplete = resolve; });
          }
          sendResponse({ ok: true });
        })();
        return true; // async

      case 'guess-room':
        {
          const url = message.url || '';
          setSessionFromUrl(url);
          sendResponse({ ok: true, roomId: state.roomId });
        }
        break;

      case 'export':
        // v3.4：写盘已移至 popup（无手势上下文），此命令保留兼容旧 popup → 直接返回统计，popup 自行处理
        void (async () => {
          state.recording = false;
          state.endedAt = Date.now();
          forwardToContent({ type: 'stop' }, message.tabId);
          await stopFlvStream();
          await new Promise((r) => setTimeout(r, 800));
          const chunks = await dbGetAll(STORE_CHUNKS);
          const comments = await dbGetAll(STORE_COMMENTS);
          const totalBytes = chunks.reduce((acc, c) => acc + (c.data ? (c.data.byteLength || 0) : 0), 0);
          sendResponse({ ok: true, chunkCount: chunks.length, commentCount: comments.length, bytes: totalBytes });
        })();
        return true; // async

      default:
        sendResponse({ ok: false, error: 'unknown' });
        break;
    }
    return; // 同步响应
  });

  // 转发控制消息给指定标签页的 content
  function forwardToContent(message, tabId) {
    const targetTabId = tabId;
    if (targetTabId == null) {
      // 未指定则用激活 tab（popup 总是带 tabId，这里兜底）
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (!tab) return;
        try {
          chrome.tabs.sendMessage(tab.id, { target: NS, ...message }).catch(() => {});
        } catch (e) { /* ignore */ }
      });
      return;
    }
    try {
      chrome.tabs.sendMessage(targetTabId, { target: NS, ...message }).catch(() => {});
    } catch (e) { /* ignore */ }
  }

  // ---------- 数据入库 ----------
  // （chunk 由 startFlvStream 直写 IndexedDB，此处不再需要 handleChunks）
  function handleComments(comments) {
    if (!Array.isArray(comments)) return;
    for (const c of comments) {
      if (!c || !c.text) continue;
      c.relative_ms = (c.capture_time_ms || Date.now()) - (state.startedAt || Date.now());
      // v3.7：评论归属当前分段（导出按段写文件夹）
      c.segId = state.currentSegId || 'seg-main';
      c.sessionId = state.sessionId; // v3.8：评论归属会话（自动导出分组用）
      state.commentCount += 1;
      void dbPut(STORE_COMMENTS, c);
    }
  }

  async function dbSaveSession(value) {
    await dbPut(STORE_SESSION, { key: 'session', value });
  }

  // ---------- 导出（v3.4: 写盘已移至 popup 执行，因此处无用户手势上下文） ----------
  // buildAss / buildSrt / assTime / srtTime / exportToDir / doExport 已移至 popup.js

  // ================= v3.8 SW 尽力自动导出（数据自动落盘保护） =================
  // 录制数据永不丢失的兜底：任何中断后，若目录句柄仍被授权（popup 之前选过目录），
  // 直接在本上下文把已录数据写成文件；未授权则保留数据等待 popup 导出。
  function bgStampOf(ms) {
    const d = new Date(ms || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  function bgAssTime(ms) {
    const total = Math.floor(ms);
    const p = (n, w) => String(n).padStart(w, '0');
    return `${p(Math.floor(total / 3600000), 1)}:${p(Math.floor((total % 3600000) / 60000), 2)}:${p(Math.floor((total % 60000) / 1000), 2)}.${p(Math.floor((total % 1000) / 10), 2)}`;
  }

  function bgSrtTime(ms) {
    const total = Math.floor(ms);
    const p = (n, w) => String(n).padStart(w, '0');
    return `${p(Math.floor(total / 3600000), 2)}:${p(Math.floor((total % 3600000) / 60000), 2)}:${p(Math.floor((total % 60000) / 1000), 2)},${p(total % 1000, 3)}`;
  }

  function bgBuildAss(comments) {
    const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\n/g, '\\N');
    const lines = [
      '[Script Info]', 'ScriptType: v4.00+', 'Collisions: Normal',
      'PlayResX: 1080', 'PlayResY: 1920', 'WrapStyle: 2', 'ScaledBorderAndShadow: yes', '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Danmaku,Microsoft YaHei,42,&H00FFFFFF,&H00FFFFFF,&H00324146,&H66000000,0,0,0,0,100,100,0,0,1,2.4,0,7,0,0,0,1', '',
      '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
    ];
    for (const c of comments) {
      const startMs = Math.max(0, c.relative_ms || 0);
      lines.push(`Dialogue: 0,${bgAssTime(startMs)},${bgAssTime(startMs + 8000)},Danmaku,,0,0,0,,{\\move(1080,140,-600,140)}${esc(c.text)}`);
    }
    return lines.join('\n');
  }

  function bgBuildSrt(comments) {
    const lines = [];
    let i = 1;
    for (const c of comments) {
      const startMs = Math.max(0, c.relative_ms || 0);
      const who = c.nickname ? `${c.nickname}: ` : '';
      lines.push(String(i), `${bgSrtTime(startMs)} --> ${bgSrtTime(startMs + 3000)}`, `${who}${c.text}`, '');
      i += 1;
    }
    return lines.join('\n');
  }

  // 按 sessionId+segId 分组（与 popup 导出一致）
  function bgGroupRecs(chunks, comments) {
    const groups = {};
    for (const c of chunks || []) {
      const sid = c.sessionId || 'unknown';
      const segId = c.segId || 'seg-main';
      const k = sid + '|' + segId;
      if (!groups[k]) groups[k] = { sessionId: sid, segId, chunks: [], comments: [], startedAt: c.ts || 0 };
      groups[k].chunks.push(c);
      if (!groups[k].startedAt || (c.ts && c.ts < groups[k].startedAt)) groups[k].startedAt = c.ts || groups[k].startedAt;
    }
    for (const c of comments || []) {
      const sid = c.sessionId || 'unknown';
      const segId = c.segId || 'seg-main';
      const k = sid + '|' + segId;
      if (!groups[k]) groups[k] = { sessionId: sid, segId, chunks: [], comments: [], startedAt: c.capture_time_ms || 0 };
      groups[k].comments.push(c);
      if (!groups[k].startedAt || (c.capture_time_ms && c.capture_time_ms < groups[k].startedAt)) {
        groups[k].startedAt = c.capture_time_ms || groups[k].startedAt;
      }
    }
    const out = [];
    for (const g of Object.values(groups)) {
      g.chunks.sort((a, b) => (a.seq || 0) - (b.seq || 0));
      if (g.chunks.length > 0 || g.comments.length > 0) out.push(g);
    }
    return out;
  }

  // 尝试自动导出：目录已授权 → 写文件；未授权 → 返回 false（数据保留，popup 兜底导出）
  async function attemptAutoExport() {
    try {
      const dirRow = await dbGet(STORE_DIR, 'outputDir');
      const dirHandle = dirRow && dirRow.handle ? dirRow.handle : null;
      if (!dirHandle) return { ok: false, reason: 'no-dir' };
      let perm = 'prompt';
      try { perm = await dirHandle.queryPermission({ mode: 'readwrite' }); } catch (e) { perm = 'prompt'; }
      if (perm !== 'granted') return { ok: false, reason: 'permission-denied' };

      const chunks = await dbGetAll(STORE_CHUNKS);
      const comments = await dbGetAll(STORE_COMMENTS);
      if (chunks.length === 0 && comments.length === 0) return { ok: true, written: 0, reason: 'no-data' };

      const groups = bgGroupRecs(chunks, comments);
      const room = state.roomId || 'room';
      let written = 0;
      const usedNames = new Set();
      for (const g of groups) {
        let subDir = `${bgStampOf(g.startedAt || Date.now())}_${room}`;
        if (usedNames.has(subDir)) subDir += '-' + written;
        usedNames.add(subDir);
        const dir = await dirHandle.getDirectoryHandle(subDir, { create: true });
        const parts = [];
        if (g.chunks.length > 0) {
          parts.push(['video.flv', new Blob(g.chunks.map((c) => c.data), { type: 'video/x-flv' })]);
        }
        if (g.comments.length > 0) {
          const jsonl = g.comments.map((c) => JSON.stringify({
            relative_ms: c.relative_ms, capture_time_ms: c.capture_time_ms, server_time: c.server_time,
            room_id: room, msg_id: c.msg_id, comment_id: c.comment_id,
            nickname: c.nickname, user_id: c.user_id, text: c.text
          })).join('\n');
          parts.push(['comments.jsonl', new Blob([jsonl], { type: 'application/x-ndjson' })]);
          parts.push(['comments.ass', new Blob([bgBuildAss(g.comments)], { type: 'text/plain' })]);
          parts.push(['comments.srt', new Blob([bgBuildSrt(g.comments)], { type: 'text/plain' })]);
        }
        for (const [name, blob] of parts) {
          const fh = await dir.getFileHandle(name, { create: true });
          const w = await fh.createWritable();
          await w.write(blob);
          await w.close();
          written += 1;
        }
      }
      console.log('[xhs-rec] 自动导出完成：' + written + ' 个文件');
      return { ok: true, written };
    } catch (e) {
      console.log('[xhs-rec] 自动导出失败（数据已保留）：', (e && e.message) || e);
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }

  // 停止后调用：尝试自动导出全部数据（成功则不删，popup 后续 delete-session 统一清理）
  function tryAutoExportOnStop() {
    setTimeout(() => {
      void attemptAutoExport();
    }, 1500); // 等最后落库
  }

  // popup 存输出目录句柄（popup 调用）
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== BG) return;
    if (message.type === 'save-output-dir') {
      if (message.handle && message.name) {
        void dbPut(STORE_DIR, { key: 'outputDir', handle: message.handle, name: message.name, updatedAt: Date.now() })
          .then(() => sendResponse({ ok: true, name: message.name }))
          .catch((e) => sendResponse({ ok: false, error: e.message }));
      } else {
        sendResponse({ ok: false, error: 'no handle' });
      }
      return true;
    }
    if (message.type === 'get-output-dir') {
      void dbGet(STORE_DIR, 'outputDir')
        .then((d) => sendResponse({ ok: true, name: d ? d.name : '', hasDir: !!d }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;
    }
  });

  // 恢复持久化状态（service worker 重启后）
  (async () => {
    try {
      // v3.7：读取 popup 保存的自动重试设置（popup 写入 chrome.storage.local）
      const pref = await chrome.storage.local.get('autoRetry');
      state.autoRetry = pref.autoRetry !== false; // 默认开启
      // v3.8：恢复分段描述（数据永不丢）
      try {
        const segs = await dbGet(STORE_SESSION, 'segments');
        if (segs && Array.isArray(segs.value)) {
          state.segments = segs.value;
          const last = state.segments[state.segments.length - 1];
          if (last && !last.endedAt) { last.endedAt = Date.now(); persistSegments(); }
        }
      } catch (e) { /* ignore */ }
      const rec = await dbGet(STORE_SESSION, 'recording');
      if (rec === true) {
        state.recording = true; // 标记曾经录制（content 会重新触发 start）
        const sess = await dbGet(STORE_SESSION, 'session');
        if (sess && sess.value) {
          state.sessionId = sess.value.sessionId || state.sessionId;
          state.startedAt = sess.value.startedAt || 0;
          state.roomId = sess.value.roomId || '';
          state.url = sess.value.url || '';
        }
        try {
          const t = await dbGet(STORE_SESSION, 'tabId');
          if (t) state.tabId = t.value;
        } catch (e) { /* ignore */ }
        const flv = await dbGet(STORE_SESSION, 'flvUrl');
        if (flv) state.flvUrl = flv.value || '';
        // SW 重启后若仍在录制且断流 → 重新请求 URL 并自动重试（兜底）
        flvStream.gotData = false;
        if (state.segments.length === 0) openSegment(state.flvUrl);
        startStreamWatch();
        if (state.autoRetry) {
          forwardToContent({ type: 'req-flv-url' });
          scheduleFlvRetry();
        }
      }
    } catch (e) { /* ignore */ }
  })();
})();