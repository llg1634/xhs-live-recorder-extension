// xhs-live-recorder - popup_downloads.js
// 纯 chrome.downloads 控制面板，不读取 IndexedDB，不使用 File System Access API。
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const BG = 'xhs-live-recorder-bg';

  let currentTabId = null;
  let currentUrl = '';
  let refreshing = false;

  function fmtBytes(value) {
    const n = Number(value) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function fmtDuration(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${p(h)}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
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

  function sendBg(message) {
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

  function setStatus(text, error) {
    const status = $('status');
    if (!status) return;
    status.textContent = text;
    status.className = error ? 'status err' : 'status rec';
  }

  function downloadLabel(state) {
    const list = Array.isArray(state && state.downloads) ? state.downloads : [];
    if (list.length === 0) return '-';
    const videos = list.filter((item) => item.kind === 'video');
    const active = videos.filter((item) => item.state === 'in_progress' && !item.stalled).length;
    const complete = videos.filter((item) => item.state === 'complete').length;
    const interrupted = videos.filter((item) => item.state === 'interrupted').length;
    const latest = videos[videos.length - 1] || list[list.length - 1];
    const name = latest && latest.filename ? latest.filename.split(/[\\/]/).pop() : '';
    const parts = [`视频 ${videos.length} 个`];
    if (active) parts.push(`${active} 个进行中`);
    if (complete) parts.push(`${complete} 个已完成`);
    if (interrupted) parts.push(`${interrupted} 个中断`);
    if (latest && latest.bytesReceived) parts.push(fmtBytes(latest.bytesReceived));
    if (latest && latest.error) parts.push(`错误：${latest.error}`);
    return `${parts.join('，')}${name ? `，最近：${name}` : ''}`;
  }

  function renderState(state) {
    const recording = !!(state && (state.recording || state.recordingTabId != null));
    const recState = $('recState');
    recState.textContent = recording ? '● 录制中' : '未开始';
    recState.style.color = recording ? '#e02a3f' : '#9a6a70';

    $('room').textContent = (state && state.roomId) || '-';
    const end = state && state.endedAt;
    const start = state && state.startedAt;
    const duration = recording && start ? Date.now() - start : (end && start ? end - start : 0);
    $('duration').textContent = fmtDuration(duration);
    $('bytes').textContent = fmtBytes(state && state.bytes);
    $('written').textContent = fmtBytes(state && state.writtenBytes);
    $('count').textContent = String((state && state.commentCount) || 0);
    $('flv').textContent = (state && state.flvUrl) || (recording ? '等待捕获...' : '未开始');
    $('segCount').textContent = state && state.segmentCount ? `${state.segmentCount} 段` : '-';
    $('channel').textContent = '浏览器下载';
    $('downloadState').textContent = downloadLabel(state);

    const btn = $('toggleBtn');
    if (recording) {
      btn.textContent = '停止录制';
      btn.classList.remove('primary');
      btn.classList.add('secondary');
    } else {
      btn.textContent = '开始录制';
      btn.classList.add('primary');
      btn.classList.remove('secondary');
    }
    btn.disabled = false;

    const status = $('status');
    const pageIsLive = isLivestreamUrl(currentUrl) || (recording && state && isLivestreamUrl(state.url));
    if (!pageIsLive) {
      status.textContent = '未检测到直播间页面，请先打开小红书直播间';
      status.className = 'status err';
      btn.disabled = true;
    } else if (recording && state.tabId != null && currentTabId !== state.tabId) {
      status.textContent = '录制位于其他标签页，当前按钮可停止该录制';
      status.className = 'status rec';
    } else if (recording) {
      status.textContent = state.lastError || '正在录制中...';
      status.className = state.lastError ? 'status err' : 'status rec';
    } else {
      status.textContent = state && state.lastError ? state.lastError : '就绪';
      status.className = state && state.lastError ? 'status err' : 'status';
      btn.disabled = false;
    }
  }

  async function getActiveTab() {
    return new Promise((resolve) => {
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs && tabs[0]));
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const tab = await getActiveTab();
      if (!tab) {
        currentTabId = null;
        currentUrl = '';
        $('page').textContent = '无法获取标签页';
        $('url').textContent = '-';
        renderState(null);
        return;
      }
      currentTabId = tab.id;
      currentUrl = tab.url || '';
      $('page').textContent = isLivestreamUrl(currentUrl) ? '小红书直播间' : '非直播间页面';
      $('url').textContent = currentUrl || '-';
      const state = await sendBg({ type: 'get-state' });
      if (state && state.ok) {
        if (!state.roomId && currentUrl) {
          const guessed = await sendBg({ type: 'guess-room', url: currentUrl });
          if (guessed && guessed.ok) state.roomId = guessed.roomId;
        }
        renderState(state);
      } else {
        renderState(null);
      }
    } finally {
      refreshing = false;
    }
  }

  async function setAutoRetry() {
    const checkbox = $('autoRetry');
    if (!checkbox) return;
    try {
      const pref = await new Promise((resolve) => {
        chrome.storage.local.get('autoRetry', (value) => {
          if (chrome.runtime.lastError) resolve({});
          else resolve(value || {});
        });
      });
      checkbox.checked = pref.autoRetry !== false;
    } catch (e) {
      checkbox.checked = true;
    }
    checkbox.addEventListener('change', () => {
      try { chrome.storage.local.set({ autoRetry: checkbox.checked }); } catch (e) { /* ignore */ }
    });
  }

  $('toggleBtn').addEventListener('click', async () => {
    const button = $('toggleBtn');
    button.disabled = true;
    const state = await sendBg({ type: 'get-state' });
    if (!state || !state.ok) {
      setStatus('后台服务不可用，请重新加载扩展', true);
      button.disabled = false;
      return;
    }

    if (state.recording) {
      setStatus('正在停止并生成评论文件...', false);
      const stopTabId = state.tabId != null ? state.tabId : currentTabId;
      const result = await sendBg({ type: 'stop-export', tabId: stopTabId });
      if (result && result.ok) {
        const active = result.activeDownloads ? result.activeDownloads.length : 0;
        setStatus(active
          ? `已停止采集；${active} 个视频下载仍在进行，未自动取消`
          : `已停止录制（${result.commentFiles || 0} 个评论文件已发起下载）`, false);
        const exportStatus = $('exportStatus');
        exportStatus.style.display = 'block';
        exportStatus.textContent = result.warning || '视频下载任务和评论文件已保留在浏览器下载记录中';
      } else {
        setStatus('停止失败：后台没有响应', true);
      }
    } else {
      if (currentTabId == null) {
        setStatus('无法获取当前标签页', true);
        button.disabled = false;
        return;
      }
      const result = await sendBg({ type: 'start', tabId: currentTabId });
      if (result && result.ok) {
        setStatus('已确认页面开始采集，等待 FLV 下载任务...', false);
      } else {
        setStatus((result && result.error) || '开始失败，请刷新直播间后重试', true);
      }
    }
    button.disabled = false;
    await refresh();
  });

  $('openDirBtn').addEventListener('click', async () => {
    try {
      // 在 popup 的用户点击上下文中直接调用，避免后台异步消息导致系统文件管理器未唤起。
      chrome.downloads.showDefaultFolder();
      setStatus('已打开浏览器默认下载文件夹', false);
    } catch (e) {
      const result = await sendBg({ type: 'open-folder' });
      if (result && result.ok) setStatus('已打开浏览器默认下载文件夹', false);
      else setStatus((result && result.error) || '无法打开浏览器下载文件夹', true);
    }
  });

  $('pickDirBtn').addEventListener('click', () => {
    try {
      chrome.downloads.showDefaultFolder();
      setStatus('已打开浏览器默认下载文件夹', false);
    } catch (e) {
      setStatus('无法打开浏览器默认下载文件夹', true);
    }
  });

  $('clearCacheBtn').addEventListener('click', async () => {
    const ok = window.confirm('确定清理插件内部记录？\n\n只会清除下载任务和评论统计，不会取消下载，也不会删除已保存的文件。');
    if (!ok) return;
    const button = $('clearCacheBtn');
    button.disabled = true;
    const result = await sendBg({ type: 'clear-runtime' });
    if (result && result.ok) setStatus('插件记录已清理，浏览器下载文件不受影响', false);
    else setStatus((result && result.error) || '清理失败', true);
    button.disabled = false;
    await refresh();
  });

  // 纯下载方案没有待导出的 IndexedDB 缓存按钮。
  const exportButton = $('exportDataBtn');
  if (exportButton) exportButton.style.display = 'none';

  void setAutoRetry();
  void refresh();
  setInterval(() => void refresh(), 1000);
})();
