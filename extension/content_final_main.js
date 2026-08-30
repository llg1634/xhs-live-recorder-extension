// xhs-live-recorder - content_final_main.js
// 页面采集层，运行在 MAIN world。只负责发现 FLV URL 和解析 WebSocket 评论。
(() => {
  'use strict';

  if (window.__xhsLiveRecorderMainV410Installed) return;
  window.__xhsLiveRecorderMainV410Installed = true;

  const MAIN_NS = 'xhs-live-recorder-main';
  const UI_NS = 'xhs-live-recorder-ui';
  const FLV_URL_RE = /https?:\/\/[^"'\s<>]+?\.xhscdn\.com\/live\/[^"'\s<>]+?\.flv(?:\?[^"'\s<>]*)?/i;
  const ANY_FLV_RE = /https?:\/\/[^"'\s<>\\]+?\.flv(?:\?[^"'\s<>\\]*)?/i;

  const isTop = (() => {
    try { return window.top === window; } catch (e) { return true; }
  })();

  const state = {
    recording: false,
    startedAt: 0,
    flvUrls: new Set()
  };

  function post(type, payload) {
    try {
      window.postMessage({ source: MAIN_NS, type, payload }, '*');
    } catch (e) { /* ignore */ }
  }

  function cleanUrl(value) {
    return String(value || '')
      .replace(/&amp;/g, '&')
      .replace(/[),.;\]}]+$/g, '')
      .trim();
  }

  function normalizeFlvUrl(value) {
    const text = String(value || '');
    const match = text.match(FLV_URL_RE) || text.match(ANY_FLV_RE);
    return match ? cleanUrl(match[0]) : '';
  }

  function noteFlvUrl(value) {
    const url = normalizeFlvUrl(value);
    if (!url) return '';
    if (!state.flvUrls.has(url)) {
      state.flvUrls.add(url);
      post('flv-url', { url });
    }
    return url;
  }

  function scanPerformanceForFlv() {
    try {
      const entries = window.performance && window.performance.getEntriesByType
        ? window.performance.getEntriesByType('resource') : [];
      for (const entry of entries) {
        if (entry && entry.name) noteFlvUrl(entry.name);
      }
    } catch (e) { /* ignore */ }
  }

  function reportLatestFlv() {
    const urls = Array.from(state.flvUrls);
    if (urls.length > 0) {
      post('flv-url', { url: urls[urls.length - 1], force: true });
    }
  }

  function startRecording() {
    if (state.recording) {
      if (isTop) post('started', { startedAt: state.startedAt || Date.now() });
      scanPerformanceForFlv();
      reportLatestFlv();
      return;
    }
    state.recording = true;
    state.startedAt = Date.now();
    if (isTop) post('started', { startedAt: state.startedAt });
    switchToMaxQuality();
    scanPerformanceForFlv();
    scheduleReportLatestFlv(1200);
  }

  function stopRecording() {
    if (!state.recording) return;
    state.recording = false;
    if (isTop) post('stopped', { endedAt: Date.now() });
  }

  let reportTimer = 0;
  function scheduleReportLatestFlv(delayMs) {
    if (reportTimer) clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      reportTimer = 0;
      if (state.recording) reportLatestFlv();
    }, delayMs);
  }

  function switchToMaxQuality() {
    try {
      const items = Array.from(document.querySelectorAll(
        '.xgplayer-bitrate-list li, .xgplayer-definition-list li, [class*=bitrate] li, [class*=definition] li'
      ));
      if (items.length <= 1) return false;
      const rank = (value) => {
        const text = String(value || '');
        if (/高帧率/.test(text)) return 0;
        if (/蓝光|原画|4k|极速|超清/i.test(text)) return 1;
        if (/高清/.test(text)) return 2;
        return 3;
      };
      const best = items.slice().sort((a, b) => rank(a.textContent) - rank(b.textContent))[0];
      const selected = items.find((item) => String(item.className || '').includes('selected'));
      if (selected === best) return true;
      if (best && typeof best.click === 'function') {
        best.click();
        if (isTop) post('log', '已请求切换到最高画质');
        return true;
      }
    } catch (e) {
      if (isTop) post('log', '自动切换画质失败：' + ((e && e.message) || e));
    }
    return false;
  }

  function extractUrl(input) {
    if (!input) return '';
    if (typeof input === 'string') return input;
    if (typeof input.href === 'string') return input.href;
    if (typeof input.url === 'string') return input.url;
    return String(input);
  }

  function hookFetch() {
    const original = window.fetch;
    if (typeof original !== 'function' || original.__xhsLiveRecorderHooked) return;
    function wrappedFetch(input, init) {
      try { noteFlvUrl(extractUrl(input)); } catch (e) { /* ignore */ }
      return original.apply(this, arguments);
    }
    wrappedFetch.__xhsLiveRecorderHooked = true;
    window.fetch = wrappedFetch;
  }

  function hookXhr() {
    const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (!proto || !proto.open || proto.open.__xhsLiveRecorderHooked) return;
    const original = proto.open;
    proto.open = function wrappedOpen(method, url) {
      try { noteFlvUrl(url); } catch (e) { /* ignore */ }
      return original.apply(this, arguments);
    };
    proto.open.__xhsLiveRecorderHooked = true;
  }

  function hookWebSocket() {
    if (typeof window.WebSocket !== 'function' || window.WebSocket.__xhsLiveRecorderHooked) return;
    const RealWebSocket = window.WebSocket;
    function WrappedWebSocket(url, protocols) {
      const socket = protocols === undefined
        ? new RealWebSocket(url)
        : new RealWebSocket(url, protocols);
      try {
        socket.addEventListener('message', (event) => handleWsMessage(event && event.data));
      } catch (e) { /* ignore */ }
      return socket;
    }
    WrappedWebSocket.CONNECTING = RealWebSocket.CONNECTING;
    WrappedWebSocket.OPEN = RealWebSocket.OPEN;
    WrappedWebSocket.CLOSING = RealWebSocket.CLOSING;
    WrappedWebSocket.CLOSED = RealWebSocket.CLOSED;
    try { WrappedWebSocket.prototype = RealWebSocket.prototype; } catch (e) { /* ignore */ }
    WrappedWebSocket.__xhsLiveRecorderHooked = true;
    window.WebSocket = WrappedWebSocket;
  }

  function handleWsMessage(data) {
    if (!state.recording || typeof data !== 'string' || data.length < 10) return;
    let outer;
    try { outer = JSON.parse(data); } catch (e) { return; }
    const items = outer && outer.b && outer.b.d && outer.b.d.b;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item.d !== 'string') continue;
      let decoded;
      try { decoded = JSON.parse(base64Decode(item.d)); } catch (e) { continue; }
      let customData;
      try { customData = JSON.parse(decoded.customData || '{}'); } catch (e) { continue; }
      if (!customData || customData.type !== 'text' || typeof customData.desc !== 'string') continue;
      const profile = customData.profile || {};
      post('comment', {
        msg_id: String(decoded.msgId || item.msgId || item.msg_id || ''),
        comment_id: String(customData.commentId || ''),
        nickname: String(profile.nickname || ''),
        user_id: String(profile.user_id || ''),
        text: customData.desc,
        server_time: customData.current_time || decoded.ts || Date.now(),
        capture_time_ms: Date.now()
      });
    }
  }

  function base64Decode(value) {
    try {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    } catch (e) {
      return '';
    }
  }

  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || data.source !== UI_NS) return;
    if (data.type === 'start') startRecording();
    else if (data.type === 'stop') stopRecording();
    else if (data.type === 'req-flv-url') {
      scanPerformanceForFlv();
      reportLatestFlv();
    } else if (data.type === 'ping') {
      post('main-ready', { top: isTop });
    }
  });

  try {
    hookFetch();
    hookXhr();
    hookWebSocket();
    scanPerformanceForFlv();
    post('ready', { top: isTop });
  } catch (e) {
    post('log', { message: '页面采集脚本初始化失败：' + ((e && e.message) || e) });
  }
})();
