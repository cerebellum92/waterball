// Unified BBS Station Capability Matrix (PTT1 / PTT2 / Other BBS incl. Maple)
// Determines which PTT-specific UI surfaces & shortcuts are enabled per tab address.

const PTT1_HOST_RE = /^(?:[^.]+\.)*ptt\.cc$/i;
const PTT2_HOST_RE = /^(?:[^.]+\.)*ptt2\.cc$/i;

/**
 * Extracts the lowercase hostname from ssh/telnet/ws/wss URLs or `user@host:port` strings.
 */
export function extractStationHost(address) {
  const raw = String(address ?? '').trim();
  if (!raw) return '';

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      return String(parsed.hostname || '').toLowerCase();
    } catch {
      // fall through to manual stripping
    }
  }

  let hostPart = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const atIdx = hostPart.lastIndexOf('@');
  if (atIdx >= 0) hostPart = hostPart.slice(atIdx + 1);
  const slashIdx = hostPart.indexOf('/');
  if (slashIdx >= 0) hostPart = hostPart.slice(0, slashIdx);
  if (hostPart.startsWith('[')) {
    const closeIdx = hostPart.indexOf(']');
    if (closeIdx > 0) return hostPart.slice(1, closeIdx).toLowerCase();
  }
  const colonIdx = hostPart.indexOf(':');
  if (colonIdx >= 0) hostPart = hostPart.slice(0, colonIdx);
  return hostPart.trim().toLowerCase();
}

/**
 * Classifies a BBS address into `'ptt1'`, `'ptt2'`, or `'other'` (e.g. Maple BBS).
 */
export function classifyBbsStation(address) {
  const host = extractStationHost(address);
  if (PTT1_HOST_RE.test(host)) return 'ptt1';
  if (PTT2_HOST_RE.test(host)) return 'ptt2';
  return 'other';
}

/**
 * Returns capability flags for the given station address.
 * - `ptt1`: Full PTT feature set.
 * - `ptt2`: Shared PTT-family UI/reader/live-chat/composers; disables PTT1-web-only tools.
 * - `other`: Pure terminal mode + universal tools (keeps PushHelper & SavedArticles).
 */
export function getSiteCapabilities(address) {
  const station = classifyBbsStation(address);
  const isPtt1 = station === 'ptt1';
  const isPtt2 = station === 'ptt2';
  const isPttFamily = isPtt1 || isPtt2;

  return {
    station,
    isPtt1,
    isPtt2,
    isPttFamily,
    appMode: isPttFamily,
    articleReader: isPttFamily,
    boardFilter: isPttFamily,
    boardSwitcher: isPttFamily,
    liveChat: isPttFamily,
    quickSaveArticle: isPttFamily,
    articleComposer: isPttFamily,
    mailComposer: isPttFamily,
    aidJump: isPtt1,
    aiSummary: isPtt1,
    picketReport: isPtt1,
    articleMonitor: isPtt1,
    pushHelper: true,
    savedArticles: true,
  };
}

export const TOOLBAR_BUTTON_CAPABILITY = {
  'board-btn': 'boardSwitcher',
  'aid-btn': 'aidJump',
  'article-reader-btn': 'articleReader',
  'ai-summary-btn': 'aiSummary',
  'live-chat-btn': 'liveChat',
  'quick-save-article-btn': 'quickSaveArticle',
  'picket-report-btn': 'picketReport',
  'article-monitor-btn': 'articleMonitor',
  'mobile-shell-toggle-btn': 'appMode',
};

export function isToolbarButtonSupported(buttonId, capabilities) {
  const cap = TOOLBAR_BUTTON_CAPABILITY[buttonId];
  if (!cap) return true;
  return Boolean(capabilities?.[cap]);
}

export function applyStationToolbarVisibility(
  capabilities,
  doc = typeof document !== 'undefined' ? document : null
) {
  if (!doc?.getElementById) return;
  for (const [id, cap] of Object.entries(TOOLBAR_BUTTON_CAPABILITY)) {
    const el = doc.getElementById(id);
    el?.classList?.toggle?.('site-cap-hidden', !capabilities?.[cap]);
  }
}
