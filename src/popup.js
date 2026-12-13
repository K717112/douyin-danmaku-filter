/* 抖音弹幕净化 · popup 逻辑（v1.1 列表式词条） */
'use strict';

const DEFAULTS = {
  enabled: true,
  words: [],          // [{ v: '词或正则原文', re: false }]
  keywords: '',       // 旧版字段，仅用于迁移
  useRegex: false,
  caseSensitive: false,
  mode: 'remove',
  heuristic: true,
  debug: false,
};

const PRESET = ['666', '打卡', '前排', '来了来了', '第一', 're:^(.{0,2})$'];

const $ = (id) => document.getElementById(id);
const els = {
  enabled: $('enabled'), wordInput: $('wordInput'), btnAdd: $('btnAdd'),
  wordList: $('wordList'), listEmpty: $('listEmpty'), wordHint: $('wordHint'),
  caseSensitive: $('caseSensitive'), heuristic: $('heuristic'),
  modeRemove: $('modeRemove'), modeHide: $('modeHide'),
  session: $('sessionCount'), total: $('totalCount'), rules: $('ruleCount'),
  hits: $('hits'), diag: $('diag'), dot: $('statusDot'), saved: $('saved'),
  bulkPanel: $('bulkPanel'), bulkText: $('bulkText'),
  emojiPanel: $('emojiPanel'), emojiList: $('emojiList'), ver: $('ver'),
  emojiEmpty: $('emojiEmpty'), emojiTitle: $('emojiTitle'), btnScanEmoji: $('btnScanEmoji'),
  btnExportEmoji: $('btnExportEmoji'),
};

let cfg = { ...DEFAULTS };
let saveTimer = 0;
let pollTimer = 0;

/* ------------------------------------------------------------ 词条规范化 */
const esc = (s) => String(s).replace(/[<>&"]/g, (m) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[m]));

/** 判断一条输入是不是正则：re: 前缀 或 /…/flags */
function looksRegex(v) {
  return /^re:/.test(v) || /^\/.+\/[a-z]*$/.test(v);
}

/** 旧版 keywords（多行字符串）→ words 数组 */
function migrate(c) {
  if (Array.isArray(c.words) && c.words.length) return c.words;
  const raw = String(c.keywords || '');
  const out = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    out.push({ v: s, re: looksRegex(s) || !!c.useRegex });
  }
  return out;
}

/* ------------------------------------------------------------ 统计/规则数 */
function activeCount() {
  return cfg.enabled ? (cfg.words || []).length : 0;
}

function updateCounts() {
  const n = (cfg.words || []).length;
  els.wordHint.textContent = `屏蔽列表（${n}）`;
  els.rules.textContent = String(activeCount());
  els.listEmpty.hidden = n > 0;
}

/* ------------------------------------------------------------ 渲染列表 */
function renderWords() {
  const list = cfg.words || [];
  els.wordList.innerHTML = list.map((w, i) => `
    <li class="word-item" data-i="${i}">
      ${w.re ? '<span class="badge">RE</span>' : ''}
      <span class="txt" title="${esc(w.v)}">${esc(w.v)}</span>
      <button class="del" data-del="${i}" title="删除">×</button>
    </li>`).join('');
  updateCounts();
}

/* ------------------------------------------------------------ 读写配置 */
function persist(patch) {
  cfg = { ...cfg, ...patch };
  chrome.storage.local.set({ dydf_config: cfg }, () => {
    els.saved.classList.add('show');
    setTimeout(() => els.saved.classList.remove('show'), 900);
    refreshTab();
  });
}

function readConfig(cb) {
  chrome.storage.local.get({ dydf_config: DEFAULTS }, (d) => cb({ ...DEFAULTS, ...(d.dydf_config || {}) }));
}

/* ------------------------------------------------------------ 添加/删除 */
function addWord(raw) {
  const v = String(raw || '').trim();
  if (!v) return false;
  const words = cfg.words || [];
  if (words.some((w) => w.v === v)) {
    els.wordInput.value = '';
    els.wordInput.placeholder = '这个词已在列表里';
    setTimeout(() => (els.wordInput.placeholder = '输入要屏蔽的词，回车添加'), 1200);
    return false;
  }
  const re = looksRegex(v);
  const next = words.concat([{ v, re }]);
  persist({ words: next });
  renderWords();
  return true;
}

function removeWord(i) {
  const words = (cfg.words || []).slice();
  if (i < 0 || i >= words.length) return;
  words.splice(i, 1);
  persist({ words });
  renderWords();
}

/* ------------------------------------------------------------ 与页面通信 */
function activeDouyinTab(cb) {
  chrome.tabs.query({}, (tabs) => {
    const list = tabs || [];
    const dy = list.filter((t) => t.url && /douyin\.com/.test(t.url));
    cb(dy.find((t) => t.active) || dy[0] || null);
  });
}

function refreshTab() {
  chrome.tabs.query({}, (tabs) => {
    const list = tabs || [];
    const dy = list.filter((t) => t.url && /douyin\.com/.test(t.url));
    const tab = dy.find((t) => t.active) || dy[0];
    if (!tab || !tab.id) {
      els.diag.textContent = '没有打开的抖音标签页';
      return;
    }
    chrome.tabs.sendMessage(tab.id, { __dydf: 'query' }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        els.diag.textContent = '未注入（刷新一下抖音页面）';
        return;
      }
      els.session.textContent = res.session ?? 0;
      els.diag.textContent = `弹幕层 ${res.boxCount} · 条目 ${res.itemCount}`;
      renderHits(res.hits || []);
      pageEmojis = res.emojis || [];
      renderEmojis();
    });
  });
}

function renderHits(hits) {
  if (!hits.length) {
    els.hits.innerHTML = '<li>暂无命中记录</li>';
    return;
  }
  els.hits.innerHTML = hits.slice(0, 8).map((h) =>
    `<li><em>${esc(h.k)}</em> ← ${esc(h.t)}</li>`).join('');
}

/* ------------------------------------------------------------ 图片表情面板 */
let libEmojis = [];   // 本地表情库（dydf_emoji_lib）
let pageEmojis = [];  // 当前页面上出现过的

function mergedEmojis() {
  const m = new Map();
  for (const e of libEmojis) m.set(e.id, { id: e.id, src: e.src, count: e.count || 0 });
  for (const e of pageEmojis) {
    const old = m.get(e.id);
    m.set(e.id, { id: e.id, src: e.src || (old && old.src) || '', count: (e.count || 0) + ((old && old.count) || 0) });
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

function renderEmojis() {
  const list = mergedEmojis();
  const have = new Set((cfg.words || []).map((w) => w.v));
  els.emojiTitle.textContent = `图片表情（库 ${libEmojis.length} · 本页 ${pageEmojis.length}）`;
  els.emojiEmpty.hidden = list.length > 0;
  els.emojiList.innerHTML = list.map((e) => {
    const added = have.has('[表情:' + e.id + ']');
    return '<div class="emoji-cell' + (added ? ' added' : '') + '" data-emoji="' + esc(e.id) +
      '" title="[表情:' + esc(e.id) + ']' + (e.count ? ' · 出现 ' + e.count + ' 次' : '') + '">' +
      '<img src="' + esc(e.src) + '" alt="" referrerpolicy="no-referrer" loading="lazy" />' +
      '<span>' + esc(e.id.slice(0, 4)) + '</span></div>';
  }).join('');
}

els.emojiList.addEventListener('click', (ev) => {
  const cell = ev.target.closest('[data-emoji]');
  if (!cell || cell.classList.contains('added')) return;
  if (addWord('[表情:' + cell.dataset.emoji + ']')) {
    cell.classList.add('added');
    els.saved.classList.add('show');
    setTimeout(() => els.saved.classList.remove('show'), 900);
  }
});

/* 导出本地表情库 */
els.btnExportEmoji.addEventListener('click', () => {
  if (!libEmojis.length) return;
  const blob = new Blob([JSON.stringify({ version: 1, count: libEmojis.length, list: libEmojis }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'douyin-emoji-lib.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
});

/* 抓取表情库：让页面去打开自己的表情面板，把 img 全收下来 */
els.btnScanEmoji.addEventListener('click', () => {
  els.btnScanEmoji.disabled = true;
  els.btnScanEmoji.textContent = '抓取中…';
  activeDouyinTab((tab) => {
    if (!tab) {
      els.btnScanEmoji.disabled = false;
      els.btnScanEmoji.textContent = '抓取';
      els.emojiTitle.textContent = '图片表情（先打开一个抖音视频页）';
      return;
    }
    chrome.tabs.sendMessage(tab.id, { __dydf: 'scanEmoji' }, (res) => {
      els.btnScanEmoji.disabled = false;
      els.btnScanEmoji.textContent = '抓取';
      if (chrome.runtime.lastError || !res || !res.ok) {
        els.emojiTitle.textContent = '图片表情（抓取失败，刷新抖音页再试）';
        return;
      }
      const lib = (res.list || []).map((e) => ({ id: e.id, src: e.src, count: e.count }));
      if (!lib.length) {
        els.emojiTitle.textContent = '图片表情（没抓到，先在页面里打开一次表情面板）';
        return;
      }
      // 合并进已有库：内置图片优先（外链签名会过期），其它用新抓到的
      const m = new Map(libEmojis.map((e) => [e.id, e]));
      let added = 0;
      for (const e of lib) {
        const old = m.get(e.id);
        if (!old) added++;
        m.set(e.id, {
          id: e.id,
          src: old && old.builtin ? old.src : e.src,
          count: e.count,
          builtin: !!(old && old.builtin),
        });
      }
      libEmojis = [...m.values()];
      chrome.storage.local.set({ dydf_emoji_lib: libEmojis });
      renderEmojis();
      els.emojiTitle.textContent = `图片表情（库 ${libEmojis.length}）`;
    });
  });
});

function refreshTotal() {
  chrome.storage.local.get({ dydf_stats: { total: 0 } }, (d) => {
    els.total.textContent = (d.dydf_stats && d.dydf_stats.total) || 0;
  });
}

/* ------------------------------------------------------------ 事件 */
els.enabled.addEventListener('change', () => {
  els.dot.className = 'dot ' + (els.enabled.checked ? 'on' : 'off');
  persist({ enabled: els.enabled.checked });
  updateCounts();
});

els.btnAdd.addEventListener('click', () => {
  if (addWord(els.wordInput.value)) {
    els.wordInput.value = '';
    els.wordInput.focus();
  }
});

els.wordInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (addWord(els.wordInput.value)) {
      els.wordInput.value = '';
      els.wordInput.focus();
    }
  } else if (e.key === 'Escape') {
    els.wordInput.value = '';
  }
});

els.wordList.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-del]');
  if (btn) removeWord(Number(btn.dataset.del));
});

for (const [el, key] of [[els.caseSensitive, 'caseSensitive'], [els.heuristic, 'heuristic']]) {
  el.addEventListener('change', () => persist({ [key]: el.checked }));
}

for (const [el, val] of [[els.modeRemove, 'remove'], [els.modeHide, 'hide']]) {
  el.addEventListener('change', () => { if (el.checked) persist({ mode: val }); });
}

/* 预设 */
$('btnPreset').addEventListener('click', () => {
  const have = new Set((cfg.words || []).map((w) => w.v));
  const add = PRESET.filter((v) => !have.has(v)).map((v) => ({ v, re: looksRegex(v) }));
  if (!add.length) return;
  persist({ words: (cfg.words || []).concat(add) });
  renderWords();
});

/* 批量 */
$('btnBulk').addEventListener('click', () => {
  els.bulkPanel.hidden = !els.bulkPanel.hidden;
  if (!els.bulkPanel.hidden) els.bulkText.focus();
});
$('btnBulkCancel').addEventListener('click', () => { els.bulkPanel.hidden = true; });
$('btnBulkAdd').addEventListener('click', () => {
  const have = new Set((cfg.words || []).map((w) => w.v));
  const add = [];
  for (const line of String(els.bulkText.value || '').split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#') || have.has(s)) continue;
    have.add(s);
    add.push({ v: s, re: looksRegex(s) });
  }
  if (add.length) persist({ words: (cfg.words || []).concat(add) });
  els.bulkText.value = '';
  els.bulkPanel.hidden = true;
  renderWords();
});

/* 清空 */
$('btnClear').addEventListener('click', () => {
  persist({ words: [] });
  renderWords();
});

/* 导出 / 导入 */
$('btnExport').addEventListener('click', () => {
  const out = { ...cfg, version: 2 };
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'douyin-danmaku-rules.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
});

$('btnImport').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const fr = new FileReader();
  fr.onload = () => {
    try {
      const obj = JSON.parse(String(fr.result));
      if (!obj || typeof obj !== 'object') throw new Error('bad');
      const merged = { ...DEFAULTS, ...obj };
      merged.words = migrate(merged);
      fill(merged);
      persist({ words: merged.words, caseSensitive: !!merged.caseSensitive, mode: merged.mode === 'hide' ? 'hide' : 'remove', enabled: merged.enabled !== false });
      renderWords();
    } catch (err) {
      els.diag.textContent = '导入失败：不是合法 JSON';
    }
  };
  fr.readAsText(f);
  e.target.value = '';
});

/* ------------------------------------------------------------ 填充 UI */
function fill(c) {
  cfg = { ...DEFAULTS, ...c };
  cfg.words = migrate(cfg);
  els.enabled.checked = !!cfg.enabled;
  els.caseSensitive.checked = !!cfg.caseSensitive;
  els.heuristic.checked = !!cfg.heuristic;
  (cfg.mode === 'hide' ? els.modeHide : els.modeRemove).checked = true;
  els.dot.className = 'dot ' + (cfg.enabled ? 'on' : 'off');
  renderWords();
}

/* 别处改了配置就同步（不打断正在输入的人） */
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local' || !ch.dydf_config) return;
  if (document.activeElement === els.wordInput) return;
  fill(ch.dydf_config.newValue || {});
});

els.ver.textContent = 'v' + chrome.runtime.getManifest().version;

/* 表情库：优先用已存的；没有就用内置的 214 个（图片已随扩展打包，不依赖外链） */
chrome.storage.local.get({ dydf_emoji_lib: [] }, (d) => {
  libEmojis = d.dydf_emoji_lib || [];
  if (!libEmojis.length && Array.isArray(window.__DYDF_EMOJI_LIB)) {
    libEmojis = window.__DYDF_EMOJI_LIB.map((e) => ({
      id: e.id,
      src: e.file ? chrome.runtime.getURL(e.file) : (e.src || ''),
      count: 0,
      builtin: !!e.file,
    }));
    chrome.storage.local.set({ dydf_emoji_lib: libEmojis });
  }
  renderEmojis();
});

readConfig((c) => {
  fill(c);
  refreshTotal();
  refreshTab();
  pollTimer = setInterval(() => { refreshTab(); refreshTotal(); }, 1500);
});

window.addEventListener('unload', () => clearInterval(pollTimer));
