// xhs-live-recorder - background_core.js
// v4.1: 纯 chrome.downloads 方案。
// 视频不经过消息通道、不写 IndexedDB、不使用 File System Access API。
// 重要：扩展不自动调用 chrome.downloads.cancel，避免 Chrome 删除未完成的临时文件。
(() => {
  'use strict';

  const NS = 'xhs-live-recorder';
  const BG = 'xhs-live-recorder-bg';
  const RUNTIME_KEY = 'xhsRecorderRuntime';
  const COMMENTS_KEY = 'xhsRecorderComments';
  const AUTO_RETRY_KEY = 'autoRetry';

  const RETRY_DELAY_MS = 5000;
  const URL_DEBOUNCE_MS = 350;
  const DOWNLOAD_POLL_MS = 1000;
  const DOWNLOAD_STALL_MS = 10000;
  const WATCH_CHECK_MS = 10000;
  const NO_DATA_RELOAD_MS = 30000;
  const RELOAD_MIN_INTERVAL = 30000;
  const START_TIMEOUT_MS = 5000;
  const STOP_COMMENT_WAIT_MS = 700;
  const MAX_DOWNLOAD_RECORDS = 200;

  const state = {
    recording: false,
    pageRecording: false,
    startedAt: 0,
    endedAt: 0,
    roomId: '',
    url: '',
    flvUrl: '',
    streamActive: false,
    sessionId: '',
    autoRetry: true,
    segments: [],
    currentSegId: '',
    tabId: null,
    channel: 'download',
    bytes: 0,
    writtenBytes: 0,
    commentCount: 0,
    downloads: [],
    lastError: '',
    contentReady: false,
    commentStorageError: false,
    lastDataAt: 0,
    lastReloadAt: 0
  };

  let comments = [];
  let commentKeys = new Set();
  let pendingDownloads = [];
  let persistTimer = null;
  let persistQueue = Promise.resolve();
  let restorePromise = null;
  let startOperation = null;
  let stopOperation = null;
  let videoQueue = Promise.resolve();
  let urlTimer = null;
  let retryTimer = null;
  let retryTargetUrl = '';
  let pollTimer = null;
  let watchTimer = null;
  let pendingUrl = '';
  let pendingUrlIsRetry = false;
  let acceptingComments = false;
  let startWaiters = [];

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (value) => {
          if (chrome.runtime.lastError) resolve({});
          else resolve(value || {});
        });
      } catch (e) {
        resolve({});
      }
    });
  }

  function storageSet(value) {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set(value, () => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve();
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  function snapshot() {
    return {
      recording: state.recording,
      pageRecording: state.pageRecording,
      startedAt: state.startedAt,
      endedAt: state.endedAt,
      roomId: state.roomId,
      url: state.url,
      flvUrl: state.flvUrl,
      streamActive: state.streamActive,
      sessionId: state.sessionId,
      autoRetry: state.autoRetry,
      segments: state.segments,
      currentSegId: state.currentSegId,
      tabId: state.tabId,
      channel: 'download',
      bytes: state.bytes,
      writtenBytes: state.writtenBytes,
      commentCount: state.commentCount,
      downloads: state.downloads.slice(-MAX_DOWNLOAD_RECORDS),
      pendingDownloads: pendingDownloads.map((item) => ({ info: item.info, url: item.url })),
      lastError: state.lastError,
      contentReady: state.contentReady,
      commentStorageError: state.commentStorageError,
      lastDataAt: state.lastDataAt,
      lastReloadAt: state.lastReloadAt
    };
  }

  function persistSoon() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistNow();
    }, 800);
  }

  async function persistNow() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const value = {
      [RUNTIME_KEY]: snapshot(),
      [COMMENTS_KEY]: comments
    };
    persistQueue = persistQueue.catch(() => {}).then(() => storageSet(value));
    try {
      await persistQueue;
    } catch (e) {
      state.commentStorageError = true;
    }
  }

  function safeName(value, fallback) {
    const result = String(value || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    return result || fallback;
  }

  function isLivestreamUrl(url) {
    try {
      const parsed = new URL(url || '');
      const host = parsed.hostname.toLowerCase();
      return (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com')) &&
        parsed.pathname.toLowerCase().startsWith('/livestream/');
    } catch (e) {
      return false;
    }
  }

  function roomFromUrl(url) {
    const match = String(url || '').match(/\/livestream\/([^/?#]+)/i);
    return match ? safeName(match[1], 'room') : '';
  }

  function setPageUrl(url) {
    if (!url) return;
    state.url = String(url);
    const room = roomFromUrl(state.url);
    if (room) state.roomId = room;
  }

  function stampOf(ms) {
    const d = new Date(ms || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  function normalizeFilename(value) {
    return String(value || '').replace(/\\/g, '/');
  }

  function currentSegment() {
    return state.segments[state.segments.length - 1] || null;
  }

  function segmentFolder(seg) {
    if (seg.folder) return seg.folder;
    const room = safeName(state.roomId, 'room');
    const base = `${stampOf(seg.startedAt || Date.now())}_${room}`;
    const used = new Set(state.segments.map((item) => item.folder).filter(Boolean));
    let folder = base;
    let suffix = 2;
    while (used.has(folder)) folder = `${base}-${suffix++}`;
    seg.folder = folder;
    return folder;
  }

  function openSegment(url) {
    const seg = {
      segId: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: Date.now(),
      endedAt: 0,
      url: String(url || ''),
      folder: '',
      bytes: 0,
      downloadId: null,
      filename: '',
      state: 'starting',
      error: ''
    };
    state.segments.push(seg);
    state.currentSegId = seg.segId;
    segmentFolder(seg);
    persistSoon();
    return seg;
  }

  function closeSegment(reason) {
    const seg = currentSegment();
    if (seg && !seg.endedAt) {
      seg.endedAt = Date.now();
      if (reason && !seg.error) seg.error = reason;
    }
    persistSoon();
  }

  function findDownload(id) {
    return state.downloads.find((item) => item.id === id) || null;
  }

  function videoDownloads(sessionId) {
    const sid = sessionId || state.sessionId;
    return state.downloads.filter((item) => item.kind === 'video' && item.sessionId === sid);
  }

  function activeVideo(sessionId) {
    return videoDownloads(sessionId).find((item) => item.state === 'in_progress' && !item.stalled) || null;
  }

  function pendingVideo(url) {
    return pendingDownloads.some((item) => (
      item.info.kind === 'video' &&
      item.info.sessionId === state.sessionId &&
      item.url === String(url)
    ));
  }

  function findVideo(url, sessionId) {
    return videoDownloads(sessionId).find((item) => item.sourceUrl === String(url)) || null;
  }

  function trimDownloads() {
    if (state.downloads.length <= MAX_DOWNLOAD_RECORDS) return;
    const removable = state.downloads
      .filter((item) => item.state !== 'in_progress')
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    while (state.downloads.length > MAX_DOWNLOAD_RECORDS && removable.length > 0) {
      const item = removable.shift();
      const index = state.downloads.indexOf(item);
      if (index >= 0) state.downloads.splice(index, 1);
    }
  }

  function recomputeBytes() {
    state.bytes = videoDownloads().reduce((sum, item) => sum + (Number(item.bytesReceived) || 0), 0);
    state.writtenBytes = state.bytes;
    for (const seg of state.segments) {
      const item = seg.downloadId == null ? null : findDownload(seg.downloadId);
      if (!item) continue;
      seg.bytes = Number(item.bytesReceived) || 0;
      seg.state = item.state || seg.state;
      seg.error = item.error || seg.error || '';
      seg.filename = item.filename || seg.filename;
    }
  }

  function getDownload(id) {
    return new Promise((resolve) => {
      try {
        chrome.downloads.search({ id }, (items) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(items && items[0] ? items[0] : null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function searchDownloads(query) {
    return new Promise((resolve) => {
      try {
        chrome.downloads.search(query, (items) => {
          if (chrome.runtime.lastError) resolve([]);
          else resolve(items || []);
        });
      } catch (e) {
        resolve([]);
      }
    });
  }

  function mergeDownloadItem(info, item) {
    if (!info || !item) return;
    info.state = item.state || info.state;
    if (item.error) info.error = item.error;
    else if (!info.stalled) info.error = '';
    info.filename = item.filename || info.filename;
    info.finalUrl = item.finalUrl || info.finalUrl || '';
    const nextBytes = Number(item.bytesReceived) || 0;
    if (!info.lastProgressAt) info.lastProgressAt = Date.now();
    if (!info.stalled && nextBytes > (Number(info.bytesReceived) || 0)) {
      info.lastProgressAt = Date.now();
      if (info.sessionId === state.sessionId) state.lastDataAt = Date.now();
    }
    info.bytesReceived = nextBytes;
    info.totalBytes = Number(item.totalBytes) >= 0 ? Number(item.totalBytes) : -1;
    info.fileSize = Number(item.fileSize) >= 0 ? Number(item.fileSize) : -1;
    info.exists = item.exists !== false;
    info.startTime = item.startTime || info.startTime || '';
    info.endTime = item.endTime || info.endTime || '';
    info.updatedAt = Date.now();
    recomputeBytes();
    persistSoon();
  }

  function handleStalledDownload(info) {
    if (!info || info.kind !== 'video' || info.state !== 'in_progress' || info.stalled) return;
    if (Date.now() - (info.lastProgressAt || Date.now()) < DOWNLOAD_STALL_MS) return;
    info.stalled = true;
    info.error = '下载超过 10 秒没有新数据，保留原任务并创建重试任务';
    state.streamActive = !!activeVideo();
    persistSoon();
    if (state.recording && state.autoRetry && !activeVideo()) scheduleRetry(info.sourceUrl);
  }

  async function refreshDownload(id) {
    const item = await getDownload(id);
    const info = findDownload(id);
    if (!item) {
      if (info && info.state === 'in_progress') {
        info.state = 'missing';
        info.error = '浏览器下载记录不存在，未自动取消或删除本地文件';
        info.updatedAt = Date.now();
        persistSoon();
      }
      return null;
    }
    mergeDownloadItem(info, item);
    handleStalledDownload(info);
    handleVideoTerminal(info);
    return item;
  }

  async function refreshDownloads() {
    const ids = state.downloads
      .filter((item) => item.state === 'in_progress' || item.sessionId === state.sessionId)
      .map((item) => item.id)
      .filter((id) => id != null);
    await Promise.all(ids.map((id) => refreshDownload(id)));
    recomputeBytes();
    persistSoon();
    return state.downloads;
  }

  function startDownloadPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      void refreshDownloads();
      if (!state.downloads.some((item) => item.state === 'in_progress') && pendingDownloads.length === 0) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }, DOWNLOAD_POLL_MS);
  }

  function stopDownloadPollingIfIdle() {
    if (state.downloads.some((item) => item.state === 'in_progress') || pendingDownloads.length > 0) return;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function createBrowserDownload(options) {
    return new Promise((resolve, reject) => {
      try {
        chrome.downloads.download(options, (id) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (id == null) {
            reject(new Error('浏览器没有返回下载任务 ID'));
            return;
          }
          resolve(id);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  async function createTrackedDownload(url, filename, kind, seg) {
    const info = {
      id: null,
      kind,
      sessionId: state.sessionId,
      segId: seg ? seg.segId : '',
      sourceUrl: kind === 'video' ? String(url || '') : '',
      url: kind === 'video' ? String(url || '') : '',
      filename,
      state: 'starting',
      error: '',
      bytesReceived: 0,
      totalBytes: -1,
      fileSize: -1,
      exists: true,
      startTime: new Date().toISOString(),
      endTime: '',
      updatedAt: Date.now(),
      terminalHandled: '',
      lastProgressAt: Date.now(),
      stalled: false
    };
    pendingDownloads.push({ info, url: String(url || '') });
    await persistNow();
    try {
      const id = await createBrowserDownload({
        url,
        filename,
        conflictAction: 'uniquify',
        saveAs: false
      });
      const pendingIndex = pendingDownloads.findIndex((item) => item.info === info);
      if (pendingIndex >= 0) pendingDownloads.splice(pendingIndex, 1);
      const existing = findDownload(id);
      if (existing) {
        existing.kind = kind;
        existing.sessionId = info.sessionId;
        existing.segId = info.segId;
        existing.sourceUrl = info.sourceUrl;
        existing.url = info.url;
        existing.filename = existing.filename || filename;
        if (seg && kind === 'video') {
          seg.downloadId = id;
          seg.filename = existing.filename;
          seg.state = existing.state;
        }
        await refreshDownload(id);
        return existing;
      }
      info.id = id;
      info.state = 'in_progress';
      state.downloads.push(info);
      trimDownloads();
      if (seg && kind === 'video') {
        seg.downloadId = id;
        seg.filename = filename;
        seg.state = 'in_progress';
      }
      await persistNow();
      startDownloadPolling();
      void refreshDownload(id);
      return info;
    } catch (e) {
      const pendingIndex = pendingDownloads.findIndex((item) => item.info === info);
      if (pendingIndex >= 0) pendingDownloads.splice(pendingIndex, 1);
      const message = (e && e.message) || String(e);
      info.state = 'interrupted';
      info.error = message;
      state.lastError = message;
      if (seg && kind === 'video') {
        seg.state = 'interrupted';
        seg.error = message;
        seg.endedAt = seg.endedAt || Date.now();
      }
      state.downloads.push(info);
      trimDownloads();
      await persistNow();
      return null;
    }
  }

  function clearRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryTargetUrl = '';
  }

  function scheduleRetry(url) {
    if (!state.recording || !state.autoRetry || !url) return;
    if (retryTimer && retryTargetUrl === String(url)) return;
    clearRetry();
    retryTargetUrl = String(url);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryTargetUrl = '';
      if (!state.recording) return;
      requestLatestUrl();
      scheduleUrl(url, true);
    }, RETRY_DELAY_MS);
  }

  function scheduleUrl(url, isRetry) {
    if (!state.recording || !url) return;
    const target = String(url);
    state.flvUrl = target;
    if (!isRetry && retryTimer && retryTargetUrl !== target) clearRetry();
    const active = activeVideo();
    if (active || pendingVideo(target)) {
      state.streamActive = true;
      persistSoon();
      return;
    }
    pendingUrl = target;
    pendingUrlIsRetry = !!isRetry;
    if (urlTimer) clearTimeout(urlTimer);
    urlTimer = setTimeout(() => {
      urlTimer = null;
      const nextUrl = pendingUrl;
      const retry = pendingUrlIsRetry;
      pendingUrl = '';
      pendingUrlIsRetry = false;
      void enqueueVideo(nextUrl, retry);
    }, URL_DEBOUNCE_MS);
  }

  function enqueueVideo(url, isRetry) {
    const operation = videoQueue
      .catch(() => {})
      .then(() => startVideoNow(url, isRetry));
    videoQueue = operation.catch(() => {});
    return operation;
  }

  async function startVideoNow(url, isRetry) {
    if (!state.recording || !url) return null;
    const target = String(url);
    const active = activeVideo();
    if (active || pendingVideo(target)) {
      state.flvUrl = target;
      state.streamActive = true;
      persistSoon();
      return active;
    }
    const previous = findVideo(target);
    if (previous && previous.state === 'complete' && !isRetry) {
      state.flvUrl = target;
      state.streamActive = false;
      persistSoon();
      return previous;
    }

    let seg = currentSegment();
    if (!seg || seg.downloadId != null || seg.endedAt) {
      if (seg && !seg.endedAt) closeSegment(isRetry ? 'stream-retry' : 'stream-switched');
      seg = openSegment(target);
    } else {
      seg.url = target;
    }
    state.flvUrl = target;
    state.streamActive = true;
    segmentFolder(seg);
    const item = await createTrackedDownload(target, `${seg.folder}/video.flv`, 'video', seg);
    if (!item) state.streamActive = !!activeVideo();
    return item;
  }

  function fromRecordingTab(sender) {
    const senderTabId = sender && sender.tab ? sender.tab.id : null;
    return senderTabId != null && (state.tabId == null || senderTabId === state.tabId);
  }

  function forwardToContent(message, tabId) {
    return new Promise((resolve) => {
      if (tabId == null) {
        resolve(null);
        return;
      }
      try {
        chrome.tabs.sendMessage(tabId, { target: NS, ...message }, { frameId: 0 }, (response) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(response || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function getTab(tabId) {
    return new Promise((resolve) => {
      try {
        chrome.tabs.get(tabId, (tab) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(tab || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function ensureContent(tabId) {
    const ping = await forwardToContent({ type: 'ping' }, tabId);
    if (ping && ping.ok) {
      state.contentReady = true;
      return { ok: true, injected: false };
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        files: ['content_main.js']
      });
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: ['content.js']
      });
      await delay(120);
      const secondPing = await forwardToContent({ type: 'ping' }, tabId);
      if (secondPing && secondPing.ok) {
        state.contentReady = true;
        return { ok: true, injected: true };
      }
      return { ok: false, error: '内容脚本未响应' };
    } catch (e) {
      return { ok: false, error: (e && e.message) || '无法注入页面脚本' };
    }
  }

  function waitForPageStart(tabId) {
    if (state.pageRecording && state.tabId === tabId) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = { tabId, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        startWaiters = startWaiters.filter((item) => item !== waiter);
        resolve(false);
      }, START_TIMEOUT_MS);
      startWaiters.push(waiter);
    });
  }

  function resolvePageStart(tabId) {
    const remaining = [];
    for (const waiter of startWaiters) {
      if (waiter.tabId === tabId) {
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      } else {
        remaining.push(waiter);
      }
    }
    startWaiters = remaining;
  }

  function cancelPageStartWaiters(tabId) {
    const remaining = [];
    for (const waiter of startWaiters) {
      if (waiter.tabId === tabId) {
        clearTimeout(waiter.timer);
        waiter.resolve(false);
      } else {
        remaining.push(waiter);
      }
    }
    startWaiters = remaining;
  }

  async function startRecording(tabId) {
    if (startOperation) return startOperation;
    startOperation = (async () => {
      if (stopOperation) await stopOperation;
      const tab = tabId == null ? null : await getTab(tabId);
      if (!tab || !isLivestreamUrl(tab.url)) return { ok: false, error: '当前标签页不是小红书直播间' };
      if (state.recording) {
        if (state.tabId !== tabId) return { ok: false, error: '已有其他标签页正在录制' };
        const ready = await ensureContent(tabId);
        if (!ready.ok) return ready;
        state.pageRecording = false;
        const startedPromise = waitForPageStart(tabId);
        const response = await forwardToContent({ type: 'start' }, tabId);
        if (!response || response.ok === false) {
          cancelPageStartWaiters(tabId);
          return { ok: false, error: '页面没有接受开始录制指令' };
        }
        return (await startedPromise)
          ? { ok: true, resumed: true }
          : { ok: false, error: '页面没有确认开始录制' };
      }

      state.recording = true;
      state.pageRecording = false;
      state.startedAt = Date.now();
      state.endedAt = 0;
      state.roomId = roomFromUrl(tab.url) || 'room';
      state.url = tab.url;
      state.flvUrl = '';
      state.streamActive = false;
      state.sessionId = `s-${state.startedAt}-${Math.random().toString(36).slice(2, 8)}`;
      state.segments = [];
      state.currentSegId = '';
      state.tabId = tabId;
      state.bytes = 0;
      state.writtenBytes = 0;
      state.commentCount = 0;
      state.lastError = '';
      state.contentReady = false;
      state.commentStorageError = false;
      state.lastDataAt = Date.now();
      state.lastReloadAt = 0;
      comments = [];
      commentKeys = new Set();
      pendingUrl = '';
      pendingUrlIsRetry = false;
      clearRetry();
      if (urlTimer) {
        clearTimeout(urlTimer);
        urlTimer = null;
      }
      openSegment('');
      await persistNow();

      const ready = await ensureContent(tabId);
      if (!ready.ok) {
        state.recording = false;
        state.lastError = ready.error || '页面脚本不可用';
        await persistNow();
        return ready;
      }
      const startedPromise = waitForPageStart(tabId);
      const response = await forwardToContent({ type: 'start' }, tabId);
      if (!response || response.ok === false) {
        cancelPageStartWaiters(tabId);
        state.recording = false;
        state.lastError = '页面没有接受开始录制指令';
        await persistNow();
        return { ok: false, error: state.lastError };
      }
      if (!(await startedPromise)) {
        state.recording = false;
        state.lastError = '页面没有确认开始录制，请刷新直播间后重试';
        cancelPageStartWaiters(tabId);
        await forwardToContent({ type: 'stop' }, tabId);
        await persistNow();
        return { ok: false, error: state.lastError };
      }
      startDownloadPolling();
      startStreamWatch();
      return { ok: true, pending: true };
    })().finally(() => {
      startOperation = null;
    });
    return startOperation;
  }

  function stopStreamWatch() {
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  }

  function startStreamWatch() {
    stopStreamWatch();
    watchTimer = setInterval(() => {
      if (!state.recording || !state.autoRetry) return;
      if (activeVideo() || pendingDownloads.some((item) => item.info.kind === 'video')) return;
      const lastData = state.lastDataAt || state.startedAt || Date.now();
      if (Date.now() - lastData < NO_DATA_RELOAD_MS) return;
      if (state.tabId == null || Date.now() - state.lastReloadAt < RELOAD_MIN_INTERVAL) return;
      state.lastReloadAt = Date.now();
      persistSoon();
      try {
        chrome.tabs.reload(state.tabId, { bypassCache: true });
      } catch (e) {
        state.lastError = (e && e.message) || '刷新直播间失败';
        persistSoon();
      }
    }, WATCH_CHECK_MS);
  }

  function commentsForSegment(seg) {
    const base = seg && seg.startedAt ? seg.startedAt : state.startedAt;
    return comments
      .filter((item) => item.sessionId === state.sessionId && item.segId === (seg && seg.segId))
      .map((item) => ({ ...item, relative_ms: Math.max(0, (item.capture_time_ms || base) - base) }))
      .sort((a, b) => (a.capture_time_ms || 0) - (b.capture_time_ms || 0));
  }

  function assTime(ms) {
    const total = Math.max(0, Math.floor(ms));
    const p = (n, w) => String(n).padStart(w, '0');
    return `${p(Math.floor(total / 3600000), 1)}:${p(Math.floor((total % 3600000) / 60000), 2)}:${p(Math.floor((total % 60000) / 1000), 2)}.${p(Math.floor((total % 1000) / 10), 2)}`;
  }

  function srtTime(ms) {
    const total = Math.max(0, Math.floor(ms));
    const p = (n, w) => String(n).padStart(w, '0');
    return `${p(Math.floor(total / 3600000), 2)}:${p(Math.floor((total % 3600000) / 60000), 2)}:${p(Math.floor((total % 60000) / 1000), 2)},${p(total % 1000, 3)}`;
  }

  function buildAss(items) {
    const esc = (text) => String(text).replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\n/g, '\\N');
    const lines = [
      '[Script Info]', 'ScriptType: v4.00+', 'Collisions: Normal',
      'PlayResX: 1080', 'PlayResY: 1920', 'WrapStyle: 2', 'ScaledBorderAndShadow: yes', '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Danmaku,Microsoft YaHei,42,&H00FFFFFF,&H00FFFFFF,&H00324146,&H66000000,0,0,0,0,100,100,0,0,1,2.4,0,7,0,0,0,1', '',
      '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
    ];
    for (const item of items) {
      const start = Math.max(0, item.relative_ms || 0);
      lines.push(`Dialogue: 0,${assTime(start)},${assTime(start + 8000)},Danmaku,,0,0,0,,{\\move(1080,140,-600,140)}${esc(item.text)}`);
    }
    return lines.join('\n');
  }

  function buildSrt(items) {
    const lines = [];
    let index = 1;
    for (const item of items) {
      const start = Math.max(0, item.relative_ms || 0);
      const who = item.nickname ? `${item.nickname}: ` : '';
      lines.push(String(index), `${srtTime(start)} --> ${srtTime(start + 3000)}`, `${who}${item.text}`, '');
      index += 1;
    }
    return lines.join('\n');
  }

  function buildJsonl(items) {
    return items.map((item) => JSON.stringify({
      relative_ms: item.relative_ms,
      capture_time_ms: item.capture_time_ms,
      server_time: item.server_time,
      room_id: state.roomId || 'room',
      msg_id: item.msg_id,
      comment_id: item.comment_id,
      nickname: item.nickname,
      user_id: item.user_id,
      text: item.text
    })).join('\n');
  }

  function textDataUrl(text, mime) {
    const bytes = new TextEncoder().encode(String(text));
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return `data:${mime};base64,${btoa(binary)}`;
  }

  async function downloadCommentFiles() {
    let created = 0;
    for (const seg of state.segments) {
      const items = commentsForSegment(seg);
      if (items.length === 0) continue;
      const folder = segmentFolder(seg);
      const files = [
        ['comments.jsonl', buildJsonl(items), 'application/x-ndjson'],
        ['comments.ass', buildAss(items), 'text/plain;charset=utf-8'],
        ['comments.srt', buildSrt(items), 'text/plain;charset=utf-8']
      ];
      for (const [name, text, mime] of files) {
        const item = await createTrackedDownload(textDataUrl(text, mime), `${folder}/${name}`, 'comment', seg);
        if (item) created += 1;
      }
    }
    return created;
  }

  async function stopRecording() {
    if (stopOperation) return stopOperation;
    stopOperation = (async () => {
      const tabId = state.tabId;
      acceptingComments = true;
      state.recording = false;
      state.pageRecording = false;
      state.streamActive = false;
      state.endedAt = Date.now();
      stopStreamWatch();
      clearRetry();
      if (urlTimer) {
        clearTimeout(urlTimer);
        urlTimer = null;
      }
      pendingUrl = '';
      pendingUrlIsRetry = false;
      // 不能取消直播下载，否则 Chrome 会删除未完成的 .crdownload 文件。
      await persistNow();
      await forwardToContent({ type: 'stop' }, tabId);
      closeSegment('recording-stopped');
      await delay(STOP_COMMENT_WAIT_MS);
      const commentFiles = await downloadCommentFiles();
      acceptingComments = false;
      await refreshDownloads();
      await persistNow();
      const activeDownloads = videoDownloads().filter((item) => item.state === 'in_progress' && !item.stalled);
      return {
        ok: true,
        recording: false,
        bytes: state.bytes,
        writtenBytes: state.writtenBytes,
        commentCount: state.commentCount,
        commentFiles,
        channel: 'download',
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        roomId: state.roomId,
        flvUrl: state.flvUrl,
        segments: state.segments,
        downloads: state.downloads,
        activeDownloads,
        warning: activeDownloads.length > 0
          ? '视频下载仍在浏览器中进行，未自动取消；请在下载完成后查看文件'
          : ''
      };
    })().finally(() => {
      stopOperation = null;
    });
    return stopOperation;
  }

  function handleComments(list) {
    if ((!state.recording && !acceptingComments) || !Array.isArray(list)) return;
    for (const raw of list) {
      if (!raw || typeof raw.text !== 'string' || !raw.text) continue;
      const capture = Number(raw.capture_time_ms) || Date.now();
      const key = String(raw.msg_id || raw.comment_id || `${capture}:${raw.nickname || ''}:${raw.text}`);
      if (commentKeys.has(key)) continue;
      commentKeys.add(key);
      comments.push({
        msg_id: String(raw.msg_id || ''),
        comment_id: String(raw.comment_id || ''),
        nickname: String(raw.nickname || ''),
        user_id: String(raw.user_id || ''),
        text: raw.text,
        server_time: raw.server_time || capture,
        capture_time_ms: capture,
        sessionId: state.sessionId,
        segId: state.currentSegId || ''
      });
    }
    state.commentCount = comments.length;
    persistSoon();
  }

  function stateResponse() {
    recomputeBytes();
    return {
      ok: true,
      recording: state.recording,
      startedAt: state.startedAt,
      endedAt: state.endedAt,
      roomId: state.roomId,
      url: state.url,
      flvUrl: state.flvUrl,
      streamActive: state.streamActive,
      autoRetry: state.autoRetry,
      segmentCount: state.segments.length,
      channel: 'download',
      tabId: state.tabId,
      contentReady: state.contentReady,
      pageRecording: state.pageRecording,
      bytes: state.bytes,
      writtenBytes: state.writtenBytes,
      commentCount: state.commentCount,
      lastError: state.lastError,
      downloads: state.downloads,
      activeDownloads: videoDownloads().filter((item) => item.state === 'in_progress' && !item.stalled)
    };
  }

  function retryAllowed(info) {
    const error = String(info && info.error || '');
    return !/USER_CANCELED|USER_SHUTDOWN|FILE_ACCESS_DENIED|FILE_NO_SPACE|FILE_BLOCKED|FILE_VIRUS_INFECTED|FILE_SECURITY_CHECK_FAILED/i.test(error);
  }

  function handleVideoTerminal(info) {
    if (!info || info.kind !== 'video' || info.sessionId !== state.sessionId) return;
    if (info.state !== 'complete' && info.state !== 'interrupted') return;
    if (info.terminalHandled === info.state) return;
    info.terminalHandled = info.state;
    state.streamActive = !!activeVideo();
    if (!state.recording || !state.autoRetry) {
      persistSoon();
      return;
    }
    if (info.state === 'complete' && info.totalBytes >= 0 && info.bytesReceived >= info.totalBytes) {
      // 有明确完整长度并已全部接收的文件，不重复创建下载。
      persistSoon();
      return;
    }
    const retry = () => {
      const current = findDownload(info.id);
      if (!current || current.state !== info.state || !state.recording || !state.autoRetry) return;
      if (!retryAllowed(current)) {
        state.lastError = current.error || '浏览器下载已中断';
        persistSoon();
        return;
      }
      if (activeVideo()) {
        state.streamActive = true;
        persistSoon();
        return;
      }
      requestLatestUrl();
      scheduleRetry(state.flvUrl || current.sourceUrl);
    };
    if (info.state === 'interrupted') setTimeout(() => { void refreshDownload(info.id).then(retry); }, 500);
    else retry();
  }

  function adoptCreatedDownload(item) {
    if (!item || item.id == null) return;
    if (item.byExtensionId && item.byExtensionId !== chrome.runtime.id) return;
    if (findDownload(item.id)) {
      mergeDownloadItem(findDownload(item.id), item);
      handleVideoTerminal(findDownload(item.id));
      return;
    }
    const actual = normalizeFilename(item.filename);
    const index = pendingDownloads.findIndex((pending) => {
      const expected = normalizeFilename(pending.info.filename);
      return pending.url === item.url || (expected && actual.endsWith(expected));
    });
    if (index < 0) return;
    const pending = pendingDownloads.splice(index, 1)[0];
    const info = pending.info;
    info.id = item.id;
    info.state = item.state || 'in_progress';
    info.filename = item.filename || info.filename;
    state.downloads.push(info);
    trimDownloads();
    const seg = state.segments.find((entry) => entry.segId === info.segId);
    if (seg && info.kind === 'video') {
      seg.downloadId = info.id;
      seg.filename = info.filename;
      seg.state = info.state;
    }
    mergeDownloadItem(info, item);
    startDownloadPolling();
    void refreshDownload(info.id);
    persistSoon();
  }

  function handleDownloadChanged(delta) {
    const info = findDownload(delta && delta.id);
    if (!info) return;
    if (delta.state && delta.state.current) info.state = delta.state.current;
    if (delta.error && delta.error.current) info.error = delta.error.current;
    if (delta.filename && delta.filename.current) info.filename = delta.filename.current;
    info.updatedAt = Date.now();
    recomputeBytes();
    persistSoon();
    const seg = state.segments.find((item) => item.downloadId === info.id);
    if (seg) {
      seg.state = info.state;
      seg.error = info.error || seg.error || '';
      seg.filename = info.filename || seg.filename;
      if (info.state === 'complete' || info.state === 'interrupted') seg.endedAt = seg.endedAt || Date.now();
    }
    handleVideoTerminal(info);
    stopDownloadPollingIfIdle();
  }

  chrome.downloads.onCreated.addListener(adoptCreatedDownload);
  chrome.downloads.onChanged.addListener(handleDownloadChanged);
  chrome.downloads.onErased.addListener((id) => {
    const info = findDownload(id);
    if (!info) return;
    info.state = 'erased';
    info.exists = false;
    info.updatedAt = Date.now();
    persistSoon();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[AUTO_RETRY_KEY]) return;
    state.autoRetry = changes[AUTO_RETRY_KEY].newValue !== false;
    if (!state.autoRetry) clearRetry();
    persistSoon();
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    if (state.recording && state.tabId === tabId) void stopRecording();
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!state.recording || state.tabId !== tabId || !changeInfo.url) return;
    const oldRoom = roomFromUrl(state.url);
    const newRoom = roomFromUrl(changeInfo.url);
    if (!newRoom || (oldRoom && oldRoom !== newRoom)) {
      void stopRecording();
      return;
    }
    setPageUrl(changeInfo.url);
    persistSoon();
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== BG) return;
    const type = message.type;

    if (type === 'get-state') {
      void restorePromise.then(() => refreshDownloads()).then(() => {
        const response = stateResponse();
        if (sender && sender.tab && state.tabId != null && sender.tab.id !== state.tabId) {
          response.recording = false;
          response.pageRecording = false;
          response.streamActive = false;
        }
        sendResponse(response);
      }).catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    if (type === 'start') {
      void restorePromise.then(() => startRecording(message.tabId)).then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    if (type === 'stop-export' || type === 'record-stopped') {
      if (type === 'record-stopped' && !fromRecordingTab(sender)) {
        sendResponse({ ok: true, ignored: true });
        return;
      }
      if (type === 'record-stopped' && !state.recording) {
        sendResponse({ ok: true, ignored: true });
        return;
      }
      void restorePromise.then(() => stopRecording()).then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    if (type === 'comments') {
      if (fromRecordingTab(sender)) handleComments(message.comments || []);
      sendResponse({ ok: true });
      return;
    }

    if (type === 'flv-url') {
      if (fromRecordingTab(sender) && state.recording && message.url) {
        scheduleUrl(String(message.url), false);
        sendResponse({ ok: true, accepted: true });
      } else {
        sendResponse({ ok: true, ignored: true });
      }
      return;
    }

    if (type === 'record-started') {
      if (!fromRecordingTab(sender)) {
        sendResponse({ ok: true, ignored: true });
        return;
      }
      if (!state.recording) {
        sendResponse({ ok: false, error: '后台未处于录制状态' });
        return;
      }
      state.pageRecording = true;
      state.contentReady = true;
      if (sender && sender.tab) {
        state.tabId = sender.tab.id;
        setPageUrl(sender.tab.url || state.url);
      }
      resolvePageStart(state.tabId);
      if (!activeVideo() && state.flvUrl) scheduleUrl(state.flvUrl, true);
      persistSoon();
      sendResponse({ ok: true });
      return;
    }

    if (type === 'content-ready') {
      if (sender && sender.tab && (state.tabId == null || sender.tab.id === state.tabId)) state.contentReady = true;
      sendResponse({ ok: true });
      return;
    }

    if (type === 'stream-start') {
      state.streamActive = true;
      sendResponse({ ok: true });
      return;
    }

    if (type === 'stream-end') {
      state.streamActive = false;
      sendResponse({ ok: true });
      return;
    }

    if (type === 'guess-room') {
      setPageUrl(message.url || '');
      sendResponse({ ok: true, roomId: state.roomId });
      return;
    }

    if (type === 'open-folder') {
      try {
        chrome.downloads.showDefaultFolder();
        sendResponse({ ok: true, mode: 'default' });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) || '无法打开浏览器下载文件夹' });
      }
      return;
    }

    if (type === 'clear-runtime') {
      if (startOperation || stopOperation || state.recording || pendingDownloads.length > 0 || state.downloads.some((item) => item.state === 'in_progress')) {
        sendResponse({ ok: false, error: '仍有下载进行中，不能清理插件记录' });
        return;
      }
      comments = [];
      commentKeys = new Set();
      state.downloads = [];
      state.segments = [];
      state.currentSegId = '';
      state.commentCount = 0;
      state.bytes = 0;
      state.writtenBytes = 0;
      state.flvUrl = '';
      state.streamActive = false;
      state.lastError = '';
      void storageSet({ [RUNTIME_KEY]: snapshot(), [COMMENTS_KEY]: [] })
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    if (type === 'log') {
      console.log('[xhs-rec]', message.message || '');
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: 'unknown' });
  });

  async function reconcilePendingDownloads() {
    if (pendingDownloads.length === 0) return;
    const active = (await searchDownloads({ state: 'in_progress', orderBy: ['-startTime'], limit: 100 }))
      .filter((item) => !item.byExtensionId || item.byExtensionId === chrome.runtime.id);
    for (const pending of pendingDownloads.slice()) {
      const expected = normalizeFilename(pending.info.filename);
      const item = active.find((entry) => (
        entry.url === pending.url || (expected && normalizeFilename(entry.filename).endsWith(expected))
      ));
      if (item) adoptCreatedDownload(item);
    }
  }

  async function restore() {
    const stored = await storageGet([RUNTIME_KEY, COMMENTS_KEY, AUTO_RETRY_KEY]);
    const saved = stored && stored[RUNTIME_KEY];
    if (saved && typeof saved === 'object') {
      Object.assign(state, saved);
      state.channel = 'download';
      state.downloads = Array.isArray(saved.downloads) ? saved.downloads : [];
      state.segments = Array.isArray(saved.segments) ? saved.segments : [];
      state.recording = saved.recording === true;
      state.pageRecording = false;
      state.streamActive = false;
      pendingDownloads = Array.isArray(saved.pendingDownloads) ? saved.pendingDownloads : [];
    }
    state.autoRetry = stored && stored[AUTO_RETRY_KEY] === false ? false : state.autoRetry !== false;
    comments = Array.isArray(stored && stored[COMMENTS_KEY]) ? stored[COMMENTS_KEY] : [];
    commentKeys = new Set(comments.map((item) => String(item.msg_id || item.comment_id || `${item.capture_time_ms}:${item.text}`)));
    state.commentCount = comments.length;
    await reconcilePendingDownloads();
    if (state.downloads.length > 0 || pendingDownloads.length > 0) await refreshDownloads();
    if (state.downloads.some((item) => item.state === 'in_progress') || pendingDownloads.length > 0) startDownloadPolling();
    if (state.recording) {
      startStreamWatch();
      state.streamActive = !!activeVideo();
      if (!state.streamActive && state.autoRetry && state.tabId != null) {
        requestLatestUrl();
        if (state.flvUrl) scheduleRetry(state.flvUrl);
      }
    }
    await persistNow();
  }

  restorePromise = restore().catch((e) => {
    state.lastError = (e && e.message) || String(e);
  });
})();
