/* 抖音弹幕净化 · background（service worker）
 * 职责：首次安装写入默认配置；把页面拦截数同步到扩展图标的徽章上。 */

const DEFAULTS = {
  enabled: true,
  words: [],
  keywords: '',
  useRegex: false,
  caseSensitive: false,
  mode: 'remove',
  heuristic: true,
  debug: false,
};

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get({ dydf_config: null }, (d) => {
    if (!d.dydf_config) chrome.storage.local.set({ dydf_config: DEFAULTS });
  });
  chrome.action.setBadgeBackgroundColor({ color: '#2fd07a' });
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.__dydf !== 'count') return;
  const n = Number(msg.n) || 0;
  try {
    chrome.action.setBadgeText({ tabId: sender.tab && sender.tab.id, text: n ? String(n > 999 ? '999+' : n) : '' });
  } catch (_) {}
});

// content script 启动时问一句「当前配置」，避免读 storage 的时序差异
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.__dydf !== 'config') return;
  chrome.storage.local.get({ dydf_config: DEFAULTS }, (d) => reply({ ...DEFAULTS, ...(d.dydf_config || {}) }));
  return true;
});
