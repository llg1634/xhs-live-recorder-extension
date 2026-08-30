// xhs-live-recorder - content_final.js
// ISOLATED world 数据桥接层，不创建页面 UI。
(() => {
  'use strict';

  if (window.__xhsLiveRecorderContentV410Installed) return;
  window.__xhsLiveRecorderContentV410Installed = true;

  const MAIN_NS = 'xhs-live-recorder-main';
  const UI_NS = 'xhs-live-recorder-ui';
  const NS = 'xhs-live-recorder';
  const BG = 'xhs-live-recorder-bg';
  const COMMENT_BATCH_SIZE = 10;

  let pendingComments = [];
  let commentTimer = null;
  let mainReady = false;
  let mainPingTimer = null;
  let mainPingWaiters = [];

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
        chrome.runtime.sendMessage({ target: BG, ...message }, (response) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(response || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function flushComments() {
    if (commentTimer) {
      clearTimeout(commentTimer);
      commentTimer = null;
    }
    if (pendingComments.length === 0) return;
    const batch = pendingComments;
    pendingComments = [];
    sendBg({ type: 'comments', comments: batch });
  }

  function queueComment(comment) {
    pendingComments.push(comment);
    if (pendingComments.length >= COMMENT_BATCH_SIZE) flushComments();
    else if (!commentTimer) commentTimer = setTimeout(flushComments, 250);
  }

  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || data.source !== MAIN_NS) return;
    const payload = data.payload;
    if (data.type === 'main-ready') {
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
    if (data.type === 'flv-url') {
      sendBg({ type: 'flv-url', url: payload && payload.url, force: !!(payload && payload.force) });
    } else if (data.type === 'comment') {
      if (payload) queueComment(payload);
    } else if (data.type === 'started') {
      sendBg({ type: 'record-started', startedAt: payload && payload.startedAt });
    } else if (data.type === 'stopped') {
      flushComments();
      sendBg({ type: 'record-stopped', endedAt: payload && payload.endedAt });
    } else if (data.type === 'log') {
      sendBg({ type: 'log', message: payload && payload.message });
    } else if (data.type === 'ready') {
      if (payload && payload.top) {
        mainReady = true;
        sendBg({ type: 'content-ready' });
      }
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== NS) return;
    if (message.type === 'start') {
      window.postMessage({ source: UI_NS, type: 'start' }, '*');
      sendResponse({ ok: true });
    } else if (message.type === 'stop') {
      window.postMessage({ source: UI_NS, type: 'stop' }, '*');
      sendResponse({ ok: true });
    } else if (message.type === 'req-flv-url') {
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

  (async () => {
    let isTop = false;
    try { isTop = window.top === window; } catch (e) { isTop = true; }
    if (!isTop) return;
    const state = await sendBgAsync({ type: 'get-state' });
    if (state && state.recording) window.postMessage({ source: UI_NS, type: 'start' }, '*');
    sendBg({ type: 'content-ready' });
  })();
})();
