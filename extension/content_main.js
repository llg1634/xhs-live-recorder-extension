// xhs-live-recorder - content_main.js
// 运行于 MAIN world（document_start，all_frames=true）：采集层
//  1. hook window.fetch / XHR：记录所有 .flv 直播流 URL（存历史，不依赖录制时机）
//  2. hook WebSocket：解析小红书评论（b.d.b[] 与 outer.b.d.b[] 双兼容，与参考工具一致）
//  3. 收到「开始」后：若有历史 FLV URL 立即主动 fetch 流式读取；新请求也实时捕获
// 数据统一经 window.postMessage 上报给 ISOLATED world 的 content.js
(() => {
  'use strict';

  if (window.__xhsLiveRecorderMainInstalled) return;
  window.__xhsLiveRecorderMainInstalled = true;

  const MAIN_NS = 'xhs-live-recorder-main';
  const UI_NS = 'xhs-live-recorder-ui';
  // 与参考工具一致的 FLV 匹配规则
  const FLV_URL_RE = /https?:\/\/[^"'\s<>]+?\.xhscdn\.com\/live\/[^"'\s<>]+?\.flv(?:\?[^"'\s<>]*)?/i;
  const ANY_FLV_RE = /https?:\/\/[^"'\s<>\\]+?\.flv(?:\?[^"'\s<>\\]*)?/i;

  // ---------- 状态 ----------
  const state = {
    recording: false,
    flvUrls: new Set(),       // 见过的所有 FLV URL（历史）
    activeFlvUrl: '',
    streamReader: null,
    streamAbort: null,
    streamSeq: 0,
    startedAt: 0
  };

  // 是否顶层 frame（仅顶层会收到 UI 控制；iframe 只做采集，但消息广播给所有 frame 也无妨）
  const isTop = (() => {
    try { return window.top === window; } catch (e) { return true; }
  })();

  // ---------- 与 ISOLATED world 通信 ----------
  function post(type, payload) {
    try {
      window.postMessage({ source: MAIN_NS, type, payload }, '*');
    } catch (e) { /* ignore */ }
  }

  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || data.source !== UI_NS) return;
    if (data.type === 'start') {
      startRecording();
    } else if (data.type === 'stop') {
      stopRecording();
    } else if (data.type === 'request-state') {
      post('state', { recording: state.recording, activeFlvUrl: state.activeFlvUrl });
    } else if (data.type === 'req-flv-url') {
      // v3.7：断流自动重试需要最新 FLV URL（播放器重连会产生新签名请求）
      scanPerformanceForFlv();
      const known = Array.from(state.flvUrls);
      if (known.length > 0) {
        post('flv-url', { url: known[known.length - 1] });
      }
    } else if (data.type === 'ping') {
      post('main-ready', { top: isTop });
    }
  });

  // ---------- URL 工具 ----------
  function extractFetchUrl(input) {
    if (!input) return '';
    if (typeof input === 'string') return input;
    if (input && typeof input.href === 'string') return input.href;
    if (input && typeof input.url === 'string') return input.url;
    return String(input);
  }

  function cleanUrl(value) {
    return String(value)
      .replace(/&amp;/g, '&')
      .replace(/[),.;\]}]+$/g, '')
      .trim();
  }

  function normalizeFlvUrl(url) {
    const s = String(url || '');
    const m = s.match(FLV_URL_RE) || s.match(ANY_FLV_RE);
    return m ? cleanUrl(m[0]) : '';
  }

  // 记录 FLV URL（历史 + 上报）
  function noteFlvUrl(url) {
    const clean = normalizeFlvUrl(url);
    if (!clean) return '';
    if (!state.flvUrls.has(clean)) {
      state.flvUrls.add(clean);
      post('flv-url', { url: clean });
    }
    return clean;
  }

  // ---------- 启停 ----------
  function startRecording() {
    if (state.recording) {
      // Service Worker 重启或 popup 重试时，页面可能已经在采集。
      // 重新回报握手并补报最新地址，避免后台一直等待开始确认。
      if (isTop) post('started', { startedAt: state.startedAt || Date.now() });
      reportLatestFlv();
      return;
    }
    state.recording = true;
    state.startedAt = Date.now();
    state.streamSeq = 0;
    if (isTop) post('started', { startedAt: state.startedAt });
    // v3.6：自动切换到最高画质档（如有多个画质）→ 触发新 FLV 请求（高码率档）
    const switched = switchToMaxQuality();
    // 补录 performance 中已有的 FLV（页面加载早于 hook 的情况）
    scanPerformanceForFlv();
    // 若刚切换了画质：新 FLV 请求将在 ~1s 内发出，等待 hook 捕获后由 flv-url 消息触发拉流，
    // 此时不立即上报旧档 URL，避免 background 先拉起低码率流
    if (switched) {
      if (isTop) post('log', '正在等待最高画质流建立...');
      scheduleReportLatestFlv(1200);
      return;
    }
    // 未切换（单档或已是最优）：直接上报最新 FLV URL
    reportLatestFlv();
  }

  function reportLatestFlv() {
    const known = Array.from(state.flvUrls);
    if (known.length > 0) {
      const url = known[known.length - 1];
      post('flv-url', { url, force: true });
      if (isTop) post('log', '开始录制，已重新发起直播流拉取...');
    } else {
      if (isTop) post('log', '开始录制，等待捕获直播流...（切换清晰度/重连时会自动抓到）');
    }
  }

  let reportFlvTimer = 0;
  function scheduleReportLatestFlv(delayMs) {
    if (reportFlvTimer) clearTimeout(reportFlvTimer);
    reportFlvTimer = setTimeout(() => {
      reportFlvTimer = 0;
      reportLatestFlv();
    }, delayMs);
  }

  // v3.6：自动切到最高画质档（默认进入是「1080P 高清」档，实际存在更高码率的「1080P 高帧率」）
  // 通过点击播放器画质列表中最优档，触发播放器发出新 FLV 请求（hcv 后缀不同 → 码率更高）
  function switchToMaxQuality() {
    try {
      const items = Array.prototype.slice.call(document.querySelectorAll(
        '.xgplayer-bitrate-list li, .xgplayer-definition-list li, [class*=bitrate] li, [class*=definition] li'
      ));
      if (items.length <= 1) return false; // 单档直播间无需切换

      // 档位排序（实测直播间可能出现：1080P 高帧率 / 1080P 蓝光 / 1080P 高清 / 720P 等）
      // 优先级：高帧率 > 蓝光/原画/4K/极速 > 高清/超清 > 其余（流畅/标清）
      const rank = (t) => {
        const s = String(t || '');
        if (/高帧率/.test(s)) return 0;
        if (/蓝光|原画|4k|极速|超清/.test(s)) return 1;
        if (/高清/.test(s)) return 2;
        return 3;
      };
      const sorted = items.slice().sort((a, b) => rank(a.textContent) - rank(b.textContent));
      const best = sorted[0];
      const selected = items.find((b) => (b.className || '').includes('selected'));
      if (selected === best) return true; // 已是最优档

      best.click();
      if (isTop) post('log', '已自动切换画质：' + String(best.textContent || '').trim().slice(0, 24));
      return true;
    } catch (e) {
      if (isTop) post('log', '自动切换画质失败：' + (e && e.message));
      return false;
    }
  }

  // 从 performance 资源记录补录 FLV URL（hook 注入晚于页面加载时）
  function scanPerformanceForFlv() {
    try {
      const entries = window.performance && window.performance.getEntriesByType
        ? window.performance.getEntriesByType('resource') : [];
      for (const entry of entries) {
        const name = entry && entry.name;
        if (name) {
          const clean = normalizeFlvUrl(name);
          if (clean) {
             noteFlvUrl(clean);
          }
        }
      }
    } catch (e) { /* ignore */ }
  }
  // 初始化时也扫一次（提前收集，供 start 使用）
  try { scanPerformanceForFlv(); } catch (e) { /* ignore */ }

  function stopRecording() {
    if (!state.recording) return;
    state.recording = false;
    if (state.streamAbort) {
      try { state.streamAbort.abort(); } catch (e) { /* ignore */ }
    }
    state.streamAbort = null;
    state.streamReader = null;
    state.activeFlvUrl = '';
    if (isTop) post('stopped', { endedAt: Date.now() });
  }

  // ---------- fetch hook：捕获 FLV URL（拉流由 background 执行） ----------
  function hookFetch() {
    const originalFetch = window.fetch;
    if (typeof originalFetch !== 'function' || originalFetch.__xhsRecHooked) return;

    function hookedFetch(input, init) {
      let url = '';
      try { url = extractFetchUrl(input); } catch (e) { /* ignore */ }
      if (url) {
        const clean = normalizeFlvUrl(url);
        if (clean) {
           // 新请求：仅在 URL 首次出现时上报，避免重复启动下载。
           noteFlvUrl(clean);
        }
      }
      return originalFetch.apply(this, arguments);
    }
    hookedFetch.__xhsRecHooked = true;
    window.fetch = hookedFetch;
  }

  // ---------- XHR hook：仅记录 FLV URL ----------
  function hookXhr() {
    const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (!proto || proto.open.__xhrRecHooked) return;
    const originalOpen = proto.open;
    proto.open = function (method, url) {
      try {
        if (url) {
           const clean = normalizeFlvUrl(url);
           if (clean) noteFlvUrl(clean);
        }
      } catch (e) { /* ignore */ }
      return originalOpen.apply(this, arguments);
    };
    proto.open.__xhrRecHooked = true;
  }

  // ---------- WebSocket hook：解析评论 ----------
  function hookWebSocket() {
    if (typeof window.WebSocket !== 'function') return;
    if (window.WebSocket.__xhrRecHooked) return;
    const RealWS = window.WebSocket;

    function wrappedWS(url, protocols) {
      const inst = protocols !== undefined ? new RealWS(url, protocols) : new RealWS(url);
      try {
        inst.addEventListener('message', (event) => {
          handleWsMessage(event && event.data, inst.url || url);
        });
      } catch (e) { /* ignore */ }
      return inst;
    }
    wrappedWS.CONNECTING = 0;
    wrappedWS.OPEN = 1;
    wrappedWS.CLOSING = 2;
    wrappedWS.CLOSED = 3;
    try { wrappedWS.prototype = RealWS.prototype; } catch (e) { /* ignore */ }
    wrappedWS.__xhrRecHooked = true;
    window.WebSocket = wrappedWS;
  }

  // 评论帧解析：与参考工具 parseXhsLiveFrame 一致（outer.b.d.b，兼容 b.d.b）
  function handleWsMessage(data, wsUrl) {
    if (!state.recording) return; // 未录制不解析，省开销
    if (typeof data !== 'string' || !data || data.length < 10) return;
    let outer;
    try { outer = JSON.parse(data); } catch (e) { return; }

    // 兼容两种路径：outer.b.d.b / b.d.b
    let items = null;
    if (outer && outer.b && outer.b.d && Array.isArray(outer.b.d.b)) {
      items = outer.b.d.b;
    } else if (outer && outer.b && Array.isArray(outer.b.d && outer.b.d.b)) {
      items = outer.b.d.b;
    } else if (outer && Array.isArray(outer.b && outer.b.d && outer.b.d.b)) {
      items = outer.b.d.b;
    } else if (outer && outer.b && outer.b.d && outer.b.d.b) {
      items = outer.b.d.b;
    }
    if (!Array.isArray(items)) return;

    for (const item of items) {
      if (!item || typeof item.d !== 'string') continue;
      let decoded;
      try { decoded = JSON.parse(base64Decode(item.d)); } catch (e) { continue; }
      let customData = {};
      try { customData = JSON.parse(decoded.customData || '{}'); } catch (e) { continue; }
      if (!customData || customData.type !== 'text' || typeof customData.desc !== 'string') continue;

      const profile = customData.profile || {};
      const comment = {
        msg_id: String(decoded.msgId || item.msgId || item.msg_id || ''),
        comment_id: String(customData.commentId || ''),
        nickname: String(profile.nickname || ''),
        user_id: String(profile.user_id || ''),
        text: customData.desc,
        server_time: customData.current_time || decoded.ts || Date.now(),
        capture_time_ms: Date.now()
      };
      post('comment', comment);
    }
  }

  function base64Decode(str) {
    try {
      const bin = atob(str);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    } catch (e) {
      return '';
    }
  }

  // ---------- 初始化 ----------
  try {
    hookFetch();
    hookXhr();
    hookWebSocket();
    post('ready', { top: isTop });
  } catch (e) {
    post('log', { message: 'main 注入失败: ' + (e && e.message) });
  }
})();
