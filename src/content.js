/* =============================================================================
 * 抖音弹幕净化 · content script（ISOLATED world）
 * -----------------------------------------------------------------------------
 * 职责：
 *   1. 读取 chrome.storage 里的关键词规则，编译成匹配器
 *   2. MutationObserver 盯住 DOM，发现「弹幕节点」后判断是否命中，命中即移除
 *   3. 统计拦截数、最近命中，节流写回 storage 供 popup 展示
 *   4. 把规则推给 MAIN world 的 canvas 兜底钩子（以防抖音改回 canvas 渲染）
 *
 * 抖音网页端弹幕的事实依据（实测 + 上游模块）：
 *   - 容器带 class `danmu`
 *   - 每条弹幕带属性 `data-danmu-id`
 *   - 文本节点 class 含 `danMuText`
 *   - 动效是 CSS transform，不是 canvas
 * ========================================================================== */
(() => {
  'use strict';

  const NS = '__DYDF_CONTENT__';
  if (window[NS]) return;
  window[NS] = true;

  /* ---------------------------------------------------------------- 默认配置 */
  const DEFAULTS = {
    enabled: true,
    words: [],       // v1.1：[{ v: '词或正则原文', re: false }]
    keywords: '',    // v1.0 旧字段，仅用于迁移
    useRegex: false,
    caseSensitive: false,
    mode: 'remove', // remove | hide
    heuristic: true, // 精确选择器失效时，用播放器内的短文本节点兜底
    debug: false,
  };

  /* ---------------------------------------------------------------- 选择器 */
  const DANMU_BOX = [
    '.danmu',
    '[class*="danmu-container"]',
    '[class*="danmuContainer"]',
    '[class*="danmu-box"]',
    '[data-e2e*="danmu"]',
  ].join(',');

  const DANMU_ITEM = [
    '[data-danmu-id]',
    '[class*="danmu-item"]',
    '[class*="danmuItem"]',
  ].join(',');

  const PLAYER_ROOT = '[class*="isDanmuPlayer"],[class*="videoPlayer"],[class*="newVideoPlayer"]';

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TEMPLATE', 'NOSCRIPT', 'TEXTAREA', 'INPUT']);

  /* ---------------------------------------------------------------- 运行时状态 */
  let cfg = { ...DEFAULTS };
  let rules = []; // {src, kw?, re?}
  const stats = { session: 0, hits: [] }; // hits: 最近命中 [{t, k, at}]
  let flushTimer = 0;
  let pendingCount = 0;
  let stateTimer = 0;

  /* ---------------------------------------------------------------- 规则编译 */
  /** v1.0 的 keywords（多行字符串）-> v1.1 的 words 数组 */
  function normalizeWords(c) {
    if (Array.isArray(c.words) && c.words.length) return c.words;
    const out = [];
    for (const line of String(c.keywords || "").split("\n")) {
      const s = line.trim();
      if (!s || s.startsWith("#")) continue;
      out.push({ v: s, re: /^re:/.test(s) || /^\/.+\/[a-z]*$/.test(s) || !!c.useRegex });
    }
    return out;
  }

  /** 去掉 emoji 变体选择符：输入法给的 😂️(U+FE0F) 与弹幕里的 😂 才能对得上 */
  function stripVS(s) {
    return s.indexOf('\uFE0F') === -1 && s.indexOf('\uFE0E') === -1
      ? s
      : s.replace(/[\uFE0F\uFE0E]/g, '');
  }

  const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /** 编译正则：优先带 u 标志（\p{…} 这类写法需要），失败再退回不带 u */
  function mkRe(pat, baseFlags) {
    if (baseFlags.indexOf('u') === -1) {
      try { return new RegExp(pat, baseFlags + 'u'); } catch (_) {}
    }
    try { return new RegExp(pat, baseFlags); } catch (_) {}
    return null;
  }

  /** 单条词条 -> {src, kw} 或 {src, re} */
  function compileEntry(w, caseSensitive, globalRegex) {
    const v = String((w && w.v) || "").trim();
    if (!v) return null;
    const flags = caseSensitive ? "" : "i";
    if (w.re || globalRegex) {
      const m = v.match(/^\/(.+)\/([a-z]*)$/);
      let re = null;
      if (m) {
        re = mkRe(m[1], (m[2] || "").replace(/[gy]/g, "") + (caseSensitive ? "" : "i"));
      } else if (v.startsWith("re:")) {
        re = mkRe(v.slice(3), flags);
      } else {
        re = mkRe(v, flags);
      }
      if (re) return { src: v, re };
      /* 非法正则 -> 当普通关键词 */
    }
    // 普通关键词里写了 [表情]：当「任意图片表情」处理（[表情] 或 [表情:abcd1234] 都算）
    if (v.indexOf(IMG_PH) !== -1) {
      const pat = v.split(IMG_PH).map(escapeRe).join('\\[表情[^\\]]*\\]');
      const re = mkRe(pat, flags);
      if (re) return { src: v, re };
    }
    return { src: v, kw: stripVS(caseSensitive ? v : v.toLowerCase()) };
  }

  function compileRules(words, globalRegex, caseSensitive) {
    const out = [];
    for (const w of words) {
      const r = compileEntry(w, caseSensitive, globalRegex);
      if (r) out.push(r);
    }
    return out;
  }

  /** 互动区（点赞数 / 举报 / 操作按钮）里的文字不算弹幕内容 */
  const UI_TEXT_SEL = '[class*="reportIcon"],[class*="likeIcon"],[class*="danmuAction"],[class*="actionBar"],[class*="ActionItem"]';

  /**
   * 取一条弹幕的正文。
   * 抖音真实结构：<div class="…"><div class="danMuText">正文</div><div class="_ANe3QwI">
   *   <div class="… likeIcon">3</div><div class="… reportIcon">举报</div></div></div>
   * 直接取整条 textContent 会把「3举报」也算进去，所以优先只取 .danMuText。
   */
  /* 抖音图片表情：<img> 没有 alt，统一映射成占位符；带 ID 才能区分是哪一个表情 */
  const IMG_PH = '[表情]';

  /** 收集页面上出现过的图片表情（供面板点选） */
  const emojiSeen = new Map(); // id -> { src, count }

  /** 从图片地址里取表情 ID：路径最后一段（hash）的前 8 位 */
  function emojiId(img) {
    let u = '';
    try { u = img.currentSrc || img.src || ''; } catch (_) { return ''; }
    if (!u) return '';
    const p = u.split('?')[0];
    const last = p.substring(p.lastIndexOf('/') + 1);
    if (!last) return '';
    const id = last.replace(/\.[a-z0-9]+$/i, '').slice(0, 8).toLowerCase();
    // 只接受 8 位纯字母数字：过滤掉 tos-cn-i-… 这类「目录名被当文件名」的杂项
    return /^[0-9a-z]{8}$/.test(id) ? id : '';
  }

  /** 记住一个表情（最多 60 个，避免无限增长） */
  function noteEmoji(img) {
    const id = emojiId(img);
    if (!id) return IMG_PH;
    const rec = emojiSeen.get(id);
    if (rec) {
      rec.count++;
      if (!rec.src) { try { rec.src = img.src || ''; } catch (_) {} }
    } else if (emojiSeen.size < 60) {
      let src = '';
      try { src = img.src || ''; } catch (_) {}
      emojiSeen.set(id, { src, count: 1 });
    }
    return '[表情:' + id + ']';
  }

  /**
   * 取一条弹幕的正文。
   * 抖音的真实结构：<div class="danMuText"><span>文案</span><img src="…"><img></div>
   *   - 系统输入法打的 emoji 是文本字符（😂 = U+1F602）
   *   - 抖音表情面板发的是 <img>，没有 alt、没有字符
   * 所以按子节点顺序拼接：文本取 nodeValue，图片取 alt 或 [表情]；
   * 同时跳过同级互动区（likeIcon 的点赞数、reportIcon 的「举报」）。
   */
  function takeText(el) {
    const body = el.querySelector && el.querySelector('.danMuText');
    const scope = body || el;
    const out = [];
    const walk = (node, depth) => {
      if (depth > 8) return;
      const kids = node.childNodes;
      for (let i = 0; i < kids.length; i++) {
        const n = kids[i];
        if (n.nodeType === 3) { out.push(n.nodeValue || ''); continue; }
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'IMG') {
          const alt = n.getAttribute('alt');
          out.push(alt ? alt : noteEmoji(n));
          continue;
        }
        if (n.closest && n.closest(UI_TEXT_SEL)) continue;
        walk(n, depth + 1);
      }
    };
    walk(scope, 0);
    return out.join('').replace(/\s+/g, ' ').trim();
  }

  function matchKeyword(text) {
    if (!text || !rules.length) return null;
    const t = stripVS(cfg.caseSensitive ? text : text.toLowerCase());
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i];
      if (r.kw !== undefined) {
        if (t.indexOf(r.kw) !== -1) return r.src;
      } else if (r.re) {
        r.re.lastIndex = 0;
        if (r.re.test(text) || (t !== text && r.re.test(t))) return r.src;
      }
    }
    return null;
  }

  /* ---------------------------------------------------------------- 节点判定 */
  function isDanmuItem(node) {
    if (!node || node.nodeType !== 1) return false;
    return !!(node.matches && node.matches(DANMU_ITEM));
  }

  /** 把任意落在弹幕层里的节点，上溯到「弹幕容器的直接子级」= 一整条弹幕 */
  function outerInBox(node) {
    let box = null;
    try {
      box = node.parentElement && node.parentElement.closest(DANMU_BOX);
    } catch (_) {
      return null;
    }
    if (!box) return null;
    let top = node;
    while (top.parentElement && top.parentElement !== box) top = top.parentElement;
    return top === box ? null : top;
  }

  /** 兜底：播放器里、绝对定位、短文本、带位移/动画的元素 —— 基本只可能是弹幕 */
  function looksLikeDanmu(node) {
    if (!cfg.heuristic) return false;
    if (SKIP_TAGS.has(node.tagName)) return false;
    if (!node.textContent || node.textContent.length > 120) return false;
    let root = null;
    try {
      root = node.closest(PLAYER_ROOT);
    } catch (_) {}
    if (!root) return false;
    // 只在「弹幕层」该出现的位置兜底：不能是按钮/链接等交互元素
    if (node.closest('button,a,input,textarea,select')) return false;
    let st;
    try {
      st = getComputedStyle(node);
    } catch (_) {
      return false;
    }
    if (st.position !== 'absolute' && st.position !== 'fixed') return false;
    if (st.visibility === 'hidden' || st.display === 'none') return false;
    const tr = st.transform;
    const hasMove = (tr && tr !== 'none') || (st.animationName && st.animationName !== 'none') ||
      (st.transitionProperty && st.transitionProperty !== 'none');
    return !!hasMove;
  }

  function syncState() {
    try {
      document.documentElement.setAttribute('data-dydf', JSON.stringify({
        on: cfg.enabled, rules: rules.length, session: stats.session,
      }));
    } catch (_) {}
  }

  /* ---------------------------------------------------------------- 拦截执行 */
  function kill(node, keyword) {
    const text = takeText(node).slice(0, 80);
    if (cfg.mode === 'hide') {
      node.style.setProperty('display', 'none', 'important');
      node.style.setProperty('visibility', 'hidden', 'important');
      node.setAttribute('data-dydf-blocked', '1');
    } else {
      // 先藏后删，避免移除瞬间的重排被看到
      node.style.setProperty('display', 'none', 'important');
      const parent = node.parentNode;
      if (parent) parent.removeChild(node);
    }
    pendingCount++;
    stats.session++;
    stats.hits.unshift({ t: text, k: keyword, at: Date.now() });
    if (stats.hits.length > 20) stats.hits.length = 20;
    if (cfg.debug) console.log('[抖音弹幕净化] 已拦截:', text, '← 命中规则:', keyword);
    if (!stateTimer) stateTimer = setTimeout(() => { stateTimer = 0; syncState(); }, 200);
    scheduleFlush();
  }

  function handleNode(node) {
    if (node.nodeType !== 1) return;
    if (SKIP_TAGS.has(node.tagName)) return;

    // 主路径：只要这个节点（或它的祖先）落在弹幕层里，就上溯到「一条弹幕」再判
    const outer = outerInBox(node);
    if (outer) {
      // 弹幕层里也可能有交互控件（举报/删除按钮），别误伤
      if (outer.closest('button,a,input,textarea,select')) return;
      const text = takeText(outer);
      if (text && text.length <= 300) {
        const kw = matchKeyword(text);
        if (kw) kill(outer, kw);
      }
      return;
    }

    // 新增的是整个弹幕层（切视频 / 重建）：把已有子节点都过一遍
    let isBox = false;
    try { isBox = node.matches(DANMU_BOX); } catch (_) {}
    if (isBox) {
      for (const child of [...node.children]) {
        const kw = matchKeyword(takeText(child));
        if (kw) kill(child, kw);
      }
      return;
    }

    // 兜底路径：抖音改了容器 class，也还能靠「播放器内 + 绝对定位 + 位移」抓到
    if (looksLikeDanmu(node)) {
      const kw = matchKeyword(takeText(node));
      if (kw) kill(node, kw);
    }
  }

  /* ---------------------------------------------------------------- 观察器 */
  let mo = null;

  function startObserver() {
    if (mo) return;
    const root = document.documentElement || document.body;
    if (!root) {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
      return;
    }
    mo = new MutationObserver((mutations) => {
      if (!cfg.enabled || !rules.length) return;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type === 'childList') {
          const added = m.addedNodes;
          for (let j = 0; j < added.length; j++) {
            const n = added[j];
            if (n.nodeType === 1) handleNode(n);
          }
        } else if (m.type === 'characterData') {
          // 文本后填（少量 React 路径会先插空壳再填字）
          const p = m.target.parentElement;
          if (p && (isDanmuItem(p) || isDanmuItem(p.parentElement))) {
            const host = isDanmuItem(p) ? p : p.parentElement;
            const kw = matchKeyword(takeText(host));
            if (kw) kill(host, kw);
          }
        }
      }
    });
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    if (cfg.debug) console.log('[抖音弹幕净化] 观察器已启动，规则数:', rules.length);
  }

  /* ---------------------------------------------------------------- 统计落盘 */
  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(flush, 1200);
  }

  function flush() {
    flushTimer = 0;
    if (!pendingCount) return;
    const n = pendingCount;
    pendingCount = 0;
    try {
      chrome.storage.local.get({ dydf_stats: { total: 0 } }, (data) => {
        const s = data.dydf_stats || { total: 0 };
        s.total = (s.total || 0) + n;
        s.updatedAt = Date.now();
        chrome.storage.local.set({ dydf_stats: s });
      });
      // 图标徽章同步本页累计拦截数
      chrome.runtime.sendMessage({ __dydf: 'count', n: stats.session });
    } catch (_) {}
  }

  /** 页面里可能已经有弹幕（比如脚本晚注入 / 单页应用切视频后） */
  function sweepExisting() {
    if (!cfg.enabled || !rules.length) return;
    let items;
    try { items = document.querySelectorAll(DANMU_ITEM); } catch (_) { return; }
    for (let i = items.length - 1; i >= 0; i--) {
      const kw = matchKeyword(takeText(items[i]));
      if (kw) kill(items[i], kw);
    }
  }

  /* ---------------------------------------------------------------- 定时兜底
   * 观察器是主路径；这里每 800ms 再扫一遍弹幕层的直接子级，
   * 兜住「先插空壳、文本后来才填」「React 批量提交绕过 childList」这两种漏网情况。 */
  let sweepTimer = 0;

  function startSweep() {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => {
      if (!cfg.enabled || !rules.length) return;
      let boxes;
      try { boxes = document.querySelectorAll(DANMU_BOX); } catch (_) { return; }
      for (const box of boxes) {
        const kids = [...box.children];
        for (let i = 0; i < kids.length; i++) {
          const el = kids[i];
          if (!el.isConnected) continue;
          const text = takeText(el);
          if (!text || text.length > 300) continue;
          const kw = matchKeyword(text);
          if (kw) kill(el, kw);
        }
      }
    }, 800);
  }

  /* ---------------------------------------------------------------- 配置同步 */
  function pushToMainWorld() {
    // MAIN world 的 canvas 兜底钩子需要同一套规则
    try {
      window.postMessage({
        __dydf: 'rules',
        enabled: cfg.enabled,
        cs: cfg.caseSensitive,
        rules: rules.map((r) => (r.kw !== undefined ? { kw: r.kw } : { pat: r.re.source, flags: r.re.flags })),
      }, '*');
    } catch (_) {}
  }

  function applyConfig(next) {
    cfg = { ...DEFAULTS, ...(next || {}) };
    cfg.words = normalizeWords(cfg);
    rules = cfg.enabled ? compileRules(cfg.words, cfg.useRegex, cfg.caseSensitive) : [];
    pushToMainWorld();
    if (cfg.enabled) { startObserver(); startSweep(); }
    // 给页面留一个可观测状态（也方便排查「到底有没有生效」）
    syncState();
    if (cfg.debug) console.log('[抖音弹幕净化] 配置已更新，规则数:', rules.length, cfg);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!changes.dydf_config) return;
    applyConfig(changes.dydf_config.newValue);
  });

  chrome.storage.local.get({ dydf_config: DEFAULTS }, (data) => {
    applyConfig(data.dydf_config);
    // 配置就绪后补扫一次已有节点
    sweepExisting();
    setTimeout(sweepExisting, 1500);
  });


  /* ---------------------------------------------------------------- 表情库抓取
   * 抖音弹幕输入框旁有自己的表情面板。打开它，DOM 里就是一排 <img>，
   * 取图片地址末段 hash 前 8 位当作表情 ID，攒成一份本地表情库，
   * 之后不用等某条弹幕出现，也能直接从面板里挑要屏蔽的表情。 */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 找弹幕输入框旁边那个表情按钮（结构改了就靠 aria/title/svg 兜底） */
  function findEmojiButton() {
    const cands = [];
    const push = (el, score) => { if (el && el.click) cands.push({ el, score }); };

    // 1) aria / title 含「表情」
    for (const el of document.querySelectorAll('[aria-label],[title]')) {
      const t = (el.getAttribute('aria-label') || '') + (el.getAttribute('title') || '');
      if (/表情|emoji/i.test(t)) push(el, 10);
    }
    // 2) class 含 emoji
    for (const el of document.querySelectorAll('[class*="emoji"],[class*="Emoji"]')) {
      if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || el.tagName === 'DIV') push(el, 6);
    }
    // 3) 弹幕输入框附近、use[href*=emoji] 的父级
    const inp = document.querySelector('input[placeholder*="弹幕"],textarea[placeholder*="弹幕"],input[placeholder*="友好"]');
    if (inp) {
      let box = inp.parentElement;
      for (let i = 0; i < 4 && box; i++) {
        for (const svg of box.querySelectorAll('svg')) {
          const useHref = svg.querySelector('use') && (svg.querySelector('use').getAttribute('href') || svg.querySelector('use').getAttribute('xlink:href') || '');
          if (/emoji|smile|face/i.test(useHref)) push(svg.parentElement || svg, 8);
        }
        box = box.parentElement;
      }
    }
    cands.sort((a, b) => b.score - a.score);
    return cands.length ? cands[0].el : null;
  }

  /** 是不是「像表情」的图片：douyinpic 域名 + 12~64px */
  function isEmojiImg(im) {
    const src = im.currentSrc || im.src || '';
    if (!src || src.indexOf('douyinpic') === -1) return false;
    if (!emojiId(im)) return false;
    let r;
    try { r = im.getBoundingClientRect(); } catch (_) { return false; }
    const w = r.width || im.naturalWidth;
    const h = r.height || im.naturalHeight;
    return w >= 12 && w <= 64 && h >= 12 && h <= 64;
  }

  /** 收集表情图片；scope 给了就只在其内部找 */
  function collectEmojiImgs(scope) {
    const out = new Map();
    const root = scope || document;
    const imgs = root.querySelectorAll('img');
    for (let i = 0; i < imgs.length; i++) {
      const im = imgs[i];
      if (!isEmojiImg(im)) continue;
      const id = emojiId(im);
      const src = im.currentSrc || im.src || '';
      if (out.has(id)) out.get(id).count++;
      else out.set(id, { id, src, count: 1 });
    }
    return [...out.values()];
  }

  /** 从「一堆小表情图」反推它们的公共容器，用来锁定表情面板本身 */
  function findEmojiPanel() {
    let best = null;
    const boxes = document.querySelectorAll('div,ul,section,dl');
    for (let i = 0; i < boxes.length; i++) {
      const el = boxes[i];
      const imgs = el.querySelectorAll('img');
      if (imgs.length < 5 || imgs.length > 300) continue;
      let small = 0;
      for (let j = 0; j < imgs.length && j < 60; j++) if (isEmojiImg(imgs[j])) small++;
      if (small < 5) continue;
      // 面板一般是浮层
      let st;
      try { st = getComputedStyle(el); } catch (_) { continue; }
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 100 || r.height < 60) continue;
      const score = small * 10 + (st.position !== 'static' ? 30 : 0) + (/emoji|Emoji|smile/i.test(String(el.className)) ? 50 : 0);
      if (!best || score > best.score) best = { el, score, small };
    }
    return best ? best.el : null;
  }

  /** 模拟 hover：抖音的表情面板是悬停展开、移出即收，不能只靠 click() */
  function fireHover(el) {
    let r;
    try { r = el.getBoundingClientRect(); } catch (_) { r = { left: 0, top: 0, width: 1, height: 1 }; }
    const base = {
      bubbles: true, cancelable: true, view: window, button: 0,
      clientX: Math.round(r.left + r.width / 2),
      clientY: Math.round(r.top + r.height / 2),
      screenX: Math.round(r.left + r.width / 2),
      screenY: Math.round(r.top + r.height / 2),
    };
    const fire = (Ctor, type, bubbles) => {
      try { el.dispatchEvent(new Ctor(type, { ...base, bubbles })); } catch (_) {}
    };
    if (window.PointerEvent) {
      fire(PointerEvent, 'pointerover', true);
      fire(PointerEvent, 'pointerenter', false);
      fire(PointerEvent, 'pointermove', true);
    }
    fire(MouseEvent, 'mouseover', true);
    fire(MouseEvent, 'mouseenter', false);
    fire(MouseEvent, 'mousemove', true);
    if (el.focus) { try { el.focus(); } catch (_) {} }
  }

  /** 打开表情面板 → 多次扫描（覆盖懒加载/动画）→ 关回去 */
  async function scanEmojiLibrary() {
    const btn = findEmojiButton();
    const before = new Set(collectEmojiImgs(null).map((e) => e.id));

    if (btn) {
      fireHover(btn);                       // 先悬停（大多数情况靠这个展开）
      try { btn.click(); } catch (_) {}     // 少数情况下是点击
    }

    let panel = null;
    let list = [];
    // 面板可能延迟出现：分三轮扫描，取并集
    for (const wait of [250, 500, 900]) {
      await sleep(wait);
      panel = findEmojiPanel();
      const round = collectEmojiImgs(panel || null);
      const m = new Map(list.map((e) => [e.id, e]));
      for (const e of round) {
        const old = m.get(e.id);
        if (old) old.count = Math.max(old.count, e.count);
        else m.set(e.id, e);
      }
      list = [...m.values()];
      if (panel && list.length >= 20) break;   // 已经拿到一整格，不用再等
    }

    // 如果既没定位到面板、拿到的也不比原来多，就退化成「全文档 + 差集」
    if (!panel) {
      const after = collectEmojiImgs(null);
      const extra = after.filter((e) => !before.has(e.id));
      if (extra.length) list = extra;
    }

    // 把面板收回去（再 hover 一次就是 toggle / mouseout）
    if (btn && btn.isConnected) {
      try {
        btn.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, view: window }));
        btn.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, view: window }));
      } catch (_) {}
    }

    return {
      ok: true,
      usedHover: !!btn,
      panelFound: !!panel,
      count: list.length,
      list: list.sort((a, b) => b.count - a.count).slice(0, 300),
    };
  }

  /* ---------------------------------------------------------------- popup 通信 */
  // 注意：抖音页面里有一堆同域的隐藏 iframe（x-storage 之类），它们也注入了本脚本。
  // 只让顶层 frame 应答查询，否则 popup 会拿到某个 iframe 的空统计。
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg) return;
    if (msg.__dydf === 'scanEmoji') {
      if (window.top !== window) return;
      scanEmojiLibrary().then(reply, (e) => reply({ ok: false, error: String(e && e.message || e) }));
      return true;
    }
    if (msg.__dydf !== 'query') return;
    if (window.top !== window) return;
    reply({
      ok: true,
      enabled: cfg.enabled,
      rules: rules.map((r) => r.src),
      session: stats.session,
      hits: stats.hits,
      url: location.href,
      // 把「页面里到底有没有弹幕层」也报回去，方便判断为什么没拦截
      boxCount: document.querySelectorAll(DANMU_BOX).length,
      itemCount: document.querySelectorAll(DANMU_ITEM).length,
      // 页面上见过的图片表情（popup 里点一下就能加入屏蔽）
      emojis: [...emojiSeen.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 40)
        .map(([id, v]) => ({ id, src: v.src, count: v.count })),
    });
    return true;
  });

  /* ---------------------------------------------------------------- 调试辅助 */
  // 在 ISOLATED world 暴露（CDP 需切 isolated world 才能看到；主要给 popup 用）
  window.__DYDF_SCAN = () => ({
    boxCount: document.querySelectorAll(DANMU_BOX).length,
    itemCount: document.querySelectorAll(DANMU_ITEM).length,
    session: stats.session,
    rules: rules.map((r) => r.src),
  });
})();
