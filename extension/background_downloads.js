// xhs-live-recorder - background_downloads.js
// v4.1: 纯 chrome.downloads 录制实现。
// 不使用 IndexedDB，不使用 File System Access API，不在任何正常路径取消下载。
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
  const PERSIST_DELAY_MS = 800;
  const START_TIMEOUT_MS = 5000;
  const MAX_DOWNLOAD_RECORDS = 200;

  const state = {
    recording: false,
    pageRecording: false,
    startedAt: 0,
    endedAt: 0,
    roomId: '',
    url: '',
    bytes: 0,
    writtenBytes: 0,
    commentCount: 0,
    flvUrl: '',
    streamActive: false,
    sessionId: '',
    autoRetry: true,
    segments: [],
    currentSegId: '',
    tabId: null,
    channel: 'download',
    downloads: [],
    lastError: '',
    contentReady: false,
    commentStorageError: false
  };

  let comments = [];
  let commentKeys = new Set();
  let persistTimer = null;
  let persistQueue = Promise.resolve();
  let urlTimer = null;
  let retryTimer = null;
  let pollTimer = null;
  let startOperation = null;
  let videoStartQueue = Promise.resolve();
  let stopOperation = null;
  let pendingUrl = '';
  let pendingUrlIsRetry = false;
  let retryTargetUrl = '';
  let startWaiters = [];
  let acceptingComments = false;
  const pendingDownloads = [];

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
      bytes: state.bytes,
      writtenBytes: state.writtenBytes,
      commentCount: state.commentCount,
      flvUrl: state.flvUrl,
      streamActive: state.streamActive,
      sessionId: state.sessionId,
      autoRetry: state.autoRetry,
      segments: state.segments,
      currentSegId: state.currentSegId,
      tabId: state.tabId,
      channel: 'download',
      downloads: state.downloads.slice(-MAX_DOWNLOAD_RECORDS),
      pendingDownloads: pendingDownloads.map((item) => ({ info: item.info, url: item.url })),
      lastError: state.lastError,
      contentReady: state.contentReady,
      commentStorageError: state.commentStorageError
    };
  }

  function persistSoon() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistNow();
    }, PERSIST_DELAY_MS);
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

  function stampOf(ms) {
    const d = new Date(ms || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  function setPageUrl(url) {
    if (!url) return;
    state.url = String(url);
    const match = state.url.match(/\/livestream\/([^/?#]+)/i);
    if (match) state.roomId = safeName(match[1], 'room');
  }

  function currentSegment() {
    return state.segments[state.segments.length - 1] || null;
  }

  function segmentFolder(seg) {
    if (seg.folder) return seg.folder;
    const room = safeName(state.roomId, 'room');
    let folder = `${stampOf(seg.startedAt || Date.now())}_${room}`;
    const used = new Set(state.segments.map((item) => item.folder).filter(Boolean));
    if (used.has(folder)) folder += `-seg${state.segments.indexOf(seg) + 1}`;
    seg.folder = folder;
    return folder;
  }

  function openSegment(url) {
    const seg = {
      segId: `seg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: Date.now(),
      endedAt: 0,
      url: url || '',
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

  function trimDownloads() {
    if (state.downloads.length <= MAX_DOWNLOAD_RECORDS) return;
    const removable = state.downloads
      .filter((item) => item.state !== 'in_progress' || item.stalled)
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    while (state.downloads.length > MAX_DOWNLOAD_RECORDS && removable.length > 0) {
      const item = removable.shift();
      const index = state.downloads.indexOf(item);
      if (index >= 0) state.downloads.splice(index, 1);
    }
  }

  function normalizeFilename(value) {
    return String(value || '').replace(/\\/g, '/');
  }

  function findVideo(url, sessionId) {
    return videoDownloads(sessionId).find((item) => item.url === url) || null;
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

  function recomputeBytes() {
    const total = videoDownloads().reduce((sum, item) => sum + (Number(item.bytesReceived) || 0), 0);
    state.bytes = total;
    state.writtenBytes = total;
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
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(items && items[0] ? items[0] : null);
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

  function updateDownload(item) {
    if (!item || item.id == null) return;
    const info = findDownload(item.id);
    if (!info) return;
    info.state = item.state || info.state;
    if (item.error) info.error = item.error;
    else if (!info.stalled) info.error = '';
    info.filename = item.filename || info.filename;
    info.finalUrl = item.finalUrl || info.finalUrl || '';
    const nextBytes = Number(item.bytesReceived) || 0;
    if (!info.lastProgressAt) info.lastProgressAt = Date.now();
    if (!info.stalled && nextBytes > (Number(info.bytesReceived) || 0)) {
      info.lastProgressAt = Date.now();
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
    if (state.recording && state.autoRetry) {
      requestLatestUrl();
      scheduleRetry(state.flvUrl || info.url);
    }
  }

  async function refreshDownload(id) {
    const item = await getDownload(id);
    if (item) {
      updateDownload(item);
      handleStalledDownload(findDownload(id));
    }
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
      if (!state.downloads.some((item) => item.state === 'in_progress' && !item.stalled) && pendingDownloads.length === 0) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }, DOWNLOAD_POLL_MS);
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
      url: kind === 'video' ? url : '',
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
    pendingDownloads.push({ info, url });
    // 先保存待匹配元数据，再创建下载任务。这样 Service Worker 即使在
    // downloads 回调前被回收，恢复后仍能通过 URL/文件名找回任务。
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
        existing.url = info.url;
        existing.kind = kind;
        existing.sessionId = info.sessionId;
        existing.segId = info.segId;
        existing.filename = existing.filename || filename;
        existing.state = existing.state || 'in_progress';
        if (seg && kind === 'video') {
          seg.downloadId = id;
          seg.filename = existing.filename;
          seg.state = existing.state;
        }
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
      // 下载 ID 是后续进度、完成和文件定位的唯一关联键，先保存再继续轮询。
      await persistNow();
      startDownloadPolling();
      void refreshDownload(id).then(() => handleVideoTerminal(findDownload(id)));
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
      // 即使浏览器拒绝创建任务，也保留失败记录，方便 popup 显示真实原因。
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
    state.flvUrl = String(url);
    // 重复上报同一地址只是页面扫描结果，不能清掉已经安排的重试。
    if (!isRetry && retryTimer && retryTargetUrl !== String(url)) clearRetry();
    const same = videoDownloads().find((item) => item.url === String(url) && item.state === 'in_progress' && !item.stalled);
    if (same || pendingVideo(url)) {
      state.streamActive = true;
      persistSoon();
      return;
    }
    pendingUrl = String(url);
    pendingUrlIsRetry = !!isRetry;
    if (urlTimer) clearTimeout(urlTimer);
    urlTimer = setTimeout(() => {
      urlTimer = null;
      const target = pendingUrl;
      const retry = pendingUrlIsRetry;
      pendingUrl = '';
      pendingUrlIsRetry = false;
      void enqueueVideo(target, retry);
    }, URL_DEBOUNCE_MS);
  }

  function enqueueVideo(url, isRetry) {
    const operation = videoStartQueue
      .catch(() => {})
      .then(() => startVideoNow(url, isRetry));
    videoStartQueue = operation.catch(() => {});
    return operation;
  }

  async function startVideoNow(url, isRetry) {
    if (!state.recording || !url) return null;
    const same = videoDownloads().find((item) => item.url === String(url) && item.state === 'in_progress' && !item.stalled);
    if (same || pendingVideo(url)) {
      state.streamActive = true;
      state.flvUrl = String(url);
      persistSoon();
      return same;
    }

    const previous = findVideo(url);
    if (previous && previous.state === 'complete' && !isRetry) {
      state.streamActive = false;
      state.flvUrl = String(url);
      persistSoon();
      return previous;
    }

    let seg = currentSegment();
    if (!seg || seg.downloadId != null || seg.endedAt) {
      if (seg && !seg.endedAt) closeSegment(isRetry ? 'stream-retry' : 'stream-switched');
      seg = openSegment(url);
    } else {
      seg.url = String(url);
    }
    state.flvUrl = String(url);
    state.streamActive = true;
    segmentFolder(seg);

    const item = await createTrackedDownload(url, `${seg.folder}/video.flv`, 'video', seg);
    if (!item) {
      state.streamActive = !!activeVideo();
      if (state.recording && state.autoRetry) scheduleRetry(url);
    }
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
        target: { tabId, allFrames: true },
        world: 'MAIN',
        files: ['content_main.js']
      });
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content.js']
      });
      await delay(100);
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
    const waiters = startWaiters;
    startWaiters = [];
    for (const waiter of waiters) {
      if (waiter.tabId === tabId) {
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      } else {
        startWaiters.push(waiter);
      }
    }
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
      if (tabId == null) return { ok: false, error: '没有可用的直播间标签页' };
      const tab = await getTab(tabId);
      if (!tab || !/^https?:\/\/([^/]+\.)?xiaohongshu\.com\/livestream\//i.test(tab.url || '')) {
        return { ok: false, error: '当前标签页不是小红书直播间' };
      }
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
        const started = await startedPromise;
        return started ? { ok: true, resumed: true } : { ok: false, error: '页面没有确认开始录制' };
      }

      state.recording = true;
      state.pageRecording = false;
      state.startedAt = Date.now();
      state.endedAt = 0;
      state.roomId = '';
      state.url = tab.url || '';
      setPageUrl(tab.url || '');
      state.bytes = 0;
      state.writtenBytes = 0;
      state.commentCount = 0;
      state.flvUrl = '';
      state.streamActive = false;
      state.sessionId = `s-${state.startedAt}-${Math.random().toString(36).slice(2, 8)}`;
      state.segments = [];
      state.currentSegId = '';
      state.tabId = tabId;
      state.lastError = '';
      state.contentReady = false;
      state.commentStorageError = false;
      comments = [];
      commentKeys = new Set();
      clearRetry();
      if (urlTimer) {
        clearTimeout(urlTimer);
        urlTimer = null;
      }
      pendingUrl = '';
      pendingUrlIsRetry = false;
      openSegment('');
      persistSoon();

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
      const started = await startedPromise;
      if (!started) {
        state.recording = false;
        state.lastError = '页面没有确认开始录制，请刷新直播间后重试';
        cancelPageStartWaiters(tabId);
        await forwardToContent({ type: 'stop' }, tabId);
        await persistNow();
        return { ok: false, error: state.lastError };
      }
      return { ok: true, pending: true };
    })().finally(() => {
      startOperation = null;
    });
    return startOperation;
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
        relative_ms: Math.max(0, capture - state.startedAt),
        sessionId: state.sessionId,
        segId: state.currentSegId || ''
      });
    }
    state.commentCount = comments.length;
    persistSoon();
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
      state.endedAt = Date.now();
      state.streamActive = false;
      clearRetry();
      if (urlTimer) {
        clearTimeout(urlTimer);
        urlTimer = null;
      }
      pendingUrl = '';
      pendingUrlIsRetry = false;
      // 不调用 chrome.downloads.cancel。取消会删除未完成的 .crdownload 文件。
      // 先持久化停止状态，Service Worker 即使在后续生成评论文件前被回收，
      // 也不会把一个用户已经停止的会话错误恢复成录制中。
      await persistNow();
      await forwardToContent({ type: 'stop' }, tabId);
      closeSegment('recording-stopped');
      await delay(700);
      acceptingComments = false;
      const commentFiles = await downloadCommentFiles();
      await refreshDownloads();
      await persistNow();
      const activeDownloads = state.downloads.filter((item) => item.state === 'in_progress' && item.kind === 'video');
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

  function requestLatestUrl() {
    void forwardToContent({ type: 'req-flv-url' }, state.tabId);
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
      bytes: state.bytes,
      writtenBytes: state.writtenBytes,
      commentCount: state.commentCount,
      flvUrl: state.flvUrl,
      streamActive: state.streamActive,
      autoRetry: state.autoRetry,
      segmentCount: state.segments.length,
      channel: 'download',
      tabId: state.tabId,
      contentReady: state.contentReady,
      pageRecording: state.pageRecording,
      lastError: state.lastError,
      downloads: state.downloads,
      activeDownloads: state.downloads.filter((item) => item.state === 'in_progress' && item.kind === 'video')
    };
  }

  function adoptCreatedDownload(item) {
    if (!item || item.id == null) return;
    const existing = findDownload(item.id);
    if (existing) {
      updateDownload(item);
      return;
    }
    const pendingIndex = pendingDownloads.findIndex((pending) => {
      if (pending.info.sessionId !== state.sessionId) return false;
      if (pending.url === item.url) return true;
      const actual = normalizeFilename(item.filename);
      const expected = normalizeFilename(pending.info.filename);
      return expected && actual.endsWith(expected);
    });
    if (pendingIndex < 0) return;
    const pending = pendingDownloads.splice(pendingIndex, 1)[0];
    const info = pending.info;
    info.id = item.id;
    info.state = item.state || 'in_progress';
    info.url = info.kind === 'video' ? pending.url : '';
    info.filename = item.filename || info.filename;
    state.downloads.push(info);
    trimDownloads();
    const seg = state.segments.find((entry) => entry.segId === info.segId);
    if (seg && info.kind === 'video') {
      seg.downloadId = info.id;
      seg.filename = info.filename;
      seg.state = info.state;
    }
    updateDownload(item);
    startDownloadPolling();
    void refreshDownload(info.id).then(() => handleVideoTerminal(findDownload(info.id)));
    persistSoon();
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
      // 有明确完整长度的下载已经是完整文件，不要因为 complete 事件再次拉流。
      persistSoon();
      return;
    }
    const retry = () => {
      const current = findDownload(info.id);
      if (!current || current.state !== info.state) return;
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
      scheduleRetry(state.flvUrl || current.url);
    };
    if (info.state === 'interrupted') {
      // state 事件通常先于 error 事件到达，稍后再读取完整 DownloadItem，
      // 避免把用户手动取消误判成网络断流并自动新建下载。
      setTimeout(() => { void refreshDownload(info.id).then(retry); }, 300);
    } else {
      retry();
    }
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
    const oldRoom = (state.url || '').match(/\/livestream\/([^/?#]+)/i);
    const newRoom = changeInfo.url.match(/\/livestream\/([^/?#]+)/i);
    if (!newRoom || (oldRoom && oldRoom[1] !== newRoom[1])) {
      void stopRecording();
    } else {
      setPageUrl(changeInfo.url);
      persistSoon();
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== BG) return;
    const type = message.type;

    if (type === 'get-state') {
      void restoredPromise.then(() => refreshDownloads()).then(() => {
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
      void restoredPromise.then(() => startRecording(message.tabId)).then(sendResponse)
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
      void restoredPromise.then(() => stopRecording()).then(sendResponse)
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
      if (!activeVideo() && state.autoRetry) requestLatestUrl();
      persistSoon();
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

    if (type === 'content-ready') {
      if (sender && sender.tab && sender.tab.id === state.tabId) state.contentReady = true;
      sendResponse({ ok: true });
      return;
    }

    if (type === 'guess-room') {
      setPageUrl(message.url || '');
      sendResponse({ ok: true, roomId: state.roomId });
      return;
    }

    if (type === 'open-folder') {
      void (async () => {
        await refreshDownloads();
        const complete = state.downloads
          .filter((item) => item.exists !== false && item.id != null && item.kind === 'video' && item.state === 'complete')
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        try {
          if (complete) {
            chrome.downloads.show(complete.id);
            sendResponse({ ok: true, mode: 'file', filename: complete.filename || '' });
          } else {
            chrome.downloads.showDefaultFolder();
            sendResponse({ ok: true, mode: 'default', filename: '' });
          }
        } catch (e) {
          try {
            chrome.downloads.showDefaultFolder();
            sendResponse({ ok: true, mode: 'default', filename: '' });
          } catch (ignored) {
            sendResponse({ ok: false, error: (e && e.message) || '无法打开下载文件夹' });
          }
        }
      })();
      return true;
    }

    if (type === 'clear-runtime') {
      if (state.recording || state.downloads.some((item) => item.state === 'in_progress') || pendingDownloads.length > 0) {
        sendResponse({ ok: false, error: '仍有下载进行中，不能清理下载记录' });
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

  async function restore() {
    const stored = await storageGet([RUNTIME_KEY, COMMENTS_KEY, AUTO_RETRY_KEY]);
    const saved = stored && stored[RUNTIME_KEY];
    const savedComments = stored && stored[COMMENTS_KEY];
    if (saved && typeof saved === 'object') {
      Object.assign(state, saved);
      state.channel = 'download';
      state.downloads = Array.isArray(saved.downloads) ? saved.downloads : [];
      state.segments = Array.isArray(saved.segments) ? saved.segments : [];
      state.recording = saved.recording === true;
      state.pageRecording = false;
      state.streamActive = false;
    }
    state.autoRetry = stored && stored[AUTO_RETRY_KEY] === false ? false : state.autoRetry !== false;
    comments = Array.isArray(savedComments) ? savedComments : [];
    commentKeys = new Set(comments.map((item) => String(item.msg_id || item.comment_id || `${item.capture_time_ms}:${item.text}`)));
    state.commentCount = comments.length;
    recomputeBytes();
    if (state.downloads.length > 0) {
      await refreshDownloads();
    }
    if (state.downloads.some((item) => item.state === 'in_progress')) {
      startDownloadPolling();
    }
    if (state.recording) {
      state.streamActive = !!activeVideo();
      if (!state.streamActive && state.autoRetry && state.tabId != null) {
        requestLatestUrl();
        if (state.flvUrl) scheduleRetry(state.flvUrl);
      }
      persistSoon();
    }
  }

  let restoredPromise = restore().catch((e) => {
    state.lastError = (e && e.message) || String(e);
  });
})();
