/* =============================================================================
 * 抖音弹幕净化 · main world 钩子（MAIN world / document_start）
 * -----------------------------------------------------------------------------
 * 抖音现在的弹幕是 DOM 渲染，本文件是「保命兜底」：
 *   - 万一前端改回 canvas 渲染（或某些活动页 / 直播弹幕走 canvas），
 *     这里拦掉命中关键词的 fillText / strokeText，弹幕就不会被画出来。
 *   - 同时给调试留一个 window.__DYDF_PROBE()，可在控制台直接看页面状态。
 *
 * MAIN world 拿不到 chrome.* API，规则由 content script 通过 postMessage 下发。
 * ========================================================================== */
(() => {
  'use strict';

  if (window.__DYDF_MAIN__) return;
  window.__DYDF_MAIN__ = true;

  /* ------------------------------------------------------------- 规则匹配器 */
  let enabled = true;
  let caseSensitive = false;
  let rules = []; // {kw} | {re}
  let hits = 0;   // canvas 层拦下的次数
  let samples = []; // 最近看到的 canvas 文本（调试用，仅保留 30 条）

  /** 规则由 content script 编译好下发：[{kw}] 或 [{pat, flags}] */
  function setRules(list, caseSensitive) {
    rules = [];
    for (const r of list || []) {
      try {
        if (r && typeof r.kw === "string") rules.push({ kw: r.kw });
        else if (r && typeof r.pat === "string") rules.push({ re: new RegExp(r.pat, r.flags || (caseSensitive ? "" : "i")) });
      } catch (_) {}
    }
  }

  function stripVS(s) {
    return s.indexOf('️') === -1 && s.indexOf('︎') === -1 ? s : s.replace(/[️︎]/g, '');
  }

  function blocked(text) {
    if (!enabled || !rules.length) return false;
    const t = stripVS(caseSensitive ? text : text.toLowerCase());
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i];
      if (r.kw !== undefined) {
        if (t.indexOf(r.kw) !== -1) return true;
      } else if (r.re) {
        r.re.lastIndex = 0;
        if (r.re.test(text)) return true;
      }
    }
    return false;
  }

  /* ------------------------------------------------------------- 规则接收 */
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__dydf !== 'rules') return;
    enabled = !!d.enabled;
    caseSensitive = !!d.cs;
    setRules(d.rules, caseSensitive);
  });

  /* ------------------------------------------------------------- canvas 兜底 */
  const proto = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
  if (proto) {
    const origFill = proto.fillText;
    const origStroke = proto.strokeText;

    proto.fillText = function (text, ...rest) {
      try {
        if (typeof text === 'string' && text) {
          if (samples.length < 30 && !samples.includes(text)) samples.push(text.slice(0, 60));
          if (blocked(text)) { hits++; return; }
        }
      } catch (_) {}
      return origFill.call(this, text, ...rest);
    };

    proto.strokeText = function (text, ...rest) {
      try {
        if (typeof text === 'string' && text && blocked(text)) { hits++; return; }
      } catch (_) {}
      return origStroke.call(this, text, ...rest);
    };
  }

  /* ------------------------------------------------------------- 调试探针 */
  // 在抖音页面控制台执行：__DYDF_PROBE()
  window.__DYDF_PROBE = () => {
    const SEL_BOX = '.danmu,[class*="danmu-container"],[class*="danmuContainer"],[data-e2e*="danmu"]';
    const SEL_ITEM = '[data-danmu-id],[class*="danmu-item"],[class*="danmuItem"]';
    const boxes = document.querySelectorAll(SEL_BOX);
    const items = document.querySelectorAll(SEL_ITEM);
    const player = document.querySelector('[class*="isDanmuPlayer"]');
    // 播放器区域内所有绝对定位 + transform 的元素（弹幕的典型特征）
    const moving = [];
    if (player) {
      for (const el of player.querySelectorAll('div,span')) {
        if (el.children.length) continue;
        const txt = (el.textContent || '').trim();
        if (!txt || txt.length > 100) continue;
        const st = getComputedStyle(el);
        if ((st.position === 'absolute' || st.position === 'fixed') &&
            ((st.transform && st.transform !== 'none') || (st.animationName && st.animationName !== 'none'))) {
          moving.push({ cls: String(el.className || '').slice(0, 60), txt: txt.slice(0, 40), tr: st.transform.slice(0, 40) });
          if (moving.length >= 15) break;
        }
      }
    }
    return {
      href: location.href,
      rules: rules.length,
      canvasHits: hits,
      danmuBoxes: boxes.length,
      danmuItems: items.length,
      playerFound: !!player,
      absoluteMovingInPlayer: moving,
      canvasSamples: samples.slice(0, 10),
    };
  };
})();
