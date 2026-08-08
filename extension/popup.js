// xhs-live-recorder - popup.js
// 唯一操作界面 + 唯一写盘上下文（v3.4）：
// 停止并导出 → background.stop-export 落库统计 → popup 读 IndexedDB（同 origin）
// → requestPermission（本次用户手势）→ 建 时间戳_房间号 目录 → 写 video.flv + comments.*
const $ = (id) => document.getElementById(id);

let currentTabId = null;
let stat = null;            // 最近一次录制统计（用于导出）
let currentUrl = '';

const BG = 'xhs-live-recorder-bg';
const NS = 'xhs-live-recorder';

// ---------- 工具 ----------
function fmtBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${p(h)}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function isLivestreamUrl(url) {
  return /^https?:\/\/[^/]*xiaohongshu\.com\/livestream\//i.test(url || '');
}

function sendBg(message) {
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

function sendToContent(message) {
  return new Promise((resolve) => {
    if (!currentTabId) return resolve(null);
    try {
      chrome.tabs.sendMessage(currentTabId, { target: NS, ...message }, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

// ---------- 渲染 ----------
let lastState = null;
function renderState(state) {
  lastState = state;
  const recording = !!(state && state.recording);

  const recState = $('recState');
  recState.textContent = recording ? '● 录制中' : '未开始';
  recState.style.color = recording ? '#e02a3f' : '#9a6a70';

  $('room').textContent = (state && state.roomId) || '-';
  const durMs = recording && state && state.startedAt
    ? Date.now() - state.startedAt
    : (state && state.endedAt && state.startedAt ? state.endedAt - state.startedAt : 0);
  $('duration').textContent = fmtDuration(durMs);
  $('bytes').textContent = fmtBytes((state && state.bytes) || 0);
  $('count').textContent = String((state && state.commentCount) || 0);
  $('flv').textContent = (state && state.flvUrl) || (recording ? '等待捕获...' : '未开始');
  $('segCount').textContent = (state && state.segmentCount) ? String(state.segmentCount) + ' 段' : '-';
  // v4.0：通道与写盘字节
  const chEl = $('channel');
  if (chEl) {
    chEl.textContent = !state ? '-' : (state.channel === 'download' ? '浏览器下载' : '直写输出目录');
  }
  const wbEl = $('written');
  if (wbEl) {
    wbEl.textContent = fmtBytes((state && state.writtenBytes) || 0) + (recording ? '' : '');
  }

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
  if (!isLivestreamUrl(state && state.url)) {
    status.textContent = '未检测到直播间页面，请先打开小红书直播间';
    status.className = 'status err';
    btn.disabled = true;
  } else if (recording) {
    status.textContent = '正在录制中...';
    status.className = 'status rec';
  } else {
    status.textContent = '就绪';
    status.className = 'status';
  }
}

// ---------- 刷新状态 ----------
async function refresh() {
  const tabs = await new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, resolve);
  });
  const tab = tabs && tabs[0];
  if (!tab) {
    currentTabId = null;
    $('page').textContent = '无法获取标签页';
    $('url').textContent = '-';
    renderState(null);
    return;
  }
  currentTabId = tab.id;
  currentUrl = tab.url || '';
  $('page').textContent = isLivestreamUrl(tab.url) ? '小红书直播间' : '非直播间页面';
  $('url').textContent = tab.url || '-';

  const state = await sendBg({ type: 'get-state' });
  if (state && state.ok) {
    if (!state.roomId && tab.url) {
      const g = await sendBg({ type: 'guess-room', url: tab.url });
      if (g && g.ok) state.roomId = g.roomId;
    }
    if (!state.url) state.url = tab.url;
    renderState(state);
  } else {
    renderState(null);
  }
  refreshExportBtn();
}

// ---------- 扩展 IndexedDB（popup 与 background 同 origin，直接共享） ----------
const DIR_DB = 'xhs-live-recorder-bg';
const DIR_STORE = 'output-dir';
const DIR_CHUNKS = 'chunks';
const DIR_COMMENTS = 'comments';
const DIR_SESSION = 'session';
let dirDbPromise = null;

// 注意：popup 与 background 共用同一 DB（xhs-live-recorder-bg）：
// 版本号必须与 background.js 的 DB_VERSION 一致（当前 3），且 onupgradeneeded 必须创建全部 4 个 store。
function openDirDb() {
  if (dirDbPromise) return dirDbPromise;
  dirDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DIR_DB, 3);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(DIR_CHUNKS)) {
        const s = d.createObjectStore(DIR_CHUNKS, { keyPath: 'key' });
        s.createIndex('sessionId', 'sessionId', { unique: false });
      }
      if (!d.objectStoreNames.contains(DIR_COMMENTS)) {
        d.createObjectStore(DIR_COMMENTS, { keyPath: 'id', autoIncrement: true });
      }
      if (!d.objectStoreNames.contains(DIR_SESSION)) {
        d.createObjectStore(DIR_SESSION, { keyPath: 'key' });
      }
      if (!d.objectStoreNames.contains(DIR_STORE)) {
        d.createObjectStore(DIR_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dirDbPromise;
}

function dbGetAll(storeName) {
  return openDirDb().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  }));
}

function dbGet(storeName, key) {
  return openDirDb().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

async function saveDirHandle(handle, name) {
  const d = await openDirDb();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(DIR_STORE, 'readwrite');
    tx.objectStore(DIR_STORE).put({ key: 'outputDir', handle, name, updatedAt: Date.now() });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function readDirName() {
  try {
    const row = await dbGet(DIR_STORE, 'outputDir');
    return row ? row.name || '' : '';
  } catch (e) {
    return '';
  }
}

// ---------- 导出文件内容生成 ----------
function stampOf(ms) {
  const d = new Date(ms || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function buildAss(comments, roomId) {
  const esc = (t) => String(t)
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\n/g, '\\N');
  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'Collisions: Normal',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Danmaku,Microsoft YaHei,42,&H00FFFFFF,&H00FFFFFF,&H00324146,&H66000000,0,0,0,0,100,100,0,0,1,2.4,0,7,0,0,0,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];
  for (const c of comments) {
    const startMs = Math.max(0, c.relative_ms || 0);
    lines.push(`Dialogue: 0,${assTime(startMs)},${assTime(startMs + 8000)},Danmaku,,0,0,0,,{\\move(1080,140,-600,140)}${esc(c.text)}`);
  }
  return lines.join('\n');
}

function assTime(ms) {
  const total = Math.floor(ms);
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const cs = Math.floor((total % 1000) / 10);
  const p = (n, w) => String(n).padStart(w, '0');
  return `${p(h, 1)}:${p(m, 2)}:${p(s, 2)}.${p(cs, 2)}`;
}

function buildSrt(comments) {
  const lines = [];
  let i = 1;
  for (const c of comments) {
    const startMs = Math.max(0, c.relative_ms || 0);
    const who = c.nickname ? `${c.nickname}: ` : '';
    lines.push(String(i), `${srtTime(startMs)} --> ${srtTime(startMs + 3000)}`, `${who}${c.text}`, '');
    i += 1;
  }
  return lines.join('\n');
}

function srtTime(ms) {
  const total = Math.floor(ms);
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const ms2 = total % 1000;
  const p = (n, w) => String(n).padStart(w, '0');
  return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)},${p(ms2, 3)}`;
}

// ---------- 导出（popup 内执行写盘，此处有用户手势上下文） ----------
// v3.8：数据永不丢失——导出按 sessionId+segId 双层分组（多次录制/分段各自独立文件夹）
// chunks 带 sessionId/segId/ts；评论带 sessionId/segId/capture_time_ms
function groupByRecs(chunks, comments) {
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

async function exportToDir(dirHandle, subName, chunks, comments, roomId, onProgress) {
  const fileParts = [];
  if (chunks.length > 0) {
    const blob = new Blob(chunks.map((c) => c.data), { type: 'video/x-flv' });
    fileParts.push(['video.flv', blob]);
  }
  if (comments.length > 0) {
    const room = roomId || 'room';
    const jsonl = comments.map((c) => JSON.stringify({
      relative_ms: c.relative_ms,
      capture_time_ms: c.capture_time_ms,
      server_time: c.server_time,
      room_id: room,
      msg_id: c.msg_id,
      comment_id: c.comment_id,
      nickname: c.nickname,
      user_id: c.user_id,
      text: c.text
    })).join('\n');
    fileParts.push(['comments.jsonl', new Blob([jsonl], { type: 'application/x-ndjson' })]);
    fileParts.push(['comments.ass', new Blob([buildAss(comments, room)], { type: 'text/plain' })]);
    fileParts.push(['comments.srt', new Blob([buildSrt(comments)], { type: 'text/plain' })]);
  }

  if (fileParts.length === 0) return { ok: true, written: 0, reason: 'no-data' };

  // 目录级权限：query → 未授予则 request（在当前用户手势内）
  let perm = await dirHandle.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted') {
    perm = await dirHandle.requestPermission({ mode: 'readwrite' });
  }
  if (perm !== 'granted') {
    return { ok: false, error: 'permission-denied', partCount: fileParts.length };
  }

  try {
    const dir = await dirHandle.getDirectoryHandle(subName, { create: true });
    let written = 0;
    for (const [fileName, blob] of fileParts) {
      const fh = await dir.getFileHandle(fileName, { create: true });
      const w = await fh.createWritable();
      if (onProgress) onProgress(fileName);
      await w.write(blob);
      await w.close();
      written += 1;
      if (onProgress) onProgress(null, written, fileParts.length);
    }
    return { ok: true, written, subName };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), partCount: fileParts.length };
  }
}

async function doExportFromPopup(stat) {
  const exportEl = $('exportStatus');
  const statusEl = $('status');
  exportEl.style.display = 'block';
  const setExport = (t, isErr) => {
    exportEl.textContent = t;
    exportEl.style.color = isErr ? '#c0392b' : '#e02a3f';
  };

  // v3.8：直接读全库（所有历史 session），不再依赖 stat.segments；stat 可为 null（历史数据导出）
  setExport('正在读取录制数据...', false);
  const [chunks, comments] = await Promise.all([dbGetAll(DIR_CHUNKS), dbGetAll(DIR_COMMENTS)]);
  if (chunks.length === 0 && comments.length === 0) {
    setExport('没有可导出的数据（请确认主播在直播、录制已捕获流/评论）', true);
    statusEl.className = 'status err';
    return false;
  }

  // 输出目录句柄
  const dirRow = await dbGet(DIR_STORE, 'outputDir');
  const dirHandle = dirRow && dirRow.handle ? dirRow.handle : null;
  const dirName = dirRow ? dirRow.name || '' : '';
  if (!dirHandle) {
    setExport('未选择输出目录，请先点「选择」选一个文件夹', true);
    statusEl.className = 'status err';
    return false;
  }

  const roomId = (stat && stat.roomId) || (() => {
    const m = (currentUrl || '').match(/\/livestream\/([^/?#]+)/);
    return m ? m[1] : 'room';
  })();

  // v3.8：按 sessionId+segId 分组导出，每组独立文件夹（时间戳_房间号），不拼接
  const groups = groupByRecs(chunks, comments);
  if (groups.length === 0) {
    setExport('没有可导出的数据（可能未捕获到流/评论）', true);
    statusEl.className = 'status err';
    return false;
  }

  setExport(`正在写入输出目录（共 ${groups.length} 段，请保持弹窗打开）...`, false);
  const usedNames = new Set();
  let totalWritten = 0;
  const exportedIds = new Set();
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    let subDir = `${stampOf(g.startedAt || Date.now())}_${roomId}`;
    if (usedNames.has(subDir)) subDir = `${subDir}-${i + 1}`;
    usedNames.add(subDir);
    const label = groups.length > 1 ? `第 ${i + 1}/${groups.length} 组` : '';
    setExport(`${label ? label + ' ' : ''}正在写入 ${subDir} ...`, false);
    const result = await exportToDir(dirHandle, subDir, g.chunks, g.comments, roomId, (fileName, done, total) => {
      if (fileName) setExport(`${label ? label + ' ' : ''}正在写入 ${fileName} ...`, false);
      else if (done) setExport(`${label ? label + ' ' : ''}进度 ${done}/${total} 个文件...`, false);
    });
    if (!result.ok) {
      if (result.error === 'permission-denied') {
        setExport('输出目录授权失败：请重新点「选择文件夹」授权后再试', true);
      } else {
        setExport(`导出失败（${subDir}）：${result.error || '未知错误'}`, true);
      }
      statusEl.className = 'status err';
      return false;
    }
    totalWritten += result.written || 0;
    if (g.sessionId && g.sessionId !== 'unknown') exportedIds.add(g.sessionId);
  }

  if (totalWritten > 0) {
    setExport(`导出完成：${groups.length} 组、${totalWritten} 个文件已写入 ${dirName}\\`, false);
    statusEl.textContent = '导出完成';
    statusEl.className = 'status rec';
    // v3.8：仅删除已成功导出的 session 数据（不误删未导出的历史数据）
    if (exportedIds.size > 0) {
      await sendBg({ type: 'delete-session', sessionIds: Array.from(exportedIds) });
    }
    refreshExportBtn();
    return true;
  }
  setExport('没有可导出的数据（可能未捕获到流/评论）', true);
  statusEl.className = 'status err';
  return false;
}

// v3.8：检测库中是否有未导出历史数据 → 控制「导出数据」按钮显示
async function refreshExportBtn() {
  try {
    const [chunks, comments] = await Promise.all([dbGetAll(DIR_CHUNKS), dbGetAll(DIR_COMMENTS)]);
    const hasData = chunks.length > 0 || comments.length > 0;
    const recording = !!(lastState && lastState.recording);
    const btn = $('exportDataBtn');
    if (btn) btn.style.display = (hasData && !recording) ? '' : 'none';
    return hasData;
  } catch (e) {
    return false;
  }
}

// ---------- 事件 ----------
// v3.7：自动重试选项（默认开启，持久化到 chrome.storage.local）
(async () => {
  const cb = $('autoRetry');
  if (!cb) return;
  try {
    const pref = await chrome.storage.local.get('autoRetry');
    cb.checked = pref.autoRetry !== false;
  } catch (e) {
    cb.checked = true;
  }
  cb.addEventListener('change', () => {
    chrome.storage.local.set({ autoRetry: cb.checked }).catch(() => {});
  });
})();

$('toggleBtn').addEventListener('click', async () => {
  const btn = $('toggleBtn');
  btn.disabled = true;
  const state = await sendBg({ type: 'get-state' });
  const recording = !!(state && state.recording);
  if (recording) {
    // v4.0：停止录制——FLV 已实时直写硬盘，background 停流 + 补写评论文件
    stat = state;
    currentUrl = (state && state.url) || '';
    const stopResp = await sendBg({ type: 'stop-export', tabId: currentTabId });
    if (stopResp && stopResp.ok) {
      stat = { ...stat, ...stopResp };
      const status = $('status');
      const where = stopResp.channel === 'download' ? '浏览器下载目录' : '输出目录';
      status.textContent = `已停止：视频已保存到${where}（${stopResp.segments ? stopResp.segments.length : 1} 段，评论文件 ${stopResp.commentFiles || 0} 个）`;
      status.className = 'status rec';
      const exportEl = $('exportStatus');
      if (exportEl) {
        exportEl.style.display = 'block';
        exportEl.textContent = stopResp.channel === 'download'
          ? '提示：当前未授权输出目录，文件保存在浏览器下载目录（可在扩展里重新「选择」输出目录授权）'
          : `完成：${fmtBytes(stopResp.writtenBytes || 0)} 已写入 ${stopResp.segments ? stopResp.segments.length : 1} 个时间段文件夹`;
        exportEl.style.color = '#e02a3f';
      }
    } else {
      const status = $('status');
      status.textContent = '停止失败，请重试';
      status.className = 'status err';
    }
  } else {
    // 开始录制：清空导出状态显示
    const exportEl = $('exportStatus');
    if (exportEl) { exportEl.style.display = 'none'; exportEl.textContent = ''; }
    await sendBg({ type: 'start', tabId: currentTabId });
    const status = $('status');
    status.textContent = '已开始录制';
    status.className = 'status rec';
  }
  setTimeout(refresh, 700);
});

// v3.8：历史数据导出按钮（未录制但库中有数据时显示）
const exportDataBtn = $('exportDataBtn');
if (exportDataBtn) {
  exportDataBtn.addEventListener('click', async () => {
    exportDataBtn.disabled = true;
    await doExportFromPopup(null);
    exportDataBtn.disabled = false;
  });
}

// v4.0.1：打开保存文件夹按钮（通过浏览器下载记录定位；FSA 直写不暴露系统路径，提示目录名）
const openDirBtn = $('openDirBtn');
if (openDirBtn) {
  openDirBtn.addEventListener('click', async () => {
    const status = $('status');
    try {
      const items = await chrome.downloads.search({ limit: 20, orderBy: ['-startTime'] });
      const hit = (items || []).find((it) => /(video\.flv|comments\.(ass|srt|jsonl))$/.test(it.filename || ''));
      if (hit) {
        chrome.downloads.show(hit.id); // 系统文件管理器打开所在文件夹
        status.textContent = '已打开保存文件夹（浏览器下载定位）';
        status.className = 'status rec';
        return;
      }
    } catch (e) { /* ignore */ }
    status.textContent = '暂无浏览器下载记录。直写目录的文件在你点「选择」时选中的文件夹里（子文件夹：时间戳_房间号）';
    status.className = 'status';
  });
}

// v4.0：清理历史缓存（IndexedDB 中的旧版 FLV chunks/评论残留；二次确认）
const clearCacheBtn = $('clearCacheBtn');
if (clearCacheBtn) {
  clearCacheBtn.addEventListener('click', async () => {
    const ok = window.confirm('确定清理历史缓存？\n\n将删除扩展 IndexedDB 中所有未导出的旧录制数据（v4 之后视频直接写盘，不再占用缓存）。\n如需保留，请先点「导出数据」导出后再清理。');
    if (!ok) return;
    clearCacheBtn.disabled = true;
    try {
      const d = await openDirDb();
      await new Promise((resolve, reject) => {
        const tx = d.transaction([DIR_CHUNKS, DIR_COMMENTS], 'readwrite');
        tx.objectStore(DIR_CHUNKS).clear();
        tx.objectStore(DIR_COMMENTS).clear();
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      const status = $('status');
      status.textContent = '历史缓存已清理';
      status.className = 'status rec';
    } catch (e) {
      const status = $('status');
      status.textContent = '清理失败：' + (e && e.message ? e.message : e);
      status.className = 'status err';
    }
    clearCacheBtn.disabled = false;
    refreshExportBtn();
  });
}

$('pickDirBtn').addEventListener('click', async () => {
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    // 句柄直接写扩展 IndexedDB（popup 与 background 同 origin 共享），不走消息序列化
    await saveDirHandle(handle, handle.name || 'output');
    $('outdir').textContent = handle.name || 'output';
    const status = $('status');
    status.textContent = `输出目录已设为：${handle.name || 'output'}`;
    status.className = 'status rec';
  } catch (e) {
    if (e && e.name !== 'AbortError') {
      $('status').textContent = '选择目录失败：' + (e.message || e);
      $('status').className = 'status err';
    }
  }
});

// ---------- 初始化 ----------
setInterval(refresh, 1000);
refresh();
refreshOutDir();
refreshExportBtn();

// 输出目录显示（直接读扩展 IndexedDB）
async function refreshOutDir() {
  const name = await readDirName();
  $('outdir').textContent = name || '未选择（导出为浏览器下载）';
}