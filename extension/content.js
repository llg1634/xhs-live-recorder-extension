// xhs-live-recorder - content.js (ISOLATED world, 零 UI)
// 纯数据转发层：接收 MAIN world 采集数据，转发给 background 下载状态机。
// 不注入任何页面元素。
(() => {
  'use strict';

  if (window.__xhsLiveRecorderContentInstalled) return;
  window.__xhsLiveRecorderContentInstalled = true;

  const MAIN_NS = 'xhs-live-recorder-main';
  const UI_NS = 'xhs-live-recorder-ui';   // 与 content_main.js 的 UI_NS 保持一致
  const NS = 'xhs-live-recorder';
  const BG = 'xhs-live-recorder-bg';

  const COMMENT_FLUSH_COUNT = 10;             // 评论攒满 10 条转发

  let pendingComments = [];
  let commentTimer = null;
  let mainReady = false;
  let mainPingTimer = null;
  let mainPingWaiters = [];

  // ---------- background 通信 ----------
  function sendBg(message) {
    try {
      chrome.runtime.sendMessage({ target: BG, ...message }, () => {
        void chrome.runtime.lastError;
      });
    } catch (e) { /* ignore */ }
  }

  function sendBgAsync(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ target: BG, ...message }, (resp) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(resp);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  // ---------- 评论批量转发 ----------
  function flushComments() {
    if (commentTimer) { clearTimeout(commentTimer); commentTimer = null; }
    if (pendingComments.length === 0) return;
    const batch = pendingComments;
    pendingComments = [];
    sendBg({ type: 'comments', comments: batch });
  }

  function pushComment(c) {
    pendingComments.push(c);
    if (pendingComments.length >= COMMENT_FLUSH_COUNT) {
      flushComments();
    } else if (!commentTimer) {
      commentTimer = setTimeout(flushComments, 250);
    }
  }

  // ---------- 接收 MAIN world 采集数据 ----------
  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || data.source !== MAIN_NS) return;
    const type = data.type;
    const payload = data.payload;

    if (type === 'main-ready') {
      mainReady = true;
      if (mainPingTimer) {
        clearTimeout(mainPingTimer);
        mainPingTimer = null;
      }
      const waiters = mainPingWaiters;
      mainPingWaiters = [];
      for (const waiter of waiters) waiter({ ok: true, main: true });
      return;
    }

    switch (type) {
      // FLV URL：转发给 background，由其直接 fetch 拉流（二进制不进消息）
      case 'flv-url':
        sendBg({ type: 'flv-url', url: payload && payload.url });
        break;
      case 'comment':
        if (payload) pushComment(payload);
        break;
      case 'started':
        sendBg({ type: 'record-started', startedAt: payload && payload.startedAt });
        break;
      case 'stopped':
        flushComments();
        sendBg({ type: 'record-stopped', endedAt: payload && payload.endedAt });
        break;
      case 'log':
        sendBg({ type: 'log', message: payload && payload.message });
        break;
      case 'ready':
        if (payload && payload.top) {
          mainReady = true;
          sendBg({ type: 'content-ready' });
        }
        break;
      default:
        break;
    }
  });

  // ---------- background 控制消息（启停经此转发给 MAIN） ----------
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== NS) return;
    if (message.type === 'start') {
      window.postMessage({ source: UI_NS, type: 'start' }, '*');
      sendResponse({ ok: true });
    } else if (message.type === 'stop') {
      window.postMessage({ source: UI_NS, type: 'stop' }, '*');
      sendResponse({ ok: true });
    } else if (message.type === 'req-flv-url') {
      // v3.7：断流自动重试 → 让 MAIN 重新扫描并上报最新 FLV URL
      window.postMessage({ source: UI_NS, type: 'req-flv-url' }, '*');
      sendResponse({ ok: true });
    } else if (message.type === 'ping') {
      if (mainReady) {
        sendResponse({ ok: true, main: true });
        return;
      }
      mainPingWaiters.push(sendResponse);
      window.postMessage({ source: UI_NS, type: 'ping' }, '*');
      if (!mainPingTimer) {
        mainPingTimer = setTimeout(() => {
          mainPingTimer = null;
          const waiters = mainPingWaiters;
          mainPingWaiters = [];
          for (const waiter of waiters) waiter(null);
        }, 1000);
      }
      return true;
    }
  });

  // 顶层 content 激活后向 background 同步（SW 可能被回收，需恢复状态）
  (async () => {
    let isTop = false;
    try { isTop = window.top === window; } catch (e) { isTop = true; }
    if (isTop) {
      const resp = await sendBgAsync({ type: 'get-state' });
      if (resp && resp.recording) {
        window.postMessage({ source: UI_NS, type: 'start' }, '*');
      }
      sendBg({ type: 'content-ready' });
    }
  })();
})();
