// xhs-live-recorder - background_final.js
// v4.1.0: 纯 chrome.downloads 方案。
// 视频二进制不经过消息通道，不使用 IndexedDB，不使用 File System Access API。
// 重复 URL、换签名、断流重试和页面刷新不会取消已有下载。
(() => {
  'use strict';

  const NS = 'xhs-live-recorder';
  const BG = 'xhs-live-recorder-bg';
  const RUNTIME_KEY = 'xhsRecorderRuntimeV410';
  const COMMENTS_KEY = 'xhsRecorderCommentsV410';
  const AUTO_RETRY_KEY = 'autoRetry';

  const URL_DEBOUNCE_MS = 350;
  const DOWNLOAD_POLL_MS = 1000;
  const DOWNLOAD_STALL_MS = 10000;
  const RETRY_DELAY_MS = 5000;
  const INTERRUPTED_CHECK_MS = 500;
  const START_TIMEOUT_MS = 5000;
  const STOP_COMMENT_WAIT_MS = 700;
  const WATCH_CHECK_MS = 10000;
  const NO_DATA_RELOAD_MS = 30000;
  const RELOAD_MIN_INTERVAL_MS = 30000;
  const MAX_DOWNLOAD_RECORDS = 300;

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
    tabId: null,
    autoRetry: true,
    channel: 'download',
    bytes: 0,
    writtenBytes: 0,
    commentCount: 0,
    segments: [],
    currentSegId: '',
    downloads: [],
    pendingDownloads: [],
    lastError: '',
    contentReady: false,
    lastDataAt: 0,
    lastReloadAt: 0
  };

  let comments = [];
  let commentKeys = new Set();
  let persistTimer = null;
  let persistQueue = Promise.resolve();
  let restorePromise = Promise.resolve();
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
      tabId: state.tabId,
      autoRetry: state.autoRetry,
      channel: 'download',
      bytes: state.bytes,
      writtenBytes: state.writtenBytes,
      commentCount: state.commentCount,
      segments: state.segments,
      currentSegId: state.currentSegId,
      downloads: state.downloads.slice(-MAX_DOWNLOAD_RECORDS),
      pendingDownloads: state.pendingDownloads.slice(-MAX_DOWNLOAD_RECORDS),
      lastError: state.lastError,
      contentReady: state.contentReady,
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
      state.lastError = '插件状态保存失败：' + ((e && e.message) || e);
    }
  }

  function safeName(value, fallback) {
    const result = String(value || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    return result || fallback;
  }

  function roomFromUrl(url) {
    const match = String(url || '').match(/\/livestream\/([^/?#]+)/i);
    return match ? safeName(match[1], 'room') : '';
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
    const base = `${stampOf(seg.startedAt || Date.now())}_${safeName(state.roomId, 'room')}`;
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

  function sessionDownloads(sessionId) {
    const sid = sessionId || state.sessionId;
    return state.downloads.filter((item) => item.sessionId === sid);
  }

  function videoDownloads(sessionId) {
    return sessionDownloads(sessionId).filter((item) => item.kind === 'video');
  }

  function activeVideo(sessionId) {
    return videoDownloads(sessionId).find((item) => item.state === 'in_progress' && !item.stalled) || null;
  }

  function pendingVideo(url) {
    return state.pendingDownloads.some((item) => (
      item.kind === 'video' &&
      item.sessionId === state.sessionId &&
      item.sourceUrl === String(url)
    ));
  }

  function findVideo(url) {
    return videoDownloads().find((item) => item.sourceUrl === String(url)) || null;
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

  function mergeDownload(info, item) {
    if (!info || !item) return;
    const oldBytes = Number(info.bytesReceived) || 0;
    info.state = item.state || info.state;
    if (item.error) info.error = item.error;
    else if (!info.stalled) info.error = '';
    info.filename = item.filename || info.filename;
    info.finalUrl = item.finalUrl || info.finalUrl || '';
    info.bytesReceived = Number(item.bytesReceived) || 0;
    if (!info.lastProgressAt) info.lastProgressAt = Date.now();
    if (!info.stalled && info.bytesReceived > oldBytes) {
      info.lastProgressAt = Date.now();
      if (info.sessionId === state.sessionId) state.lastDataAt = Date.now();
    }
    info.totalBytes = Number(item.totalBytes) >= 0 ? Number(item.totalBytes) : -1;
    info.fileSize = Number(item.fileSize) >= 0 ? Number(item.fileSize) : -1;
    info.exists = item.exists !== false;
    info.startTime = item.startTime || info.startTime || '';
    info.endTime = item.endTime || info.endTime || '';
    info.updatedAt = Date.now();
    recomputeBytes();
    persistSoon();
  }

  function retryAllowed(info) {
    const error = String(info && info.error || '');
    return !/USER_CANCELED|USER_SHUTDOWN|FILE_ACCESS_DENIED|FILE_NO_SPACE|FILE_BLOCKED|FILE_VIRUS_INFECTED|FILE_SECURITY_CHECK_FAILED/i.test(error);
  }

  function handleStall(info) {
    if (!info || info.kind !== 'video' || info.sessionId !== state.sessionId) return;
    if (info.state !== 'in_progress' || info.stalled) return;
    if (Date.now() - (info.lastProgressAt || Date.now()) < DOWNLOAD_STALL_MS) return;
    info.stalled = true;
    info.error = '超过 10 秒没有新数据，保留原任务并创建重试任务';
    const seg = state.segments.find((item) => item.downloadId === info.id);
    if (seg && !seg.endedAt) {
      seg.endedAt = Date.now();
      seg.error = info.error;
    }
    state.streamActive = !!activeVideo();
    persistSoon();
    if (state.recording && state.autoRetry) {
      requestLatestUrl();
      scheduleRetry(state.flvUrl || info.sourceUrl);
    }
  }

  function handleVideoTerminal(info) {
    if (!info || info.kind !== 'video' || info.sessionId !== state.sessionId) return;
    if (info.state !== 'complete' && info.state !== 'interrupted') return;
    if (info.state === 'interrupted') {
      if (info.terminalHandled === 'interrupted' || info.terminalHandled === 'interrupted-pending') return;
      info.terminalHandled = 'interrupted-pending';
      setTimeout(() => {
        void refreshDownload(info.id).then(() => {
          const current = findDownload(info.id);
          if (!current || current.state !== 'interrupted') return;
          current.terminalHandled = 'interrupted';
          const seg = state.segments.find((item) => item.downloadId === current.id);
          if (seg && !seg.endedAt) seg.endedAt = Date.now();
          if (!state.recording || !state.autoRetry || !retryAllowed(current)) {
            if (state.recording && !retryAllowed(current)) state.lastError = current.error || '浏览器下载已中断';
            persistSoon();
            return;
          }
          if (!activeVideo()) {
            requestLatestUrl();
            scheduleRetry(state.flvUrl || current.sourceUrl);
          }
        });
      }, INTERRUPTED_CHECK_MS);
      return;
    }
    if (info.terminalHandled === 'complete' || info.terminalHandled === 'complete-pending') return;
    info.terminalHandled = 'complete-pending';
    setTimeout(() => {
      void refreshDownload(info.id).then(() => {
        const current = findDownload(info.id);
        if (!current || current.state !== 'complete') return;
        current.terminalHandled = 'complete';
        const seg = state.segments.find((item) => item.downloadId === current.id);
        if (seg && !seg.endedAt) seg.endedAt = Date.now();
        if (!state.recording || !state.autoRetry) {
          state.streamActive = false;
          persistSoon();
          return;
        }
        if (current.totalBytes >= 0 && current.bytesReceived >= current.totalBytes) {
          state.streamActive = false;
          persistSoon();
          return;
        }
        if (!activeVideo()) {
          requestLatestUrl();
          scheduleRetry(state.flvUrl || current.sourceUrl);
        }
      });
    }, INTERRUPTED_CHECK_MS);
  }

  async function refreshDownload(id) {
    const item = await getDownload(id);
    const info = findDownload(id);
    if (!item) {
      if (info && info.state === 'in_progress') {
        info.state = 'missing';
        info.error = '浏览器下载记录不存在，扩展未自动取消任务';
        info.updatedAt = Date.now();
        persistSoon();
      }
      return null;
    }
    mergeDownload(info, item);
    handleStall(info);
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

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      void refreshDownloads();
      if (!state.downloads.some((item) => item.state === 'in_progress') && state.pendingDownloads.length === 0) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }, DOWNLOAD_POLL_MS);
  }

  function stopPollingIfIdle() {
    if (state.downloads.some((item) => item.state === 'in_progress') || state.pendingDownloads.length > 0) return;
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
      startTime: '',
      endTime: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastProgressAt: Date.now(),
      terminalHandled: '',
      stalled: false
    };

    state.pendingDownloads.push(info);
    await persistNow();
    if (kind === 'video' && !state.recording) {
      state.pendingDownloads = state.pendingDownloads.filter((item) => item !== info);
      await persistNow();
      return null;
    }

    try {
      const id = await createBrowserDownload({
        url,
        filename,
        conflictAction: 'uniquify',
        saveAs: false
      });
      state.pendingDownloads = state.pendingDownloads.filter((item) => item !== info);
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
      state.lastError = '';
      await persistNow();
      startPolling();
      void refreshDownload(id);
      return info;
    } catch (e) {
      state.pendingDownloads = state.pendingDownloads.filter((item) => item !== info);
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
    const target = String(url);
    if (retryTimer && retryTargetUrl === target) return;
    clearRetry();
    retryTargetUrl = target;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryTargetUrl = '';
      if (!state.recording) return;
      requestLatestUrl();
      scheduleUrl(state.flvUrl || target, true);
    }, RETRY_DELAY_MS);
  }

  function scheduleUrl(url, isRetry) {
    if (!state.recording || !url) return;
    const target = String(url);
    state.flvUrl = target;
    if (!isRetry && retryTimer && retryTargetUrl !== target) clearRetry();
    if (activeVideo() || pendingVideo(target)) {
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
      const operation = videoQueue
        .catch(() => {})
        .then(() => startVideo(nextUrl, retry));
      videoQueue = operation.catch(() => {});
    }, URL_DEBOUNCE_MS);
  }

  async function startVideo(url, isRetry) {
    if (!state.recording || !url) return null;
    const target = String(url);
    const active = activeVideo();
    if (active || pendingVideo(target)) return active;
    const previous = findVideo(target);
    if (previous && previous.state === 'complete' && !isRetry) return previous;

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

  function requestLatestUrl() {
    void forwardToContent({ type: 'req-flv-url' }, state.tabId);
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
        target: { tabId, allFrames: true },
        world: 'MAIN',
        files: ['content_final_main.js']
      });
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content_final.js']
      });
      await delay(120);
      const secondPing = await forwardToContent({ type: 'ping' }, tabId);
      if (secondPing && secondPing.ok) {
        state.contentReady = true;
        return { ok: true, injected: true };
      }
      return { ok: false, error: '页面采集脚本未响应' };
    } catch (e) {
      return { ok: false, error: (e && e.message) || '无法注入页面采集脚本' };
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
      state.tabId = tabId;
      state.bytes = 0;
      state.writtenBytes = 0;
      state.commentCount = 0;
      state.segments = [];
      state.currentSegId = '';
      state.lastError = '';
      state.contentReady = false;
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
      if (!state.recording || state.tabId !== tabId) return { ok: false, error: '开始录制已取消' };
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
        if (!state.recording || state.tabId !== tabId) return { ok: false, error: '开始录制已取消' };
        state.recording = false;
        state.lastError = '页面没有确认开始录制，请刷新直播间后重试';
        cancelPageStartWaiters(tabId);
        await forwardToContent({ type: 'stop' }, tabId);
        await persistNow();
        return { ok: false, error: state.lastError };
      }
      startPolling();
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
      if (activeVideo() || state.pendingDownloads.some((item) => item.kind === 'video' && item.sessionId === state.sessionId)) return;
      const lastData = state.lastDataAt || state.startedAt || Date.now();
      if (Date.now() - lastData < NO_DATA_RELOAD_MS) return;
      if (state.tabId == null || Date.now() - state.lastReloadAt < RELOAD_MIN_INTERVAL_MS) return;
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

  function handleComments(list) {
    if ((!state.recording && !acceptingComments) || !Array.isArray(list)) return;
    for (const raw of list) {
      if (!raw || typeof raw.text !== 'string' || !raw.text) continue;
      const captureTime = Number(raw.capture_time_ms) || Date.now();
      const key = String(raw.msg_id || raw.comment_id || `${captureTime}:${raw.nickname || ''}:${raw.text}`);
      if (commentKeys.has(key)) continue;
      commentKeys.add(key);
      comments.push({
        msg_id: String(raw.msg_id || ''),
        comment_id: String(raw.comment_id || ''),
        nickname: String(raw.nickname || ''),
        user_id: String(raw.user_id || ''),
        text: raw.text,
        server_time: raw.server_time || captureTime,
        capture_time_ms: captureTime,
        sessionId: state.sessionId,
        segId: state.currentSegId || ''
      });
    }
    state.commentCount = comments.length;
    persistSoon();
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
      cancelPageStartWaiters(tabId);
      if (urlTimer) {
        clearTimeout(urlTimer);
        urlTimer = null;
      }
      pendingUrl = '';
      pendingUrlIsRetry = false;
      await persistNow();
      await forwardToContent({ type: 'stop' }, tabId);
      try { await videoQueue; } catch (e) { /* ignore */ }
      closeSegment('recording-stopped');
      await delay(STOP_COMMENT_WAIT_MS);
      const commentFiles = await downloadCommentFiles();
      acceptingComments = false;
      await refreshDownloads();
      await persistNow();
      const activeDownloads = videoDownloads().filter((item) => item.state === 'in_progress');
      return {
        ok: true,
        recording: false,
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        roomId: state.roomId,
        flvUrl: state.flvUrl,
        bytes: state.bytes,
        writtenBytes: state.writtenBytes,
        commentCount: state.commentCount,
        commentFiles,
        channel: 'download',
        segments: state.segments,
        downloads: state.downloads,
        activeDownloads,
        warning: activeDownloads.length > 0
          ? '仍有视频下载任务进行中，扩展未自动取消；请在 Chrome 下载完成后查看'
          : ''
      };
    })().finally(() => {
      stopOperation = null;
    });
    return stopOperation;
  }

  function stateResponse(forTabId) {
    recomputeBytes();
    const recording = state.recording && (forTabId == null || forTabId === state.tabId);
    const recordingTab = state.recording && state.tabId != null && state.tabId === forTabId;
    return {
      ok: true,
      recording,
      recordingTab,
      recordingTabId: state.recording ? state.tabId : null,
      startedAt: state.startedAt,
      endedAt: state.endedAt,
      roomId: state.roomId,
      url: state.url,
      flvUrl: state.flvUrl,
      streamActive: recording && state.streamActive,
      autoRetry: state.autoRetry,
      segmentCount: state.segments.length,
      channel: 'download',
      tabId: state.tabId,
      contentReady: recording && state.contentReady,
      pageRecording: recording && state.pageRecording,
      bytes: state.bytes,
      writtenBytes: state.writtenBytes,
      commentCount: state.commentCount,
      lastError: state.lastError,
      downloads: state.downloads,
      pendingDownloads: state.pendingDownloads,
      activeDownloads: videoDownloads().filter((item) => item.state === 'in_progress')
    };
  }

  function adoptCreatedDownload(item) {
    if (!item || item.id == null) return;
    if (item.byExtensionId && item.byExtensionId !== chrome.runtime.id) return;
    const existing = findDownload(item.id);
    if (existing) {
      mergeDownload(existing, item);
      handleVideoTerminal(existing);
      return;
    }
    const actual = normalizeFilename(item.filename);
    const index = state.pendingDownloads.findIndex((pending) => {
      if (pending.sourceUrl && pending.sourceUrl === item.url) return true;
      const expected = normalizeFilename(pending.filename);
      return expected && actual.endsWith(expected);
    });
    if (index < 0) return;
    const info = state.pendingDownloads.splice(index, 1)[0];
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
    mergeDownload(info, item);
    startPolling();
    void refreshDownload(info.id);
    void persistNow();
  }

  chrome.downloads.onCreated.addListener(adoptCreatedDownload);
  chrome.downloads.onChanged.addListener((delta) => {
    const info = findDownload(delta && delta.id);
    if (!info) return;
    const oldBytes = Number(info.bytesReceived) || 0;
    if (delta.state && delta.state.current) info.state = delta.state.current;
    if (delta.error && delta.error.current) info.error = delta.error.current;
    if (delta.filename && delta.filename.current) info.filename = delta.filename.current;
    if (delta.bytesReceived && delta.bytesReceived.current != null) {
      const nextBytes = Number(delta.bytesReceived.current);
      if (Number.isFinite(nextBytes)) {
        info.bytesReceived = nextBytes;
        if (nextBytes > oldBytes) {
          info.lastProgressAt = Date.now();
          if (info.sessionId === state.sessionId) state.lastDataAt = Date.now();
        }
      }
    }
    if (delta.totalBytes && delta.totalBytes.current != null) {
      const nextTotal = Number(delta.totalBytes.current);
      if (Number.isFinite(nextTotal)) info.totalBytes = nextTotal;
    }
    if (delta.fileSize && delta.fileSize.current != null) {
      const nextSize = Number(delta.fileSize.current);
      if (Number.isFinite(nextSize)) info.fileSize = nextSize;
    }
    if (delta.exists && delta.exists.current != null) info.exists = delta.exists.current !== false;
    if (delta.endTime && delta.endTime.current) info.endTime = delta.endTime.current;
    info.updatedAt = Date.now();
    recomputeBytes();
    persistSoon();
    const seg = state.segments.find((entry) => entry.downloadId === info.id);
    if (seg) {
      seg.state = info.state;
      seg.error = info.error || seg.error || '';
      seg.filename = info.filename || seg.filename;
      if (info.state === 'complete' || info.state === 'interrupted') seg.endedAt = seg.endedAt || Date.now();
    }
    handleVideoTerminal(info);
    stopPollingIfIdle();
  });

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
    const senderTabId = sender && sender.tab ? sender.tab.id : null;

    if (type === 'get-state') {
      void restorePromise.then(() => refreshDownloads()).then(() => sendResponse(stateResponse(senderTabId)))
        .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    if (type === 'start') {
      void restorePromise.then(() => startRecording(message.tabId)).then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    if (type === 'stop-export' || type === 'record-stopped') {
      if (type === 'record-stopped' && senderTabId !== state.tabId) {
        sendResponse({ ok: true, ignored: true });
        return;
      }
      if (type === 'record-stopped' && !state.recording) {
        sendResponse({ ok: true, ignored: true });
        return;
      }
      // 纯 downloads 方案不能安全地把未完成的 .crdownload 转成正式 FLV。
      // 停止采集只停止页面和重试逻辑，绝不取消已有视频下载任务。
      void restorePromise.then(() => stopRecording()).then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
      return true;
    }

    if (type === 'comments') {
      if (senderTabId === state.tabId) handleComments(message.comments || []);
      sendResponse({ ok: true });
      return;
    }

    if (type === 'flv-url') {
      if (senderTabId === state.tabId && state.recording && message.url) {
        scheduleUrl(String(message.url), false);
        sendResponse({ ok: true, accepted: true });
      } else {
        sendResponse({ ok: true, ignored: true });
      }
      return;
    }

    if (type === 'record-started') {
      if (senderTabId !== state.tabId || !state.recording) {
        sendResponse({ ok: true, ignored: true });
        return;
      }
      state.pageRecording = true;
      state.contentReady = true;
      if (sender && sender.tab) setPageUrl(sender.tab.url || state.url);
      resolvePageStart(senderTabId);
      persistSoon();
      sendResponse({ ok: true });
      return;
    }

    if (type === 'content-ready') {
      if (senderTabId === state.tabId) state.contentReady = true;
      sendResponse({ ok: true });
      return;
    }

    if (type === 'stream-start') {
      if (senderTabId === state.tabId) state.streamActive = true;
      sendResponse({ ok: true });
      return;
    }

    if (type === 'stream-end') {
      if (senderTabId === state.tabId) state.streamActive = false;
      sendResponse({ ok: true });
      return;
    }

    if (type === 'guess-room') {
      if (!state.recording || senderTabId === state.tabId) setPageUrl(message.url || '');
      sendResponse({ ok: true, roomId: state.roomId });
      return;
    }

    if (type === 'open-folder') {
      try {
        chrome.downloads.showDefaultFolder();
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) || '无法打开浏览器下载文件夹' });
      }
      return;
    }

    if (type === 'clear-runtime') {
      if (startOperation || stopOperation || state.recording || state.pendingDownloads.length > 0 || state.downloads.some((item) => item.state === 'in_progress')) {
        sendResponse({ ok: false, error: '仍有下载进行中，不能清理插件记录' });
        return;
      }
      comments = [];
      commentKeys = new Set();
      state.downloads = [];
      state.pendingDownloads = [];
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
    if (state.pendingDownloads.length === 0) return;
    const recent = (await searchDownloads({ orderBy: ['-startTime'], limit: 200 }))
      .filter((item) => !item.byExtensionId || item.byExtensionId === chrome.runtime.id);
    for (const pending of state.pendingDownloads.slice()) {
      const expected = normalizeFilename(pending.filename);
      const item = recent.find((entry) => (
        (pending.sourceUrl && entry.url === pending.sourceUrl) ||
        (expected && normalizeFilename(entry.filename).endsWith(expected))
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
      state.pendingDownloads = Array.isArray(saved.pendingDownloads) ? saved.pendingDownloads : [];
      state.segments = Array.isArray(saved.segments) ? saved.segments : [];
      state.recording = saved.recording === true;
      state.pageRecording = false;
      state.streamActive = false;
    }
    state.autoRetry = stored && stored[AUTO_RETRY_KEY] === false ? false : state.autoRetry !== false;
    comments = Array.isArray(stored && stored[COMMENTS_KEY]) ? stored[COMMENTS_KEY] : [];
    commentKeys = new Set(comments.map((item) => String(item.msg_id || item.comment_id || `${item.capture_time_ms}:${item.text}`)));
    state.commentCount = comments.length;
    await reconcilePendingDownloads();
    if (state.downloads.length > 0) await refreshDownloads();
    if (state.downloads.some((item) => item.state === 'in_progress') || state.pendingDownloads.length > 0) startPolling();
    if (state.recording) {
      startStreamWatch();
      setTimeout(() => {
        if (!state.recording) return;
        requestLatestUrl();
        if (!activeVideo() && state.flvUrl) scheduleRetry(state.flvUrl);
      }, 600);
    }
    await persistNow();
  }

  restorePromise = restore().catch((e) => {
    state.lastError = (e && e.message) || String(e);
  });
})();
