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
    currentSegId: ''            // v3.7：当前分段
  };

  // 断流判定阈值：10 秒无新数据视为断流（网络抖动 2~3 秒不误判）
  const STALL_TIMEOUT = 10000;
  const STALL_CHECK_MS = 4000;
  const RETRY_BACKOFF_MS = 5000;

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
    stallTimer: null    // v3.7：无数据心跳检测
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
  }

  // 断流处理：关闭当前段 → 若 autoRetry 且仍在录制 → 请求新 URL + 兜底重试
  function onStreamBroken(reason) {
    clearFlvRetry();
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
          state.bytes += value.byteLength;
          const seq = flvStream.seq++;
          const seg = currentSegment();
          const segId = state.currentSegId || 'seg-main';
          if (seg) {
            seg.bytes += value.byteLength;
            seg.chunkCount += 1;
          }
          const rec = {
            key: state.sessionId + ':' + segId + ':' + seq,
            sessionId: state.sessionId,
            segId,
            seq,
            data: value
          };
          // 写入 IndexedDB（二进制原生支持，不经过消息）
          void idbPutChunk(rec);
        }
      }
    } catch (e) {
      stopStallCheck();
      flvStream.reader = null;
      flvStream.controller = null;
      flvStream.downloading = false;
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
    if (flvStream.controller) {
      try { flvStream.controller.abort(); } catch (e) { /* ignore */ }
      flvStream.controller = null;
    }
    flvStream.reader = null;
    flvStream.downloading = false;
  }

  // 写入 chunk（异步队列，避免消息过载）
  function idbPutChunk(rec) {
    return dbPut(STORE_CHUNKS, rec).catch(() => {});
  }

  // ---------- 消息处理 ----------
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== BG) return;

    switch (message.type) {
      case 'flv-chunks':
        // v3.1 遗留的二进制转发入口：消息序列化会损坏二进制，已废弃，忽略
        sendResponse({ ok: true });
        break;

      case 'comments':
        handleComments(message.comments || []);
        sendResponse({ ok: true });
        break;

      case 'flv-url':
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
        state.recording = true;
        state.startedAt = message.startedAt || Date.now();
        state.bytes = 0;
        state.commentCount = 0;
        state.streamActive = false;
        state.flvUrl = '';
        state.sessionId = 's-' + state.startedAt + '-' + Math.random().toString(36).slice(2, 8);
        // v3.7：重置分段状态（保留上一轮可能未导出的再做处理，这里先清空当前轮）
        state.segments = [];
        flvStream.gotData = false;
        flvStream.lastDataAt = 0;
        openSegment('');
        if (sender && sender.tab && sender.tab.url) setSessionFromUrl(sender.tab.url);
        // 清理旧数据与旧流
        void stopFlvStream();
        void dbClear(STORE_CHUNKS);
        void dbClear(STORE_COMMENTS);
        void dbPut(STORE_SESSION, { key: 'session', value: { sessionId: state.sessionId, startedAt: state.startedAt, roomId: state.roomId, url: state.url } });
        void dbPut(STORE_SESSION, { key: 'recording', value: true });
        sendResponse({ ok: true });
        break;

      case 'record-stopped':
        state.recording = false;
        state.endedAt = message.endedAt || Date.now();
        void stopFlvStream();
        void dbPut(STORE_SESSION, { key: 'recording', value: false });
        void dbPut(STORE_SESSION, { key: 'endedAt', value: state.endedAt });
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
          segmentCount: state.segments.length
        });
        break;

      case 'start':
        // popup 请求开始 → 转发给 content（由其 postMessage 给 MAIN）
        forwardToContent({ type: 'start' }, message.tabId);
        sendResponse({ ok: true });
        break;

      case 'stop-export':
        // popup 请求停止并落库统计：background 直接停流/停状态，返回真实落库数据，由 popup 负责写盘
        void (async () => {
          state.recording = false;
          state.endedAt = Date.now();
          // 通知页面 content 停止采集（content_main 停止评论解析/URL上报）
          forwardToContent({ type: 'stop' }, message.tabId);
          await stopFlvStream();
          closeSegment();
          // 等最后一波写入落库（最多 800ms）
          await new Promise((r) => setTimeout(r, 800));
          const chunks = await dbGetAll(STORE_CHUNKS);
          const comments = await dbGetAll(STORE_COMMENTS);
          const totalBytes = chunks.reduce((acc, c) => acc + (c.data ? (c.data.byteLength || 0) : 0), 0);
          void dbPut(STORE_SESSION, { key: 'recording', value: false });
          void dbPut(STORE_SESSION, { key: 'endedAt', value: state.endedAt });
          sendResponse({
            ok: true,
            recording: false,
            chunkCount: chunks.length,
            commentCount: comments.length,
            bytes: totalBytes,
            startedAt: state.startedAt,
            endedAt: state.endedAt,
            roomId: state.roomId,
            flvUrl: state.flvUrl,
            segments: state.segments
          });
        })();
        return true; // async

      case 'clear-data':
        // popup 导出成功后清理落库数据
        void (async () => {
          await dbClear(STORE_CHUNKS);
          await dbClear(STORE_COMMENTS);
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
      state.commentCount += 1;
      void dbPut(STORE_COMMENTS, c);
    }
  }

  async function dbSaveSession(value) {
    await dbPut(STORE_SESSION, { key: 'session', value });
  }

  // ---------- 导出（v3.4: 写盘已移至 popup 执行，因此处无用户手势上下文） ----------
  // buildAss / buildSrt / assTime / srtTime / exportToDir / doExport 已移至 popup.js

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
        const flv = await dbGet(STORE_SESSION, 'flvUrl');
        if (flv) state.flvUrl = flv.value || '';
        // SW 重启后若仍在录制且断流 → 重新请求 URL 并自动重试（兜底）
        flvStream.gotData = false;
        openSegment(state.flvUrl);
        if (state.autoRetry) {
          forwardToContent({ type: 'req-flv-url' });
          scheduleFlvRetry();
        }
      }
    } catch (e) { /* ignore */ }
  })();
})();