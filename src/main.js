import { TabManager } from './tab_manager.js';
import { settingsManager, getDefaultAddress } from './settings.js';
import { imagePreview } from './image_preview.js';
import { articleReader } from './article_reader.js';
import { SearchWidget } from './search.js';
import { autoLoginManager } from './auto_login.js';
import { PaletteWidget } from './palette.js';
import { notificationManager } from './notifications.js';
import { exportModal } from './exporter.js';
import { BoardSwitcherWidget } from './board_switcher.js';
import { AidJumpModal } from './aid_jump_modal.js';
import { PicketReportModal } from './picket_report_modal.js';
import { LiveChatModal } from './live_chat_modal.js';
import { UpdateModal } from './update_modal.js';
import { UpdateChecker } from './updater.js';
import { PushHelper } from './push_helper.js';
import { blacklistManager } from './blacklist.js';
import { writeClipboardText, readClipboardText, readClipboardImage, extractClipboardImage, isTouchDevice, isIOS, safeInvoke, isTauri, openExternalUrl } from './platform.js';
import { uploadImageToHost, deleteUploadedImage, imageUploadHistory } from './image_uploader.js';
import { isMac, isInteractiveInputElement, translateBbsKey } from './keymap.js';

if (isTouchDevice() || isIOS()) {
  document.body.classList.add('is-mobile', 'is-touch');
}

import { ConnectionController, parseAddress } from './connection_controller.js';
import { TerminalPasteTransaction } from './paste_transaction.js';
import { ImeController } from './ime_controller.js';
import { BookmarksUI } from './bookmarks_ui.js';
import { SettingsUI } from './settings_ui.js';
import { ContextMenuController } from './context_menu.js';
import { terminalDiagnostics } from './terminal_diagnostics.js';
import { userTagsManager } from './user_tags.js';
import { userTagsUI } from './user_tags_ui.js';
import { waterballManager } from './waterball_manager.js';
import { waterballUI } from './waterball_ui.js';
import { articleMonitorManager, normalizePttArticleUrl } from './article_monitor.js';
import { articleMonitorUI } from './article_monitor_ui.js';
import { ShortcutsModal } from './shortcuts_modal.js';
import { FloatingNavDock, computeWindowFitInnerSize } from './floating_nav_dock.js';
import { QuickConnectUI } from './quick_connect_ui.js';
import { BoardFilterBar } from './board_filter_bar.js';
import { getSiteCapabilities, applyStationToolbarVisibility } from './site_capabilities.js';
import { savedArticlesManager } from './saved_articles.js';
import { SavedArticlesModal } from './saved_articles_ui.js';
import { ArticleParser } from './article_reader.js';
import { TOOLBAR_BUTTON_CATALOG, togglePinnedToolbarButton, applyToolbarButtonLayout } from './toolbar_layout.js';
import { resolveEnv, matchShortcut, getShortcutTooltip } from './shortcuts_config.js';

async function startApp() {

// Keep the native close handler in sync with the persisted preference.
safeInvoke('set_remember_window_state', {
  enabled: settingsManager.settings.rememberWindowState !== false,
}).catch(() => {});

// Prevent body & window rubber-band scrolling
document.body.addEventListener('scroll', () => {
  if (document.body.scrollLeft > 0) document.body.scrollLeft = 0;
  if (document.body.scrollTop > 0) document.body.scrollTop = 0;
});
window.addEventListener('scroll', () => {
  if (window.scrollX > 0) window.scrollTo(0, window.scrollY);
  if (window.scrollY > 0) window.scrollTo(window.scrollX, 0);
});

// DOM elements
const tabBar = document.getElementById('tab-bar');
const addressInput = document.getElementById('address-input');
const encodingSelect = document.getElementById('encoding-select');

const bookmarksSelect = document.getElementById('bookmarks-select');
const connectBtn = document.getElementById('connect-btn');
const disconnectBtn = document.getElementById('disconnect-btn');
const boardBtn = document.getElementById('board-btn');
const aidBtn = document.getElementById('aid-btn');
const exportBtn = document.getElementById('export-btn');
const paletteBtn = document.getElementById('palette-btn');
const articleReaderBtn = document.getElementById('article-reader-btn');
const aiSummaryBtn = document.getElementById('ai-summary-btn');
const quickSaveArticleBtn = document.getElementById('quick-save-article-btn');
const liveChatBtn = document.getElementById('live-chat-btn');
const mouseBrowsingBtn = document.getElementById('mouse-browsing-btn');
const pushHelperBtn = document.getElementById('push-helper-btn');
const addBookmarkBtn = document.getElementById('add-bookmark-btn');
const settingsBtn = document.getElementById('settings-btn');
const shortcutsBtn = document.getElementById('shortcuts-btn');
const collapseToolbarBtn = document.getElementById('collapse-toolbar-btn');
const floatingExpandBtn = document.getElementById('floating-expand-btn');
const toolbar = document.getElementById('toolbar');
const toolbarActions = document.getElementById('toolbar-actions');
const mobileToolbarFixedEnd = document.getElementById('mobile-toolbar-fixed-end');
const tabStrip = document.getElementById('tab-strip') || tabBar;
const tabBarActions = document.getElementById('tab-bar-actions');
const statusIndicator = document.getElementById('status-indicator');
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const terminalContainer = document.getElementById('terminal-container');
const imeInput = document.getElementById('ime-input');

function updateMouseBrowsingButton(enabled) {
  if (!mouseBrowsingBtn) return;
  mouseBrowsingBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  mouseBrowsingBtn.title = enabled ? '關閉滑鼠操作 BBS（保留文字選取）' : '開啟滑鼠操作 BBS';
  mouseBrowsingBtn.classList.toggle('active', enabled);
}

function updateToolbarMode() {
  if (tabBar && tabBarActions) {
    document.body.classList.remove('tabbar-icons-only');
    void tabBar.offsetWidth;
    const barRect = tabBar.getBoundingClientRect();
    const actionsRect = tabBarActions.getBoundingClientRect();
    const stripRect = tabStrip?.getBoundingClientRect();
    const stripNaturalW = tabStrip?.scrollWidth || 0;
    const topOverflows = actionsRect.right > barRect.right + 1
      || tabBar.scrollWidth > tabBar.clientWidth + 1
      || Boolean(stripRect && stripNaturalW > stripRect.width + 1 && stripRect.width < Math.min(stripNaturalW, 200));
    document.body.classList.toggle('tabbar-icons-only', topOverflows);
  }

  if (!toolbar || !toolbarActions) return;
  if (document.body.classList.contains('toolbar-collapsed')) return;

  // Measure the full text version first. This lets the toolbar switch back
  // to labels automatically when the window becomes wide enough again.
  document.body.classList.remove('toolbar-icons-only');
  void toolbar.offsetWidth;

  const toolbarRect = toolbar.getBoundingClientRect();
  const actionsRect = toolbarActions.getBoundingClientRect();
  const overflows = actionsRect.right > toolbarRect.right + 1 || toolbar.scrollWidth > toolbar.clientWidth + 1;
  document.body.classList.toggle('toolbar-icons-only', overflows);
}

window.addEventListener('toolbar-scale-changed', updateToolbarMode);

terminalContainer.addEventListener('scroll', () => {
  if (terminalContainer.scrollLeft > 0) terminalContainer.scrollLeft = 0;
  if (terminalContainer.scrollTop > 0) terminalContainer.scrollTop = 0;
});

// Global Floating Toast Helper
let globalToastTimeout = null;
function showGlobalToast(message, duration = 2200) {
  let toast = document.getElementById('waterball-global-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'waterball-global-toast';
    toast.className = 'export-toast success';
    toast.style.position = 'fixed';
    toast.style.bottom = '28px';
    toast.style.left = '50%';
    toast.style.transform = 'translateX(-50%)';
    toast.style.zIndex = '99999';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.remove('hidden');
  if (globalToastTimeout) clearTimeout(globalToastTimeout);
  globalToastTimeout = setTimeout(() => {
    toast.classList.add('hidden');
  }, duration);
}

// 1. Tab Manager Setup
const tabManager = new TabManager(tabStrip, terminalContainer, imeInput);

// 2. Auxiliary Tool Widgets
const updateChecker = new UpdateChecker();
const updateModal = new UpdateModal();
const searchWidget = new SearchWidget(() => tabManager.getActiveTab());
const paletteWidget = new PaletteWidget((data) => connectionCtrl.sendData(data), () => tabManager.getActiveTab());
const boardSwitcherWidget = new BoardSwitcherWidget((data) => connectionCtrl.sendData(data));
const aidJumpModal = new AidJumpModal({
  getActiveTab: () => tabManager.getActiveTab(),
  getTabById: id => tabManager.getTabById(id),
  getSession: id => connectionCtrl.getConnectionSession(id),
  acquireInput: id => terminalPaste.busy ? null : connectionCtrl.acquireInputLease(id),
  releaseInput: (id, token) => connectionCtrl.releaseInputLease(id, token),
  sendToTab: (id, text, session, token) => connectionCtrl.sendDataToTabAndWait(id, text, session, token),
  onShowToast: showGlobalToast,
});
const pushHelper = new PushHelper(null, () => tabManager.getActiveTab(), {
  getTabById: id => tabManager.getTabById(id),
  getSession: id => connectionCtrl.getConnectionSession(id),
  acquireInput: id => terminalPaste.busy ? null : connectionCtrl.acquireInputLease(id),
  releaseInput: (id, token) => connectionCtrl.releaseInputLease(id, token),
  sendToTab: (id, text, session, token) => connectionCtrl.sendDataToTabAndWait(id, text, session, token),
  getUserId: (tab = tabManager.getActiveTab()) => connectionCtrl.autoLoginManager?.sessions?.get(tab?.id)?.username || settingsManager?.bookmarks?.find(b => b.username)?.username || '',
  onStateChange: () => connectionCtrl?.syncAntiIdleSuppression?.(),
});
const shortcutsModal = new ShortcutsModal();
const picketReportModal = new PicketReportModal({
  tabManager,
  settingsManager,
  connectionCtrl: () => connectionCtrl,
  getUserId: (tab = tabManager.getActiveTab()) => connectionCtrl.autoLoginManager?.sessions?.get(tab?.id)?.username || settingsManager?.bookmarks?.find(b => b.username)?.username || '',
  onShowToast: showGlobalToast,
  onStateChange: () => connectionCtrl?.syncAntiIdleSuppression?.(),
});
const liveChatModal = new LiveChatModal({
  tabManager,
  settingsManager,
  imagePreview,
  getConnectionSession: id => connectionCtrl.getConnectionSession(id),
  acquireInput: id => terminalPaste.busy ? null : connectionCtrl.acquireInputLease(id),
  releaseInput: (id, token) => connectionCtrl.releaseInputLease(id, token),
  sendToTab: (id, text, session, token = null) => connectionCtrl.sendDataToTabAndWait(id, text, session, token),
  pushHelper,
  onShowToast: showGlobalToast,
  onEditUserTag: (user) => {
    userTagsUI.openModal(user);
  },
  onShowUserTooltip: (user, cx, cy) => {
    userTagsUI.showTooltip(user, cx, cy);
  },
  onHideUserTooltip: () => {
    userTagsUI.hideTooltip();
  },
  onOpenReader: (tab) => {
    if (!tab?.isConnected || !tab?.buf) {
      mobileBbsShell?.scheduleSync?.();
      return;
    }
    const screenLines = articleReader.getScreenLines(tab.buf);
    if (articleReader.isArticleScreen(screenLines)) {
      void articleReader.open(tab, { openedFromList: isMobileAppModeDesired() });
    } else if (tab.view?.getBbsState?.() === 'article-list') {
      armAutoOpenReader(tab, { isMail: false, force: true });
      connectionCtrl.sendDataToTab(tab.id, '\r');
    } else {
      showGlobalToast('目前終端機不在文章畫面中');
      mobileBbsShell?.sync?.();
    }
  },
  onStateChange: () => {
    connectionCtrl?.syncAntiIdleSuppression?.();
    if (!liveChatModal?.isOpen) mobileBbsShell?.scheduleSync?.();
  },
  getUserId: (tab = tabManager.getActiveTab()) => connectionCtrl.autoLoginManager?.sessions?.get(tab?.id)?.username || settingsManager?.bookmarks?.find(b => b.username)?.username || '',
});

function areAnyModalsOpen() {
  if (typeof document !== 'undefined') {
    if (document.querySelector('.modal-backdrop:not(.hidden)')) return true;
    if (document.querySelector('dialog[open]')) return true;
  }
  if (shortcutsModal && shortcutsModal.isOpen()) return true;
  if (document.getElementById('paste-recovery-dialog')?.open || document.getElementById('paste-confirm-dialog')?.open) return true;
  if (tabManager && tabManager.isTabSwitcherOpen && tabManager.isTabSwitcherOpen()) return true;
  if (settingsUI && settingsUI.isOpen()) return true;
  if (articleReader && articleReader.isOpen) return true;
  if (mailComposer && mailComposer.isOpen) return true;
  if (articleComposer && articleComposer.isOpen) return true;
  if (searchWidget && searchWidget.isOpen) return true;
  if (pushHelper && (pushHelper.isOpen || pushHelper.isPushing)) return true;
  if (paletteWidget && paletteWidget.isOpen) return true;
  if (exportModal && exportModal.isOpen) return true;
  if (boardSwitcherWidget && boardSwitcherWidget.isOpen) return true;
  if (aidJumpModal && aidJumpModal.isOpen) return true;
  if (userTagsUI && userTagsUI.isOpen()) return true;
  if (waterballUI && waterballUI.isOpen()) return true;
  if (articleMonitorUI && articleMonitorUI.isOpen()) return true;
  if (picketReportModal && picketReportModal.isOpen) return true;
  if (liveChatModal && liveChatModal.isOpen) return true;
  return false;
}

// 3. IME Controller
const imeCtrl = new ImeController({
  imeInput,
  terminalContainer,
  tabManager,
  onSendData: (data) => { if (!terminalPaste.busy) connectionCtrl.sendData(data); },
  getModalOpenStates: areAnyModalsOpen,
  isTouchDevice: isTouchDevice() || isIOS(),
});

// 4. Connection Controller
const connectionCtrl = new ConnectionController({
  tabManager,
  settingsManager,
  autoLoginManager,
  notificationManager,
  elements: { addressInput, encodingSelect, connectBtn, disconnectBtn, statusDot, statusText },
  onFocusTerminal: (force) => imeCtrl.focusTerminal(force),
  onShowToast: showGlobalToast,
  getModalOpenStates: areAnyModalsOpen,
});

const iosVault = null;
const iosAutoReconnect = null;
const iosReconnectModalEl = null;

function resolveVaultBookmarkForAddress(rawAddr) {
  const addr = String(rawAddr || '').trim();
  if (!addr) return null;
  const vaultBms = settingsManager.bookmarks.filter((b) => Boolean(b.hasIosVault));
  if (vaultBms.length === 0) return null;
  const exact = vaultBms.find((b) => b.address === addr);
  if (exact) return exact;
  let parsed;
  try { parsed = parseAddress(addr); } catch { return null; }
  if (!parsed?.host) return null;
  const byHostPort = vaultBms.find((b) => {
    try {
      const bp = parseAddress(b.address);
      return bp.host === parsed.host && (!parsed.port || bp.port === parsed.port);
    } catch { return false; }
  });
  if (byHostPort) return byHostPort;
  return vaultBms.find((b) => {
    try { return parseAddress(b.address).host === parsed.host; } catch { return false; }
  }) || null;
}

function connectWithOptionalIosVault(bm = null) {
  const activeTab = tabManager.getActiveTab();
  if (iosAutoReconnect) {
    const targetBm = bm || resolveVaultBookmarkForAddress(addressInput?.value);
    if (targetBm?.hasIosVault) {
      void iosAutoReconnect.connectIfVaultEnabled(targetBm);
      return;
    }
    if (activeTab?.id) iosAutoReconnect.recordManualConnect(activeTab.id, bm);
  }
  connectionCtrl.connect(bm);
}

connectionCtrl.onConnectRequest = () => connectWithOptionalIosVault(null);
connectionCtrl.onManualDisconnect = (tabId) => iosAutoReconnect?.recordManualDisconnect(tabId);
tabManager.onTabStatusChange = (tab, status) => iosAutoReconnect?.onTabStatusChange(tab, status);

if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
  const modalObserver = new MutationObserver(() => {
    connectionCtrl.syncAntiIdleSuppression();
  });
  modalObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ['class', 'open'],
    subtree: true,
  });
}

articleReader.getConnectionSession = id => connectionCtrl.getConnectionSession(id);
articleReader.sendToTab = (id, text, session) => connectionCtrl.sendDataToTabAndWait(id, text, session);
articleReader.getSwipeMode = () => settingsManager.settings.touchSwipeDirection || 'arrow';
articleReader.isAppMode = () => isMobileAppModeDesired();
articleReader.isAiSummarySupported = () => getActiveSiteCapabilities().aiSummary;
liveChatModal.isAppMode = () => isMobileAppModeDesired();
articleReader.onShowGestureBadge = (text) => showTouchGestureBadge(text);
articleReader.onOpenPushHelper = () => pushHelper.open();
articleReader.onReplyMail = (article) => {
  const rawAuthor = String(article?.author || '').trim();
  const to = rawAuthor ? rawAuthor.split('(')[0].trim() : '';
  const rawTitle = String(article?.title || '').trim();
  const subject = !rawTitle ? '' : (/^Re:/i.test(rawTitle) ? rawTitle : `Re: ${rawTitle}`);
  const originalLines = Array.isArray(article?.bodyBlocks)
    ? article.bodyBlocks.map((b) => String(b?.text ?? ''))
    : [];
  mailComposer?.open?.({ mode: 'reply', to, subject, originalLines, originalAuthor: rawAuthor });
};
articleReader.onReplyArticle = (article) => {
  const board = article?.board || article?.aidBoard || '';
  const rawTitle = String(article?.title || '').trim();
  const author = String(article?.author || '').trim();
  const originalLines = Array.isArray(article?.bodyBlocks)
    ? article.bodyBlocks.map((b) => String(b?.text ?? ''))
    : [];
  articleComposer?.open?.({ mode: 'reply', board, title: rawTitle, author, originalLines });
};
articleReader.onClose = ({ returnToList, switchToTerminal, tab }) => {
  cancelAutoOpenReader();
  if (switchToTerminal) {
    mobileShellUserOverride = 'terminal';
    syncMobileShellToggleBtn();
    mobileBbsShell?.clearHold?.();
    mobileBbsShell?.sync?.();
    syncIpadLayout();
    return;
  }
  if (returnToList && tab?.isConnected) {
    if (isMobileAppModeDesired()) {
      mobileBbsShell?.holdOverlay?.(850, { forceShow: true });
    }
    if (tab.view?.getBbsState?.() === 'reading') {
      connectionCtrl.sendDataToTab(tab.id, '\x1b[D');
    }
    mobileBbsShell?.scheduleSync?.();
  } else {
    mobileBbsShell?.scheduleSync?.();
  }
};
articleReader.onOpenLiveChat = (article) => {
  const activeTab = tabManager.getActiveTab();
  if (activeTab) {
    articleReader.close();
    liveChatModal.open(activeTab, article);
  }
};

// 5. Bookmarks UI Controller
let quickConnectUI = null;
const bookmarksUI = new BookmarksUI({
  settingsManager,
  addressInput,
  encodingSelect,
  bookmarksSelect,
  addBookmarkBtn,
  bookmarkList: document.getElementById('bookmark-list'),
  inputs: {
    bmInputName: document.getElementById('bm-input-name'),
    bmInputAddr: document.getElementById('bm-input-addr'),
    bmInputEnc: document.getElementById('bm-input-enc'),
    bmInputUser: document.getElementById('bm-input-user'),
    bmInputPass: document.getElementById('bm-input-pass'),
    bmInputTotp: document.getElementById('bm-input-totp'),
    bmBtnAdd: document.getElementById('bm-btn-add'),
    btnResetDefaultBookmarks: document.getElementById('btn-reset-default-bookmarks'),
  },
  iosVault,
  onConnect: (bm) => {
    const activeTab = tabManager.getActiveTab();
    if (activeTab?.isConnected) {
      iosAutoReconnect?.recordManualDisconnect(activeTab.id);
      connectionCtrl.disconnect().then(() => connectWithOptionalIosVault(bm));
    } else {
      connectWithOptionalIosVault(bm);
    }
  },
  onCloseModal: () => settingsUI.close(),
  onFocusTerminal: (force) => imeCtrl.focusTerminal(force),
  onShowToast: showGlobalToast,
  onBookmarksChange: () => quickConnectUI?.sync(),
});

// 6. Settings & Blacklist UI Controller
const settingsUI = new SettingsUI({
  settingsManager,
  blacklistManager,
  tabManager,
  imagePreview,
  notificationManager,
  updateChecker,
  updateModal,
  elements: {
    settingsModal: document.getElementById('settings-modal'),
    settingsBtn,
    modalCloseBtn: document.getElementById('modal-close-btn'),
    modalSaveBtn: document.getElementById('modal-save-btn'),
    settingFontFamily: document.getElementById('setting-font-family'),
    customFontGroup: document.getElementById('custom-font-group'),
    settingCustomFont: document.getElementById('setting-custom-font'),
    settingAntiIdle: document.getElementById('setting-anti-idle'),
    settingAntiIdleInterval: document.getElementById('setting-anti-idle-interval'),
    settingIosAutoReconnect: document.getElementById('setting-ios-auto-reconnect'),
    settingNotifyEnabled: document.getElementById('setting-notify-enabled'),
    settingNotifySound: document.getElementById('setting-notify-sound'),
    settingSmartDbcs: document.getElementById('setting-smart-dbcs'),
    settingMouseBrowsing: document.getElementById('setting-mouse-browsing'),
    settingFloatingNav: document.getElementById('setting-floating-nav'),
    settingWheelScroll: document.getElementById('setting-wheel-scroll'),
    settingMouseSideButton: document.getElementById('setting-mouse-side-button'),
    settingTouchSwipeDirection: document.getElementById('setting-touch-swipe-direction'),
    settingMobileAutoReader: document.getElementById('setting-mobile-auto-reader'),
    settingMobileAppMode: document.getElementById('setting-mobile-app-mode'),
    settingAutoCopy: document.getElementById('setting-auto-copy'),
    settingImageUpload: document.getElementById('setting-image-upload'),
    settingImageHostProvider: document.getElementById('setting-image-host-provider'),
    settingImageImgurClientId: document.getElementById('setting-image-imgur-client-id'),
    settingImageCustomEndpoint: document.getElementById('setting-image-custom-endpoint'),
    settingImageImgurClientGroup: document.getElementById('setting-image-imgur-client-group'),
    settingImageCustomEndpointGroup: document.getElementById('setting-image-custom-endpoint-group'),
    settingTheme: document.getElementById('setting-theme'),
    settingCursorStyle: document.getElementById('setting-cursor-style'),
    settingBlinkRate: document.getElementById('setting-blink-rate'),
    settingImagePreview: document.getElementById('setting-image-preview'),
    settingRememberWindow: document.getElementById('setting-remember-window'),
    settingAutoFitWindow: document.getElementById('setting-auto-fit-window'),
    btnFitWindowNow: document.getElementById('btn-fit-window-now'),
    settingPinnedToolbarList: document.getElementById('setting-pinned-toolbar-list'),
    btnResetPinnedToolbar: document.getElementById('btn-reset-pinned-toolbar'),
    settingToolbarScale: document.getElementById('setting-toolbar-scale'),
    settingTerminalFontScale: document.getElementById('setting-terminal-font-scale'),
    btnCheckUpdate: document.getElementById('btn-check-update'),
    updateStatusMsg: document.getElementById('update-status-msg'),
    settingBlacklistEnabled: document.getElementById('setting-blacklist-enabled'),
    settingBlacklistMode: document.getElementById('setting-blacklist-mode'),
    settingBlacklistBlockWaterball: document.getElementById('setting-blacklist-block-waterball'),
    settingBlacklistBlockPush: document.getElementById('setting-blacklist-block-push'),
    settingBlacklistEnableKeywords: document.getElementById('setting-blacklist-enable-keywords'),
    settingBlacklistGreatTreasure: document.getElementById('setting-blacklist-great-treasure'),
    greatTreasureBadge: document.getElementById('great-treasure-badge'),
    inputBlacklistAdd: document.getElementById('input-blacklist-add'),
    btnBlacklistAdd: document.getElementById('btn-blacklist-add'),
    blacklistTagsContainer: document.getElementById('blacklist-tags-container'),
    blacklistCount: document.getElementById('blacklist-count'),
    btnBlacklistImport: document.getElementById('btn-blacklist-import'),
    fileBlacklistImport: document.getElementById('file-blacklist-import'),
    btnBlacklistExportTxt: document.getElementById('btn-blacklist-export-txt'),
    btnBlacklistExportJson: document.getElementById('btn-blacklist-export-json'),
    btnBlacklistClear: document.getElementById('btn-blacklist-clear'),
    inputBlacklistKwAdd: document.getElementById('input-blacklist-kw-add'),
    btnBlacklistKwAdd: document.getElementById('btn-blacklist-kw-add'),
    blacklistKwTagsContainer: document.getElementById('blacklist-kw-tags-container'),
    blacklistKwCount: document.getElementById('blacklist-kw-count'),
    btnBlacklistKwImport: document.getElementById('btn-blacklist-kw-import'),
    fileBlacklistKwImport: document.getElementById('file-blacklist-kw-import'),
    btnBlacklistKwExportTxt: document.getElementById('btn-blacklist-kw-export-txt'),
    btnBlacklistKwClear: document.getElementById('btn-blacklist-kw-clear'),
  },
  onBookmarksRender: () => bookmarksUI.renderBookmarkList(),
  onUserTagsRender: () => userTagsUI.renderList(),
  onFocusTerminal: () => imeCtrl.focusTerminal(),
  onShowToast: showGlobalToast,
  onMouseBrowsingChange: updateMouseBrowsingButton,
  onFloatingNavChange: (enabled) => {
    floatingNavDock.setEnabled(enabled);
    syncFloatingNavDock();
  },
  onFitWindowNow: () => {
    void fitDesktopWindowToTerminal({ mode: 'shrink', notify: true });
  },
  onPinnedToolbarChange: (pinnedIds) => {
    applyPinnedToolbarLayout(pinnedIds);
  },
});

if (!isTauri() || isIOS() || document.body.classList.contains('is-mobile')) {
  document.getElementById('setting-window-aspect-group')?.classList.add('hidden');
}
if (document.body.classList.contains('is-mobile')) {
  document.getElementById('setting-pinned-toolbar-group')?.classList.add('hidden');
}

function syncCollapseButtonAppearance(collapsed) {
  if (!collapseToolbarBtn) return;
  const iconEl = collapseToolbarBtn.querySelector('.tb-icon');
  const labelEl = collapseToolbarBtn.querySelector('.tb-label');
  if (iconEl) iconEl.textContent = collapsed ? '▼' : '▲';
  if (labelEl) labelEl.textContent = collapsed ? '展開' : '收合';
  const hk = isMac ? 'Option+B' : 'Alt+B';
  collapseToolbarBtn.title = collapsed ? `展開功能列 (${hk})` : `收合功能列 (${hk})`;
}

function applyPinnedToolbarLayout(pinnedIds = settingsManager.settings.pinnedToolbarButtons) {
  applyToolbarButtonLayout({
    pinnedIds,
    tabBarActionsEl: tabBarActions,
    toolbarActionsEl: toolbarActions,
    mobileFixedEndEl: mobileToolbarFixedEnd,
    collapseBtnEl: collapseToolbarBtn,
    statusIndicatorEl: statusIndicator,
    isMobile: document.body.classList.contains('is-mobile'),
  });
  syncCollapseButtonAppearance(document.body.classList.contains('toolbar-collapsed'));
  updateToolbarMode();
}

for (const item of TOOLBAR_BUTTON_CATALOG) {
  const btn = document.getElementById(item.id);
  if (!btn) continue;
  btn.addEventListener('contextmenu', (e) => {
    if (document.body.classList.contains('is-mobile')) return;
    e.preventDefault();
    e.stopPropagation();
    const result = togglePinnedToolbarButton(settingsManager.settings.pinnedToolbarButtons, item.id);
    if (!result.changed) return;
    settingsManager.saveSettings({ pinnedToolbarButtons: result.pinned });
    applyPinnedToolbarLayout(result.pinned);
    showGlobalToast(
      result.isPinned
        ? `📌 已將「${item.label}」固定於第 1 排（收合後仍顯示）`
        : `已將「${item.label}」移回第 2 排功能列`
    );
  });
}

let initialFloatingNavCollapsed = false;
try {
  initialFloatingNavCollapsed = localStorage.getItem('waterball_floating_nav_collapsed') === 'true';
} catch (_) {}

let currentIpadLayout = { mode: 'desktop', keyboardOpen: false, effectiveHeight: window.innerHeight, keyboardInset: 0 };
let ipadBottomDock = null;
let ipadLayoutRaf = null;
let lastIpadBottomDockHeight = 0;

function shouldAutoOpenArticleReader() {
  return Boolean(
    isMobileAppModeDesired() &&
    settingsManager.settings.mobileAutoArticleReader !== false
  );
}

let autoOpenReaderState = null;

function cancelAutoOpenReader() {
  if (autoOpenReaderState?.timer) {
    clearTimeout(autoOpenReaderState.timer);
  }
  autoOpenReaderState = null;
}

function armAutoOpenReader(tab, { isMail = false, force = false } = {}) {
  if (!tab?.id || (!force && !shouldAutoOpenArticleReader())) return;
  cancelAutoOpenReader();
  autoOpenReaderState = {
    tabId: tab.id,
    isMail: Boolean(isMail),
    openedFromList: Boolean(isMobileAppModeDesired()),
    expiresAt: Date.now() + 2600,
    timer: null,
  };
  mobileBbsShell?.holdOverlay?.(900);
}

function checkAutoOpenReader(tab) {
  const st = autoOpenReaderState;
  if (!st || !tab || st.tabId !== tab.id) return;
  if (Date.now() > st.expiresAt) {
    cancelAutoOpenReader();
    return;
  }
  if (!tab.isConnected || isAnyModalOpen()) return;
  if (tab.view?.getBbsState?.() !== 'reading') return;
  const screenLines = articleReader.getScreenLines(tab.buf);
  if (!articleReader.isArticleScreen(screenLines)) return;
  const isMail = Boolean(st.isMail);
  const openedFromList = Boolean(st.openedFromList);
  cancelAutoOpenReader();
  void articleReader.open(tab, { openedFromList, isMail });
}

function sendNavDockAction(seq) {
  const activeTab = tabManager.getActiveTab();
  if (!activeTab || !activeTab.isConnected) {
    showGlobalToast('尚未連線至 BBS');
    return;
  }
  const st = activeTab.view?.getBbsState?.();
  if ((seq === '\r' || seq === '\x1b[C') && (st === 'article-list' || st === 'mail-list')) {
    armAutoOpenReader(activeTab, { isMail: st === 'mail-list' });
  }
  imagePreview.hideImmediate();
  settingsManager.recordActivity();
  connectionCtrl.sendData(seq);
}

const floatingNavDock = new FloatingNavDock({
  rootEl: document.getElementById('floating-nav-dock'),
  enabled: settingsManager.settings.floatingNavEnabled !== false,
  collapsed: initialFloatingNavCollapsed,
  canFitWindow: isTauri() && !isIOS(),
  showKeyboardToggle: isTouchDevice() || isIOS(),
  onSendAction: sendNavDockAction,
  onFitWindow: () => {
    void fitDesktopWindowToTerminal({ mode: 'shrink', notify: true });
  },
  onToggleKeyboard: () => {
    imeCtrl.toggleSoftKeyboard();
    scheduleIpadLayoutSync();
  },
  onFocusTerminal: (force) => imeCtrl.focusTerminal(force),
  onCollapsedChange: (collapsed) => {
    try {
      localStorage.setItem('waterball_floating_nav_collapsed', collapsed ? 'true' : 'false');
    } catch (_) {}
    syncFloatingNavDock();
  },
});

let landscapeBottomDockCollapsed = false;
try {
  landscapeBottomDockCollapsed = localStorage.getItem('waterball_landscape_dock_collapsed') === 'true';
} catch (_) {}

ipadBottomDock = null;

let boardFilterBar = null;
let mobileBbsShell = null;
let mobileShellUserOverride = null; // null (auto) | 'app' | 'terminal'
let isSavingTerminalArticle = false;
const mobileShellToggleBtn = document.getElementById('mobile-shell-toggle-btn');
const mobileEditorBarEl = document.getElementById('mobile-editor-bar');
const mobileOtpBarEl = document.getElementById('mobile-otp-bar');
const mobileOtpLabelEl = document.getElementById('mobile-otp-label');
const mobileOtpPasteSubmitBtn = document.getElementById('mobile-otp-paste-submit-btn');
const mobileOtpPasteOnlyBtn = document.getElementById('mobile-otp-paste-only-btn');
const mobileOtpKbdBtn = document.getElementById('mobile-otp-kbd-btn');

const mailComposer = null;
const articleComposer = null;

const MOBILE_EDITOR_SEQ_MAP = {
  'ctrl-x': '\x18',
  enter: '\r',
  'ctrl-y': '\x19',
  esc: '\x1b',
};

if (mobileEditorBarEl) {
  mobileEditorBarEl.querySelectorAll('.mobile-editor-btn[data-action]').forEach((btn) => {
    const preventSteal = (e) => { e.preventDefault?.(); };
    btn.addEventListener('pointerdown', preventSteal);
    btn.addEventListener('mousedown', preventSteal);
    btn.addEventListener('click', (e) => {
      e.stopPropagation?.();
      const seq = MOBILE_EDITOR_SEQ_MAP[btn.dataset.action];
      if (seq) sendNavDockAction(seq);
    });
  });
  document.getElementById('mobile-editor-kbd-btn')?.addEventListener('click', (e) => {
    e.stopPropagation?.();
    imeCtrl.toggleSoftKeyboard();
    scheduleIpadLayoutSync();
  });
}

function syncMobileOtpBar() {
  if (!mobileOtpBarEl) return false;
  const isTouch = document.body.classList.contains('is-mobile');
  const activeTab = tabManager.getActiveTab();
  let match = null;
  if (
    isTouch &&
    activeTab?.isConnected &&
    activeTab?.buf &&
    activeTab?.view &&
    !isAnyModalOpen() &&
    !mobileBbsShell?.isShowingOverlay?.()
  ) {
    const rows = Array.from({ length: activeTab.buf.rows }, (_, r) => activeTab.view.getRowText(r));
    const bbsState = activeTab.view.getBbsState?.() || 'unknown';
    match = null;
  }
  const show = Boolean(match);
  mobileOtpBarEl.classList.toggle('hidden', !show);
  if (show) {
    if (mobileOtpLabelEl) {
      const text = match.promptText.length > 36 ? `${match.promptText.slice(0, 35)}…` : match.promptText;
      mobileOtpLabelEl.textContent = `🔐 ${text}`;
    }
    if (mobileOtpKbdBtn) {
      mobileOtpKbdBtn.textContent = currentIpadLayout.keyboardOpen ? '⌨️ 收起' : '⌨️ 鍵盤';
    }
  }
  return show;
}

if (mobileOtpBarEl) {
  const preventSteal = (e) => { e.preventDefault?.(); };
  [mobileOtpPasteSubmitBtn, mobileOtpPasteOnlyBtn].forEach((btn) => {
    btn?.addEventListener('pointerdown', preventSteal);
    btn?.addEventListener('mousedown', preventSteal);
  });
  mobileOtpPasteSubmitBtn?.addEventListener('click', (e) => {
    e.stopPropagation?.();
    void doPaste({ appendEnter: true, trimForOtp: true, bypassFocusGuard: true });
  });
  mobileOtpPasteOnlyBtn?.addEventListener('click', (e) => {
    e.stopPropagation?.();
    void doPaste({ appendEnter: false, trimForOtp: true, bypassFocusGuard: true });
  });
  mobileOtpKbdBtn?.addEventListener('click', (e) => {
    e.stopPropagation?.();
    imeCtrl.toggleSoftKeyboard();
    scheduleIpadLayoutSync();
  });
}

function syncMobileEditorBar() {
  if (!mobileEditorBarEl) return;
  const isTouch = document.body.classList.contains('is-mobile');
  const activeTab = tabManager.getActiveTab();
  const otpVisible = Boolean(mobileOtpBarEl && !mobileOtpBarEl.classList.contains('hidden'));
  const show = Boolean(
    isTouch &&
    activeTab?.isConnected &&
    !isAnyModalOpen() &&
    !mobileBbsShell?.isShowingOverlay?.() &&
    !otpVisible &&
    (activeTab.view?.getBbsState?.() === 'compose' || currentIpadLayout.keyboardOpen)
  );
  mobileEditorBarEl.classList.toggle('hidden', !show);
}

function getTabStationAddress(tab = tabManager.getActiveTab()) {
  if (tab?.isConnected && tab?.address) return tab.address;
  const inputVal = addressInput?.value?.trim();
  return inputVal || tab?.address || getDefaultAddress();
}

function getActiveSiteCapabilities(tab = tabManager.getActiveTab()) {
  return getSiteCapabilities(getTabStationAddress(tab));
}

function syncStationCapabilities(tab = tabManager.getActiveTab()) {
  const caps = getActiveSiteCapabilities(tab);
  document.body.dataset.station = caps.station;
  applyStationToolbarVisibility(caps);
  syncMobileShellToggleBtn();
  if (!caps.appMode) {
    cancelAutoOpenReader();
    mobileBbsShell?.clearHold?.();
    mobileBbsShell?.sync?.();
  }
  ipadBottomDock?.sync?.();
  boardFilterBar?.sync?.();
  return caps;
}

function isMobileAppModeDesired() {
  if (!document.body.classList.contains('is-mobile') || tabManager.isSplit) return false;
  if (!getActiveSiteCapabilities().appMode) return false;
  if (mobileShellUserOverride === 'terminal') return false;
  if (mobileShellUserOverride === 'app') return true;
  return Boolean(
    settingsManager.settings.mobileAppMode !== false &&
    Math.min(window.innerWidth, window.innerHeight) <= 520
  );
}

function syncMobileShellToggleBtn() {
  if (!mobileShellToggleBtn) return;
  const appOn = isMobileAppModeDesired();
  const icon = mobileShellToggleBtn.querySelector('.tb-icon');
  const label = mobileShellToggleBtn.querySelector('.tb-label');
  if (icon) icon.textContent = appOn ? '🖥️' : '📱';
  if (label) label.textContent = appOn ? '終端' : 'App';
  mobileShellToggleBtn.title = appOn ? '切換為原始終端機畫面' : '切換為 App 卡片模式';
  mobileShellToggleBtn.setAttribute('aria-pressed', appOn ? 'true' : 'false');
}

async function saveCurrentTerminalArticle(targetTab = tabManager.getActiveTab()) {
  if (articleReader.isOpen && articleReader.currentArticle) {
    try {
      const { created, item } = savedArticlesManager.saveArticle(articleReader.currentArticle);
      showGlobalToast(created ? `🔖 已收藏並儲存離線快照：${item.title}` : `🔖 已更新收藏快照：${item.title}`);
      articleReader.updateBookmarkButton();
      return true;
    } catch (err) {
      showGlobalToast(`⚠️ ${err?.message || '收藏失敗'}`);
      return false;
    }
  }
  if (isSavingTerminalArticle || articleReader.isCrawling) {
    showGlobalToast('正在讀取文章中，請稍候...');
    return false;
  }
  if (!targetTab?.buf) {
    showGlobalToast('目前沒有可收藏的文章畫面');
    return false;
  }
  const screenLines = articleReader.getScreenLines(targetTab.buf);
  if (!articleReader.isArticleScreen(screenLines)) {
    showGlobalToast('請先進入文章閱讀畫面再一鍵收藏（可點「🔖 收藏夾」查看已存文章）');
    imeCtrl.focusTerminal(true);
    return false;
  }

  isSavingTerminalArticle = true;
  if (quickSaveArticleBtn) quickSaveArticleBtn.disabled = true;
  try {
    let fullLines = screenLines;
    if (targetTab.isConnected) {
      showGlobalToast('📥 正在擷取完整文章並收藏...');
      const crawled = await articleReader.crawlFullArticle(targetTab, null, null, {
        shouldContinue: () => Boolean(targetTab.isConnected && tabManager.getActiveTab() === targetTab),
      });
      if (Array.isArray(crawled) && crawled.length > 0) {
        fullLines = crawled;
      }
    }
    const parsed = ArticleParser.parseLines(fullLines);
    const { created, item } = savedArticlesManager.saveArticle(parsed, { snapshotLines: fullLines });
    showGlobalToast(created ? `🔖 已收藏完整文章與離線快照：${item.title}` : `🔖 已更新收藏與離線快照：${item.title}`);
    articleReader.updateBookmarkButton();
    imeCtrl.focusTerminal(true);
    return true;
  } catch (err) {
    showGlobalToast(`⚠️ 收藏失敗：${err?.message || err}`);
    return false;
  } finally {
    isSavingTerminalArticle = false;
    if (quickSaveArticleBtn) quickSaveArticleBtn.disabled = false;
  }
}

function openArticleWithAiSummary(targetTab = tabManager.getActiveTab()) {
  if (articleReader.isOpen) {
    const card = document.getElementById('reader-ai-summary-card');
    if (card?.classList.contains('hidden')) {
      articleReader.toggleSummary();
    }
    return true;
  }
  if (!targetTab?.buf) {
    showGlobalToast('目前沒有可分析的文章畫面');
    return false;
  }
  const screenLines = articleReader.getScreenLines(targetTab.buf);
  if (!articleReader.isArticleScreen(screenLines)) {
    showGlobalToast('請先進入文章閱讀畫面再產生 AI 懶人包');
    imeCtrl.focusTerminal(true);
    return false;
  }
  void articleReader.open(targetTab, { autoSummary: true });
  return true;
}

const savedArticlesUI = new SavedArticlesModal({
  manager: savedArticlesManager,
  onJumpToAid: (query) => {
    void aidJumpModal.open(query);
  },
  onOpenSnapshot: (item) => {
    articleReader.openSnapshot(item);
  },
  onSaveCurrentArticle: () => {
    void saveCurrentTerminalArticle();
  },
  onShowToast: showGlobalToast,
  onCloseFocusTerminal: () => imeCtrl.focusTerminal(true),
});

articleReader.isArticleSaved = (article) => savedArticlesManager.isSaved(article);
articleReader.onJumpToAid = (query) => {
  void aidJumpModal.open(query);
};
articleReader.onToggleBookmark = (article) => {
  try {
    const existing = savedArticlesManager.findByArticle(article);
    if (existing) {
      savedArticlesManager.remove(existing.id);
      showGlobalToast(`已取消收藏：${existing.title}`);
    } else {
      const { item } = savedArticlesManager.saveArticle(article);
      showGlobalToast(`🔖 已收藏並儲存離線快照：${item.title}`);
    }
  } catch (err) {
    showGlobalToast(`⚠️ ${err?.message || '收藏操作失敗'}`);
  }
};
savedArticlesManager.onChange(() => {
  if (articleReader.isOpen) articleReader.updateBookmarkButton();
});

quickSaveArticleBtn?.addEventListener('click', () => {
  void saveCurrentTerminalArticle();
});
aiSummaryBtn?.addEventListener('click', () => {
  openArticleWithAiSummary();
});
document.getElementById('saved-articles-btn')?.addEventListener('click', () => {
  savedArticlesUI.open();
});

boardFilterBar = new BoardFilterBar({
  barEl: document.getElementById('board-filter-bar'),
  getActiveTab: () => tabManager.getActiveTab(),
  getLayoutState: () => {
    const shellActive = Boolean(mobileBbsShell?.isShowingOverlay?.());
    return {
      isSplit: Boolean(tabManager.isSplit),
      isMobile: document.body.classList.contains('is-mobile'),
      allowOnTouch: shellActive || currentIpadLayout.mode === 'landscape' || currentIpadLayout.mode === 'portrait',
      allowBoardFilter: getActiveSiteCapabilities().boardFilter,
      dockPlacement: shellActive
        ? 'landscape-popover'
        : (currentIpadLayout.mode === 'portrait'
          ? 'portrait-slot'
          : (currentIpadLayout.mode === 'landscape' ? 'landscape-popover' : 'side')),
      slotEl: shellActive ? null : (ipadBottomDock?.contextRowEl || null),
      containerEl: terminalContainer,
      canvasEl: tabManager.getActiveTab()?.view?.canvas || null,
    };
  },
  connectionCtrl,
  onShowToast: showGlobalToast,
  onFocusTerminal: (force) => imeCtrl.focusTerminal(force),
  onStateChange: () => {
    ipadBottomDock?.sync();
    mobileBbsShell?.sync();
  },
});

mobileBbsShell = null;

mobileShellToggleBtn?.addEventListener('click', () => {
  const nextApp = !isMobileAppModeDesired();
  mobileShellUserOverride = nextApp ? 'app' : 'terminal';
  syncMobileShellToggleBtn();
  if (nextApp) {
    const activeTab = tabManager.getActiveTab();
    if (
      activeTab?.isConnected &&
      activeTab.view?.getBbsState?.() === 'reading' &&
      !articleReader?.isOpen &&
      articleReader.isArticleScreen(articleReader.getScreenLines(activeTab.buf))
    ) {
      void articleReader.open(activeTab, {
        openedFromList: true,
        isMail: Boolean(activeTab._lastReaderIsMail),
      });
      return;
    }
  }
  if (!nextApp) {
    mobileBbsShell?.clearHold?.();
  }
  mobileBbsShell?.sync();
  syncIpadLayout();
  showGlobalToast(nextApp ? '📱 已切換至 App 卡片模式' : '🖥️ 已切換至原始終端畫面');
});

blacklistManager.onChange(() => {
  mobileBbsShell?.scheduleSync?.();
});

const prevOnSettingsChange = settingsManager.onSettingsChange;
settingsManager.onSettingsChange = (nextSettings) => {
  prevOnSettingsChange?.(nextSettings);
  syncMobileShellToggleBtn();
  mobileBbsShell?.sync();
  syncIpadLayout();
};

syncMobileShellToggleBtn();
connectionCtrl.onUserTerminalInput = (tabId, data) => {
  boardFilterBar?.handleUserTerminalInput?.(tabId, data);
  const tab = tabManager.getTabById(tabId);
  iosAutoReconnect?.recordTerminalInput(tabId, data, getTabScreenText(tab), tab?.view?.getBbsState?.());
};

function syncFloatingNavDock() {
  const activeTab = tabManager.getActiveTab();
  floatingNavDock.update({
    isSplit: Boolean(tabManager.isSplit),
    isMobile: document.body.classList.contains('is-mobile'),
    allowOnTouch: false,
    isConnected: Boolean(activeTab?.isConnected),
    containerEl: terminalContainer,
    canvasEl: activeTab?.view?.canvas || null,
  });
  boardFilterBar?.sync();
  ipadBottomDock?.sync();
}

function syncIpadLayout() {
  const isTouch = document.body.classList.contains('is-mobile');
  const prevMode = currentIpadLayout.mode;
  const prevKbOpen = currentIpadLayout.keyboardOpen;
  currentIpadLayout = { mode: 'desktop', keyboardOpen: false, effectiveHeight: window.innerHeight, keyboardInset: 0 };

  document.body.classList.toggle('ipad-portrait', currentIpadLayout.mode === 'portrait');
  document.body.classList.toggle('ipad-landscape', currentIpadLayout.mode === 'landscape');
  document.body.classList.toggle('ipad-keyboard-open', currentIpadLayout.keyboardOpen);

  if (isTouch && currentIpadLayout.keyboardOpen) {
    const vvTop = Math.max(0, Math.round(window.visualViewport?.offsetTop || 0));
    document.documentElement.style.setProperty('--ipad-vv-top', `${vvTop}px`);
    document.documentElement.style.setProperty('--ipad-vv-height', `${currentIpadLayout.effectiveHeight}px`);
    document.documentElement.style.setProperty('--ipad-kb-inset', `${currentIpadLayout.keyboardInset}px`);
  } else {
    document.documentElement.style.removeProperty('--ipad-vv-top');
    document.documentElement.style.removeProperty('--ipad-vv-height');
    document.documentElement.style.removeProperty('--ipad-kb-inset');
    if (isTouch && prevKbOpen && (window.scrollY !== 0 || (window.visualViewport?.offsetTop || 0) !== 0)) {
      window.scrollTo(0, 0);
    }
  }
  if (!isTouch) {
    document.documentElement.style.removeProperty('--ipad-bottom-dock-height');
  }

  syncMobileShellToggleBtn();
  mobileBbsShell?.sync();
  ipadBottomDock?.sync();
  syncMobileOtpBar();
  syncMobileEditorBar();
  const bottomDockEl = document.getElementById('ipad-bottom-dock');
  const shellFooterH = mobileBbsShell?.isShowingOverlay?.()
    ? (mobileBbsShell.getFooterHeight?.() || 0)
    : 0;
  const dockHeight = shellFooterH > 0
    ? shellFooterH
    : ((bottomDockEl && !bottomDockEl.classList.contains('hidden'))
      ? Math.round(bottomDockEl.offsetHeight || 0)
      : 0);
  if (isTouch) {
    document.documentElement.style.setProperty('--ipad-bottom-dock-height', `${dockHeight}px`);
  }

  const layoutChanged = prevMode !== currentIpadLayout.mode
    || prevKbOpen !== currentIpadLayout.keyboardOpen
    || lastIpadBottomDockHeight !== dockHeight;
  lastIpadBottomDockHeight = dockHeight;

  updateToolbarMode();
  syncFloatingNavDock();
  boardFilterBar?.updatePosition({ animate: false });
  if (layoutChanged) {
    if (tabManager.isSplit) {
      for (const id of tabManager.splitTabIds || []) {
        const t = tabManager.getTabById(id);
        if (t?.view) t.view.resize();
      }
    } else {
      tabManager.getActiveTab()?.view?.resize();
    }
    syncFloatingNavDock();
    boardFilterBar?.updatePosition({ animate: false });
  }
}

function scheduleIpadLayoutSync() {
  if (ipadLayoutRaf !== null) return;
  ipadLayoutRaf = requestAnimationFrame(() => {
    ipadLayoutRaf = null;
    syncIpadLayout();
  });
}

const mobileAddressCollapseBtn = document.getElementById('mobile-address-collapse-btn');
let lastToolbarTabId = null;

function syncMobileConnectedToolbarState(tab, { tabSwitched = false } = {}) {
  const isConnected = tab?.status === 'connected';
  document.body.classList.toggle('is-tab-connected', isConnected);
  if (!isConnected || tabSwitched) {
    document.body.classList.remove('mobile-address-expanded');
  }
}

mobileAddressCollapseBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  document.body.classList.remove('mobile-address-expanded');
  updateToolbarMode();
  tabManager.getActiveTab()?.view?.resize?.();
});

quickConnectUI = new QuickConnectUI({
  pillEl: document.getElementById('collapsed-connect-pill'),
  primaryBtnEl: document.getElementById('collapsed-connect-primary-btn'),
  dotEl: document.getElementById('collapsed-connect-dot'),
  labelEl: document.getElementById('collapsed-connect-label'),
  menuBtnEl: document.getElementById('collapsed-connect-menu-btn'),
  mobilePillEl: document.getElementById('mobile-connect-pill'),
  mobileDotEl: document.getElementById('mobile-connect-dot'),
  mobileLabelEl: document.getElementById('mobile-connect-label'),
  popoverEl: document.getElementById('quick-connect-popover'),
  welcomeBarEl: document.getElementById('welcome-connect-bar'),
  welcomeSelectEl: document.getElementById('welcome-connect-select'),
  welcomeAddrEl: document.getElementById('welcome-connect-addr'),
  welcomeBtnEl: document.getElementById('welcome-connect-btn'),
  welcomeDismissEl: document.getElementById('welcome-connect-dismiss'),
  getState: () => {
    const activeTab = tabManager.getActiveTab();
    const rawAddr = addressInput?.value?.trim() || activeTab?.address || getDefaultAddress();
    return {
      tabId: activeTab?.id || null,
      status: activeTab?.status || 'disconnected',
      hasConnectedOnce: Boolean(activeTab?.hasConnectedOnce),
      address: rawAddr,
      bookmarks: settingsManager.bookmarks || [],
      isCollapsed: document.body.classList.contains('toolbar-collapsed'),
      isSplit: Boolean(tabManager.isSplit),
      isMobile: document.body.classList.contains('is-mobile'),
    };
  },
  onConnect: () => {
    imeCtrl.focusTerminal(true);
    connectWithOptionalIosVault(null);
  },
  onDisconnect: () => {
    iosAutoReconnect?.recordManualDisconnect(tabManager.getActiveTab()?.id);
    connectionCtrl.disconnect();
  },
  onSelectBookmark: (bm, { connect = false } = {}) => {
    if (!bm) return;
    if (addressInput) addressInput.value = bm.address;
    if (encodingSelect) encodingSelect.value = bm.encoding || 'big5';
    const activeTab = tabManager.getActiveTab();
    if (activeTab && !activeTab.isConnected) {
      activeTab.address = bm.address;
      activeTab.encoding = bm.encoding || 'big5';
      activeTab.bookmarkName = bm.name || null;
    }
    quickConnectUI?.sync();
    syncStationCapabilities(activeTab);
    updateToolbarMode();
    if (connect) {
      if (activeTab?.isConnected) {
        iosAutoReconnect?.recordManualDisconnect(activeTab.id);
        connectionCtrl.disconnect().then(() => connectWithOptionalIosVault(bm));
      } else {
        connectWithOptionalIosVault(bm);
      }
    }
  },
  onExpandAndFocusAddress: () => {
    if (document.body.classList.contains('is-mobile')) {
      document.body.classList.add('mobile-address-expanded');
      updateToolbarMode();
      if (addressInput && !addressInput.disabled) {
        addressInput.focus();
        addressInput.select?.();
      } else {
        bookmarksSelect?.focus?.();
      }
      return;
    }
    setToolbarCollapsed(false, { focusTerminal: false });
    if (addressInput) {
      addressInput.focus();
      addressInput.select?.();
    }
  },
});

addressInput?.addEventListener('input', () => {
  const activeTab = tabManager.getActiveTab();
  if (activeTab && activeTab.status === 'disconnected') {
    activeTab.address = addressInput.value.trim();
    activeTab.bookmarkName = null;
  }
  quickConnectUI?.sync();
  syncStationCapabilities(activeTab);
  updateToolbarMode();
});
addressInput?.addEventListener('change', () => {
  syncStationCapabilities();
});

updateMouseBrowsingButton(settingsManager.settings.mouseBrowsingEnabled !== false);
mouseBrowsingBtn?.addEventListener('click', () => {
  const enabled = settingsManager.settings.mouseBrowsingEnabled === false;
  settingsManager.saveSettings({ mouseBrowsingEnabled: enabled });
  tabManager.tabs.forEach((tab) => tab.view?.setMouseBrowsingEnabled(enabled));
  updateMouseBrowsingButton(enabled);
});

// 7. Context Menu Controller
const contextMenuCtrl = new ContextMenuController({
  contextMenuEl: document.getElementById('terminal-context-menu'),
  blacklistManager,
  userTagsManager,
  onQuickPush: () => pushHelper.open(),
  onPicketReport: (ctx) => picketReportModal.open(ctx),
  onBlacklistChange: () => {
    settingsUI.renderBlacklistUI();
    tabManager.getActiveTab()?.view?.redraw();
  },
  onEditTag: (userId) => {
    userTagsUI.openModal(userId);
  },
  onSendWaterball: () => {
    showGlobalToast('水球功能維護中，暫停使用');
  },
  onShowToast: showGlobalToast,
  isArticleScreen: (tab) => Boolean(tab?.buf && articleReader.isArticleScreen(articleReader.getScreenLines(tab.buf))),
  onSaveArticle: (tab) => {
    void saveCurrentTerminalArticle(tab);
  },
  onAiSummary: (tab) => {
    openArticleWithAiSummary(tab);
  },
  onPaste: () => {
    void doPaste({ bypassFocusGuard: true });
  },
  getSiteCapabilities: (tab) => getActiveSiteCapabilities(tab),
  onPasteAndEnter: () => {
    void doPaste({ appendEnter: true, trimForOtp: true, bypassFocusGuard: true });
  },
  onSendEnter: () => {
    sendNavDockAction('\r');
  },
});

// Waterball UI Integration (Disabled for v0.1.8 maintenance)
waterballUI.onSendWaterball = async () => {
  showGlobalToast('水球發送功能目前暫停使用');
  return { success: false, reason: 'disabled', text: '水球發送功能目前暫停使用' };
};
waterballUI.onSendMail = async () => {
  showGlobalToast('水球功能維護中，暫停使用');
  return { success: false, reason: 'disabled', text: '水球功能維護中，暫停使用' };
};
waterballUI.onShowToast = showGlobalToast;
waterballUI.onFocusTerminal = (force = true) => imeCtrl.focusTerminal(force);

// Article Monitor UI Integration
articleMonitorUI.onOpenArticleReader = (url) => {
  const safeUrl = normalizePttArticleUrl(url);
  openExternalUrl(safeUrl).catch(console.error);
};
articleMonitorUI.onSwitchBoard = (board) => {
  const activeTab = tabManager.getActiveTab();
  if (activeTab && activeTab.isConnected) {
    connectionCtrl.sendData(`s${board}\r`);
    showGlobalToast(`已送出切換至看板 [${board}]`);
  } else {
    showGlobalToast(`尚未連線至 BBS，無法切換至 [${board}]`);
  }
};
articleMonitorUI.onShowToast = showGlobalToast;
articleMonitorUI.onFocusTerminal = (force = true) => imeCtrl.focusTerminal(force);
userTagsUI.onFocusTerminal = (force = true) => imeCtrl.focusTerminal(force);

// Sync ArticleMonitorUI font scale with global app toolbarScale
const syncMonitorWithGlobalScale = () => {
  const scale = settingsManager.settings.toolbarScale || 'medium';
  const targetIdx = scale === 'standard' ? 0 : (scale === 'medium' ? 1 : 2);
  if (articleMonitorUI.currentFontScaleIndex !== targetIdx) {
    articleMonitorUI.currentFontScaleIndex = targetIdx;
    articleMonitorUI.applyFontScale();
  }
};
window.addEventListener('toolbar-scale-changed', syncMonitorWithGlobalScale);
const onMonitorFontBtnClick = () => {
  const scaleId = ['standard', 'medium', 'large'][articleMonitorUI.currentFontScaleIndex] || 'medium';
  if (settingsManager.settings.toolbarScale !== scaleId) {
    settingsManager.saveSettings({ toolbarScale: scaleId });
    settingsUI.applyToolbarScale(scaleId);
  }
};
articleMonitorUI.fontDecBtn?.addEventListener('click', onMonitorFontBtnClick);
articleMonitorUI.fontIncBtn?.addEventListener('click', onMonitorFontBtnClick);

// Start background article monitoring scheduler (every 3 minutes)
articleMonitorManager.startScheduler(3);

// Article Reader User Tag & Toast Integration
articleReader.onEditUserTag = (userId) => {
  userTagsUI.openModal(userId);
};
articleReader.onShowToast = showGlobalToast;
userTagsManager.addListener(() => {
  articleReader.refresh();
  tabManager.getActiveTab()?.view?.redraw();
});

// Tab Manager Event Hooks
tabManager.onTabBarRender = () => {
  syncStationCapabilities();
  updateToolbarMode();
};

tabManager.onActiveTabChange = (activeTab) => {
  if (!activeTab) return;
  if (iosAutoReconnect?.pendingPrompt && iosAutoReconnect.pendingPrompt.tabId !== activeTab.id) {
    iosAutoReconnect.dismissPendingReconnect();
  }
  imagePreview.hideImmediate();
  userTagsUI.hideTooltip();
  searchWidget.close();
  if (addressInput) addressInput.value = activeTab.address;
  if (encodingSelect) encodingSelect.value = activeTab.encoding;
  connectionCtrl.updateToolbarConnectionState(activeTab.status);
  const tabSwitched = lastToolbarTabId !== null && lastToolbarTabId !== activeTab.id;
  lastToolbarTabId = activeTab.id;
  syncMobileConnectedToolbarState(activeTab, { tabSwitched });
  syncStationCapabilities(activeTab);
  quickConnectUI.sync();
  updateToolbarMode();
  syncFloatingNavDock();
  mobileBbsShell?.scheduleSync?.();
  syncMobileOtpBar();
  syncMobileEditorBar();
};

tabManager.onTabCloseRequest = (closingTab) => {
  imagePreview.hideImmediate();
  userTagsUI.hideTooltip();
  connectionCtrl.disconnectTab(closingTab.id).catch(console.error);
};

tabManager.onUrlClick = (url) => {
  imagePreview.hideImmediate();
  userTagsUI.hideTooltip();
  openExternalUrl(url).catch(console.error);
};

tabManager.onUrlHover = (url, cx, cy) => {
  if (areAnyModalsOpen()) return;
  userTagsUI.hideTooltip();
  if (settingsManager.settings.imagePreviewEnabled !== false) {
    imagePreview.show(url, cx, cy);
  }
};

tabManager.onUrlLeave = () => {
  imagePreview.hide();
};

tabManager.onAidClick = (aid) => {
  imagePreview.hideImmediate();
  userTagsUI.hideTooltip();
  aidJumpModal.open(aid.raw);
};

tabManager.onWordHover = (word, cx, cy) => {
  if (areAnyModalsOpen()) {
    userTagsUI.hideTooltip();
    return;
  }
  if (word && userTagsManager.hasTag(word)) {
    userTagsUI.showTooltip(word, cx, cy);
  } else {
    userTagsUI.hideTooltip();
  }
};

tabManager.onWordLeave = () => {
  if (liveChatModal?.isOpen) return;
  userTagsUI.hideTooltip();
};

const MOUSE_SIDE_KEY_MAP = {
  page: { back: '\x1b[5~', forward: '\x1b[6~' }, // PageUp / PageDown
  nav: { back: '\x1b[D', forward: '\x1b[C' },    // Arrow Left / Arrow Right
};

function isAnyModalOpen() {
  return !!(
    shortcutsModal?.isOpen() ||
    aidJumpModal?.isOpen ||
    picketReportModal?.isOpen ||
    boardSwitcherWidget?.isOpen ||
    exportModal?.isOpen ||
    paletteWidget?.isOpen ||
    settingsUI?.isOpen() ||
    pushHelper?.isOpen ||
    waterballUI?.isOpen() ||
    userTagsUI?.isOpen() ||
    articleMonitorUI?.isOpen() ||
    tabManager?.isTabSwitcherOpen?.() ||
    mailComposer?.isOpen ||
    articleComposer?.isOpen ||
    articleReader?.isOpen ||
    liveChatModal?.isOpen
  );
}

function handleMouseSideAction(side, tab = tabManager.getActiveTab()) {
  const mode = settingsManager.settings.mouseSideButtonAction || 'page';
  if (mode === 'none' || isAnyModalOpen()) return;
  const seq = MOUSE_SIDE_KEY_MAP[mode]?.[side];
  if (!seq) return;
  imagePreview.hideImmediate();
  settingsManager.recordActivity();
  if (!tab || !tab.isConnected) return;
  connectionCtrl.sendData(seq);
}

tabManager.onWheel = (direction, tab) => {
  imagePreview.hideImmediate();
  settingsManager.recordActivity();
  if (!tab || !tab.isConnected) return;
  if (!settingsManager.settings.wheelScrollPage) return;
  connectionCtrl.sendData(direction === 'down' ? '\x1b[6~' : '\x1b[5~');
};

tabManager.onSideButton = (side, tab) => {
  handleMouseSideAction(side, tab);
};

// Also guard viewport margins/toolbars against Edge/Chrome mouse side-button history navigation
const handleWindowSideButton = (e, triggerAction = false) => {
  if (e.button !== 3 && e.button !== 4) return;
  const mode = settingsManager.settings.mouseSideButtonAction || 'page';
  if (mode === 'none') return;
  e.preventDefault();
  if (!triggerAction || isAnyModalOpen()) return;
  const activeTab = tabManager.getActiveTab();
  if (activeTab?.view?.wrapper?.contains?.(e.target)) return;
  handleMouseSideAction(e.button === 3 ? 'back' : 'forward', activeTab);
};
window.addEventListener('mousedown', (e) => handleWindowSideButton(e, false));
window.addEventListener('auxclick', (e) => handleWindowSideButton(e, false));
window.addEventListener('mouseup', (e) => handleWindowSideButton(e, true));

tabManager.onArticleClick = (row, tab) => {
  imagePreview.hideImmediate();
  settingsManager.recordActivity();
  if (!tab || !tab.isConnected) return;
  const st = tab.view.getBbsState();
  if (st !== 'article-list' && st !== 'mail-list') return;

  armAutoOpenReader(tab, { isMail: st === 'mail-list' });
  // Keep PCManX's conservative list behaviour: move from the terminal cursor
  // to the clicked row, then submit the selected article/mail.
  const distance = row - tab.buf.cur_y;
  const arrow = distance >= 0 ? '\x1bOB' : '\x1bOA';
  const move = arrow.repeat(Math.abs(distance));
  connectionCtrl.sendDataToTab(tab.id, `${move}\r`);
};

tabManager.onBoardClick = (row, tab) => {
  imagePreview.hideImmediate();
  settingsManager.recordActivity();
  if (!tab || !tab.isConnected || tab.view.getBbsState() !== 'board-list') return;

  const distance = row - tab.buf.cur_y;
  const arrow = distance >= 0 ? '\x1bOB' : '\x1bOA';
  const move = arrow.repeat(Math.abs(distance));
  connectionCtrl.sendDataToTab(tab.id, `${move}\r`);
};

tabManager.onShortcutClick = (shortcut, tab) => {
  imagePreview.hideImmediate();
  settingsManager.recordActivity();
  if (!tab || !tab.isConnected || !shortcut) return;
  const command = shortcut.command || shortcut.key;
  if (!command) return;
  const data = tab.view.getBbsState() === 'main-menu' && shortcut.key ? `${command}\r` : command;
  connectionCtrl.sendDataToTab(tab.id, data);
};

tabManager.onSelectionComplete = (selection, tab) => {
  if (settingsManager.settings.autoCopySelection !== false && selection && tab?.view) {
    const text = tab.view.getSelectionText();
    if (text) {
      writeClipboardText(text)
        .then(() => {
          showGlobalToast('📋 已自動複製至剪貼簿');
        })
        .catch(() => {});
      tab.view.clearSelection();
    }
  }
};

tabManager.onContextMenu = (info, tab) => {
  contextMenuCtrl.show(info, tab);
};

let touchGestureBadgeTimer = null;
function showTouchGestureBadge(text) {
  let badge = document.getElementById('touch-gesture-badge');
  if (!badge) {
    badge = document.createElement('div');
    badge.id = 'touch-gesture-badge';
    badge.className = 'touch-gesture-badge hidden';
    badge.setAttribute('aria-hidden', 'true');
    document.body.appendChild(badge);
  }
  badge.textContent = text;
  badge.classList.remove('hidden');
  badge.classList.add('is-visible');
  if (touchGestureBadgeTimer) clearTimeout(touchGestureBadgeTimer);
  touchGestureBadgeTimer = setTimeout(() => {
    badge.classList.remove('is-visible');
    badge.classList.add('hidden');
    touchGestureBadgeTimer = null;
  }, 450);
}

tabManager.canTouchSwipe = (tab) => Boolean(
  tab?.isConnected &&
  !isAnyModalOpen() &&
  !imeCtrl.isComposing &&
  tab.view?.getBbsState?.() !== 'compose'
);

tabManager.getTouchSwipeMode = () => settingsManager.settings.touchSwipeDirection || 'arrow';

tabManager.onTouchSwipe = (dir, _action, tab) => {
  if (!tab?.isConnected) return;
  const action = null;
  if (!action?.seq) return;
  if (action.id === 'enter' && tab.view?.getBbsState?.() === 'article-list') {
    armAutoOpenReader(tab);
  }
  imagePreview.hideImmediate();
  settingsManager.recordActivity();
  connectionCtrl.sendDataToTab(tab.id, action.seq);
  showTouchGestureBadge(action.badge);
};

tabManager.onTouchVerticalScroll = (_dir, action, tab) => {
  if (!tab?.isConnected || !action?.seq) return;
  imagePreview.hideImmediate();
  settingsManager.recordActivity();
  connectionCtrl.sendDataToTab(tab.id, action.seq);
  showTouchGestureBadge(action.badge);
};

tabManager.onTwoFingerSwipe = (dir) => {
  if (isAnyModalOpen() || tabManager.tabs.length <= 1) return;
  imagePreview.hideImmediate();
  const swipeMode = settingsManager.settings.touchSwipeDirection || 'arrow';
  const goNext = swipeMode === 'natural' ? dir === 'left' : dir === 'right';
  if (goNext) {
    tabManager.switchToNextTab();
    showTouchGestureBadge('📑 下一個分頁');
  } else {
    tabManager.switchToPrevTab();
    showTouchGestureBadge('📑 上一個分頁');
  }
};

tabManager.onBlankTap = ({ state }, tab) => {
  if (!document.body.classList.contains('is-mobile')) return;
  if (tab?.isConnected && (state === 'compose' || state === 'unknown')) {
    imeCtrl.focusTerminal(true, { allowSoftKeyboard: true });
  }
};

const blankAreaTouchGestures = null;

tabManager.onTabData = (tab) => {
  picketReportModal.handleTabData?.(tab);
  iosAutoReconnect?.onTabData(tab);
  if (tab && tab.view?.getBbsState?.() !== 'reading') {
    tab._lastReaderIsMail = false;
  }
  if (tab === tabManager.getActiveTab()) {
    boardFilterBar?.scheduleSync?.();
    ipadBottomDock?.scheduleSync?.();
    mobileBbsShell?.scheduleSync?.();
    syncMobileOtpBar();
    syncMobileEditorBar();
  }
  if (autoOpenReaderState && autoOpenReaderState.tabId === tab?.id) {
    if (autoOpenReaderState.timer) clearTimeout(autoOpenReaderState.timer);
    autoOpenReaderState.timer = setTimeout(() => {
      if (autoOpenReaderState) autoOpenReaderState.timer = null;
      checkAutoOpenReader(tab);
    }, 35);
  }
};

notificationManager.onTabBadgeTrigger = (tabId) => tabManager.triggerTabBadge(tabId);
notificationManager.onFocusTab = (tabId) => tabManager.switchTab(tabId);

// Initialize first tab & UI
try {
  if (localStorage.getItem('waterball_toolbar_collapsed') === 'true') {
    document.body.classList.add('toolbar-collapsed');
  }
} catch (e) {}

tabManager.init();
bookmarksUI.renderBookmarksSelect();
settingsUI.applyToolbarScale(settingsManager.settings.toolbarScale || 'medium');
updateToolbarMode();

function applyPlatformShortcutTooltips() {
  const env = resolveEnv({ isMac });
  if (shortcutsBtn) shortcutsBtn.title = getShortcutTooltip('shortcuts_help', env);
  if (boardBtn) boardBtn.title = getShortcutTooltip('board_switcher', env);
  if (articleReaderBtn) articleReaderBtn.title = getShortcutTooltip('article_reader', env);
  if (liveChatBtn) liveChatBtn.title = getShortcutTooltip('live_chat', env);
  if (pushHelperBtn) pushHelperBtn.title = getShortcutTooltip('push_helper', env);
  if (paletteBtn) paletteBtn.title = getShortcutTooltip('palette', env);
  if (exportBtn) exportBtn.title = getShortcutTooltip('export_screen', env);
  if (aidBtn) aidBtn.title = getShortcutTooltip('aid_jump', env);
  if (collapseToolbarBtn) collapseToolbarBtn.title = getShortcutTooltip('toggle_toolbar', env);
  if (floatingExpandBtn) floatingExpandBtn.title = getShortcutTooltip('toggle_toolbar', env);
  const ctxCopy = document.getElementById('ctx-copy');
  if (ctxCopy) ctxCopy.textContent = `📋 ${getShortcutTooltip('copy_text', env)}`;
  const ctxPush = document.getElementById('ctx-quick-push');
  if (ctxPush) ctxPush.textContent = `💬 快速開啟長推文小幫手 (${env.isMac ? 'Cmd+Shift+X' : 'Alt+X'})`;
}
applyPlatformShortcutTooltips();
applyPinnedToolbarLayout();
syncIpadLayout();
lastToolbarTabId = tabManager.getActiveTab()?.id || null;
syncMobileConnectedToolbarState(tabManager.getActiveTab());
syncStationCapabilities(tabManager.getActiveTab());
quickConnectUI.sync();
updateToolbarMode();

// Window resize handling & Window state persistence
let windowStateSaveTimer = null;
function persistWindowState(immediate = false) {
  if (!isTauri() || settingsManager.settings.rememberWindowState === false) return;
  clearTimeout(windowStateSaveTimer);
  const save = () => {
    try {
      const width = window.outerWidth;
      const height = window.outerHeight;
      const x = window.screenX;
      const y = window.screenY;
      const isMaximized = (
        window.innerWidth >= window.screen.availWidth &&
        window.innerHeight >= window.screen.availHeight
      );

      if (width >= 400 && height >= 300) {
        localStorage.setItem('bbsterm_window_state', JSON.stringify({
          width,
          height,
          x: (typeof x === 'number' && !isNaN(x)) ? x : null,
          y: (typeof y === 'number' && !isNaN(y)) ? y : null,
          isMaximized,
        }));

        safeInvoke('save_window_state', {
          width,
          height,
          x: (typeof x === 'number' && !isNaN(x)) ? x : null,
          y: (typeof y === 'number' && !isNaN(y)) ? y : null,
          isMaximized,
        }).catch(() => {});
      }
    } catch (e) {
      console.warn('Failed to persist window state:', e);
    }
  };
  if (immediate) {
    save();
  } else {
    windowStateSaveTimer = setTimeout(save, 300);
  }
}

let autoFitTimer = null;
let lastViewportSizeTimer = null;
let ignoreAutoFitUntil = 0;
let lastViewportSize = { width: window.innerWidth, height: window.innerHeight };

async function fitDesktopWindowToTerminal({ mode = 'shrink', notify = false } = {}) {
  if (!isTauri() || isIOS() || document.body.classList.contains('is-mobile')) return false;
  if (tabManager.isSplit) {
    if (notify) showGlobalToast('雙分割畫面模式不適用單一終端機比例貼合');
    return false;
  }
  const availW = window.screen?.availWidth || 0;
  const availH = window.screen?.availHeight || 0;
  if (availW > 0 && availH > 0 && window.innerWidth >= availW && window.innerHeight >= availH) {
    if (notify) showGlobalToast('視窗目前為最大化，請先還原視窗大小再貼合');
    return false;
  }

  let padX = 0;
  let padY = 0;
  try {
    const style = window.getComputedStyle(terminalContainer);
    padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  } catch (_) {}

  const fit = computeWindowFitInnerSize({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    containerWidth: terminalContainer.clientWidth || window.innerWidth,
    containerHeight: terminalContainer.clientHeight || window.innerHeight,
    padX,
    padY,
    dpr: window.devicePixelRatio || 1,
    prevInnerWidth: lastViewportSize.width,
    prevInnerHeight: lastViewportSize.height,
    mode,
    maxInnerWidth: availW > 0 ? Math.max(360, availW - 16) : 10000,
    maxInnerHeight: availH > 0 ? Math.max(360, availH - 64) : 10000,
  });

  if (!fit.changed) {
    if (notify) showGlobalToast('⊡ 目前視窗已貼合終端機比例');
    return false;
  }

  ignoreAutoFitUntil = Date.now() + 500;
  try {
    const applied = await safeInvoke('fit_window_inner_size', {
      width: fit.width,
      height: fit.height,
    });
    if (applied) {
      lastViewportSize = { width: fit.width, height: fit.height };
      persistWindowState();
      if (notify) showGlobalToast('⊡ 已貼合終端機比例（消除多餘黑邊）');
      return true;
    }
  } catch (err) {
    console.warn('Failed to fit window size:', err);
  }
  return false;
}

terminalContainer?.addEventListener('dblclick', (e) => {
  if (!isTauri() || isIOS() || document.body.classList.contains('is-mobile') || tabManager.isSplit || isAnyModalOpen()) return;
  const canvas = tabManager.getActiveTab()?.view?.canvas;
  if (canvas && (e.target === canvas || canvas.contains?.(e.target))) return;
  void fitDesktopWindowToTerminal({ mode: 'shrink', notify: true });
});

function resizeActiveTerminals() {
  if (tabManager.isSplit) {
    tabManager.getPrimaryTab()?.view?.resize();
    tabManager.getSecondaryTab()?.view?.resize();
  } else {
    const activeTab = tabManager.getActiveTab();
    if (activeTab?.view) activeTab.view.resize();
  }
  syncFloatingNavDock();
}

const resizeObserver = new ResizeObserver(() => {
  resizeActiveTerminals();
});
resizeObserver.observe(terminalContainer);

window.addEventListener('resize', () => {
  quickConnectUI.closePopover();
  scheduleIpadLayoutSync();
  updateToolbarMode();
  resizeActiveTerminals();
  persistWindowState();

  clearTimeout(autoFitTimer);
  clearTimeout(lastViewportSizeTimer);
  if (isTauri() && settingsManager.settings.autoFitWindowAspect && !tabManager.isSplit && Date.now() >= ignoreAutoFitUntil) {
    autoFitTimer = setTimeout(() => {
      void fitDesktopWindowToTerminal({ mode: 'auto', notify: false }).finally(() => {
        lastViewportSize = { width: window.innerWidth, height: window.innerHeight };
      });
    }, 220);
  } else {
    lastViewportSizeTimer = setTimeout(() => {
      if (Date.now() >= ignoreAutoFitUntil) {
        lastViewportSize = { width: window.innerWidth, height: window.innerHeight };
      }
    }, 260);
  }
});

window.addEventListener('beforeunload', () => {
  persistWindowState(true);
});

window.addEventListener('orientationchange', scheduleIpadLayoutSync);
window.visualViewport?.addEventListener('resize', scheduleIpadLayoutSync);
window.visualViewport?.addEventListener('scroll', scheduleIpadLayoutSync);
document.addEventListener('focusin', (e) => {
  if (!document.body.classList.contains('is-mobile')) return;
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    scheduleIpadLayoutSync();
  }
});
document.addEventListener('focusout', (e) => {
  if (!document.body.classList.contains('is-mobile')) return;
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    scheduleIpadLayoutSync();
    setTimeout(() => {
      if (window.scrollY !== 0) window.scrollTo(0, 0);
      scheduleIpadLayoutSync();
    }, 80);
  }
});
imeInput?.addEventListener('focus', scheduleIpadLayoutSync);
imeInput?.addEventListener('blur', scheduleIpadLayoutSync);

// Auto-Login status callbacks
autoLoginManager.onStatusChange = (tabId, msg) => {
  const activeTab = tabManager.getActiveTab();
  if (activeTab && activeTab.id === tabId) {
    statusText.textContent = msg;
    setTimeout(() => {
      if (activeTab.isConnected) statusText.textContent = '已連線';
      else statusText.textContent = '未連線';
    }, 2500);
  }
  if (!autoLoginManager.hasActiveSession(tabId)) {
    const tab = tabManager.getTabById(tabId);
    if (tab) iosAutoReconnect?.onTabData(tab);
  }
};

autoLoginManager.onLoginError = (tabId, errorMsg) => {
  iosAutoReconnect?.onLoginError(tabId);
  showGlobalToast(`⚠️ ${errorMsg}`, 6000);
};

// Toolbar Action Buttons
boardBtn?.addEventListener('click', () => boardSwitcherWidget.open());
aidBtn?.addEventListener('click', () => aidJumpModal.open());
exportBtn?.addEventListener('click', () => {
  const activeTab = tabManager.getActiveTab();
  if (activeTab) exportModal.open(activeTab);
});
paletteBtn?.addEventListener('click', () => paletteWidget.toggle());
articleReaderBtn?.addEventListener('click', () => {
  const activeTab = tabManager.getActiveTab();
  if (activeTab) articleReader.open(activeTab, { isMail: Boolean(activeTab._lastReaderIsMail) });
});
liveChatBtn?.addEventListener('click', () => {
  const activeTab = tabManager.getActiveTab();
  if (activeTab) liveChatModal.open(activeTab);
});
pushHelperBtn?.addEventListener('click', () => pushHelper.open());
document.getElementById('picket-report-btn')?.addEventListener('click', () => picketReportModal.open());
shortcutsBtn?.addEventListener('click', () => shortcutsModal.open());
document.getElementById('settings-open-shortcuts-btn')?.addEventListener('click', () => {
  settingsUI.close();
  shortcutsModal.open();
});

function setToolbarCollapsed(collapsed, options = {}) {
  const { focusTerminal = true, showNotice = false } = options;
  const wasCollapsed = document.body.classList.contains('toolbar-collapsed');
  document.body.classList.toggle('toolbar-collapsed', collapsed);
  syncCollapseButtonAppearance(collapsed);

  try {
    localStorage.setItem('waterball_toolbar_collapsed', collapsed ? 'true' : 'false');
  } catch (err) {
    console.warn('Failed to persist toolbar state:', err);
  }

  quickConnectUI.sync();
  updateToolbarMode();

  const activeTab = tabManager.getActiveTab();
  if (activeTab?.view) {
    activeTab.view.resize();
  }
  syncFloatingNavDock();

  if (focusTerminal) {
    imeCtrl.focusTerminal(true);
  }

  if (showNotice && collapsed && !wasCollapsed) {
    showGlobalToast(`功能列已收合；可點選右上角「▼ 展開」或按 ${isMac ? 'Option+B' : 'Alt+B'} 展開`, 2500);
  }
}

function toggleToolbar(showNotice = false) {
  const isCollapsed = document.body.classList.contains('toolbar-collapsed');
  setToolbarCollapsed(!isCollapsed, { showNotice });
}

collapseToolbarBtn?.addEventListener('click', () => {
  toggleToolbar(true);
});

floatingExpandBtn?.addEventListener('click', () => {
  setToolbarCollapsed(false);
});

function isAnyModalOpen() {
  return Boolean(
    savedArticlesUI?.isOpen() ||
    shortcutsModal?.isOpen() ||
    document.getElementById('monitor-cloud-confirm')?.open ||
    document.getElementById('paste-recovery-dialog')?.open ||
    document.getElementById('paste-confirm-dialog')?.open ||
    document.querySelector('#push-modal:not(.hidden)') ||
    document.querySelector('#settings-modal:not(.hidden)') ||
    document.querySelector('#search-bar-widget:not(.hidden)') ||
    document.querySelector('#export-modal:not(.hidden)') ||
    document.querySelector('#board-switcher-widget:not(.hidden)') ||
    document.querySelector('#article-reader-modal:not(.hidden)')
  );
}

const terminalPaste = new TerminalPasteTransaction({
  getActiveTab: () => tabManager.getActiveTab(),
  getTabById: id => tabManager.getTabById(id),
  getSession: id => connectionCtrl.getConnectionSession(id),
  acquireInput: id => connectionCtrl.acquireInputLease(id),
  releaseInput: (id, token) => connectionCtrl.releaseInputLease(id, token),
  send: (id, text, session, token, signal) => connectionCtrl.sendDataToTabAndWait(id, text, session, token, signal),
  confirm: promptPasteConfirm,
  onFailure: draft => {
    const recovery = document.getElementById('paste-recovery-dialog');
    if (draft.remaining && recovery) {
      const remainingText = draft.remaining;
      document.getElementById('paste-recovery-text').value = remainingText;
      document.getElementById('paste-recovery-message').textContent = `${draft.error}。${draft.uncertain ? '第一個區塊可能已部分送出，請先檢查 BBS 畫面。' : ''}內容僅保留於此視窗，不會自動重送。`;

      const deleteBtn = document.getElementById('paste-recovery-delete-image');
      if (deleteBtn) {
        const entry = imageUploadHistory.findByUrl(remainingText);
        if (entry?.deletehash && !entry.deleted) {
          deleteBtn.classList.remove('hidden');
          deleteBtn.disabled = false;
          deleteBtn.textContent = '🗑️ 從圖床撤回刪除此圖';
        } else {
          deleteBtn.classList.add('hidden');
        }
      }

      recovery.showModal();
    }
    showGlobalToast(`⚠️ ${draft.error}，貼上已停止`, 6000);
  },
});

document.getElementById('paste-recovery-delete-image')?.addEventListener('click', async () => {
  const deleteBtn = document.getElementById('paste-recovery-delete-image');
  const textEl = document.getElementById('paste-recovery-text');
  const url = textEl?.value?.trim();
  if (!url || !deleteBtn) return;

  deleteBtn.disabled = true;
  deleteBtn.textContent = '⏳ 正在從圖床刪除...';
  try {
    await deleteUploadedImage({ url });
    showGlobalToast('✅ 圖片已成功從圖床撤回並銷毀！', 5000);
    deleteBtn.textContent = '✅ 已從圖床刪除';
    textEl.value = `[此圖片已於 ${new Date().toLocaleTimeString()} 成功從圖床撤回並銷毀]\n${url}`;
  } catch (err) {
    showGlobalToast(`❌ 撤回失敗：${err.message}`, 5000);
    deleteBtn.disabled = false;
    deleteBtn.textContent = '🗑️ 從圖床撤回刪除此圖';
  }
});

document.getElementById('paste-recovery-copy')?.addEventListener('click', async () => {
  try {
    await writeClipboardText(document.getElementById('paste-recovery-text').value);
    showGlobalToast('已複製待處理文字；請確認 BBS 畫面後再決定是否貼上');
  } catch { showGlobalToast('複製失敗，請手動選取文字複製'); }
});
document.getElementById('paste-recovery-close')?.addEventListener('click', () => document.getElementById('paste-recovery-dialog').close());

function promptPasteConfirm(lineCount, charCount, previewSnippet) {
  return new Promise((resolve) => {
    const dialog = document.getElementById('paste-confirm-dialog');
    const msgEl = document.getElementById('paste-confirm-text');
    const previewEl = document.getElementById('paste-confirm-preview');
    const cancelBtn = document.getElementById('paste-confirm-cancel');
    const acceptBtn = document.getElementById('paste-confirm-accept');

    if (!dialog || !acceptBtn || !cancelBtn) {
      resolve(false);
      return;
    }

    if (msgEl) {
      msgEl.textContent = `即將貼上 ${lineCount} 行文字（共 ${charCount} 個字元）至 BBS 終端機：`;
    }
    if (previewEl) {
      previewEl.textContent = previewSnippet + (lineCount > 4 ? `\n... （其餘還有 ${lineCount - 4} 行）` : '');
    }

    const onAccept = () => {
      cleanup();
      dialog.close();
      resolve(true);
    };

    const onCancel = () => {
      cleanup();
      dialog.close();
      resolve(false);
    };

    const cleanup = () => {
      acceptBtn.removeEventListener('click', onAccept);
      cancelBtn.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
    };

    acceptBtn.addEventListener('click', onAccept, { once: true });
    cancelBtn.addEventListener('click', onCancel, { once: true });
    dialog.addEventListener('cancel', onCancel, { once: true });

    dialog.showModal();
  });
}

async function uploadClipboardImage(imageBlob, { signal } = {}) {
  const s = settingsManager.settings;
  showGlobalToast('☁️ 正在上傳圖片至圖床...', 8000);
  const url = await uploadImageToHost(imageBlob, {
    provider: s.imageUploadProvider || 'imgur',
    imgurClientId: s.imageUploadImgurClientId,
    customEndpoint: s.imageUploadCustomEndpoint,
    autoFallback: false,
    signal,
  });
  if (!signal?.aborted) { try { await writeClipboardText(url); } catch {} }
  if (imageUploadHistory.persistenceError) {
    showGlobalToast('圖片撤回紀錄目前僅保存在此視窗記憶體；請先撤回或備份，關閉視窗後可能無法撤回', 10000);
  }
  return url;
}

// The transaction captures the original tab/session and owns the lock before
// clipboard reads or uploads begin. Its normal ACK/recovery path owns sending.
async function pasteTerminalClipboard(input, { successMessage = '✅ 貼上完成' } = {}) {
  const result = await terminalPaste.paste(input);
  if (result.status === 'busy') showGlobalToast('上一筆貼上尚未完成');
  else if (result.status === 'disconnected') showGlobalToast('尚未連線，未貼上');
  else if (result.status === 'empty') showGlobalToast('剪貼簿目前沒有文字');
  else if (result.status === 'sent') showGlobalToast(successMessage, 3000);
  return result;
}

const imageInsertions = new WeakSet();
async function handleImageUploadAndInsert(imageBlob, targetEl) {
  if (imageInsertions.has(targetEl)) {
    showGlobalToast('上一張圖片尚未上傳完成');
    return;
  }
  imageInsertions.add(targetEl);
  const original = targetEl.value;
  const start = targetEl.selectionStart;
  const end = targetEl.selectionEnd;
  try {
    const url = await uploadClipboardImage(imageBlob);
    // Do not overwrite an edited draft or insert into another editor.
    if (!targetEl.isConnected || targetEl.readOnly || targetEl.disabled ||
        !pushHelper.isOpen || targetEl.value !== original) {
      showGlobalToast(`圖片已上傳；草稿已變更，請手動貼上：${url}`, 8000);
      return;
    }
    targetEl.value = original.slice(0, start) + url + original.slice(end);
    targetEl.selectionStart = targetEl.selectionEnd = start + url.length;
    targetEl.dispatchEvent(new Event('input', { bubbles: true }));
    showGlobalToast('✅ 圖片網址已填入推文草稿', 3000);
  } catch (error) {
    console.error('Image upload failed:', error);
    showGlobalToast(`❌ 圖片上傳失敗：${error.message}`, 5000);
  } finally {
    imageInsertions.delete(targetEl);
  }
}

async function doPaste({ appendEnter = false, trimForOtp = false, bypassFocusGuard = false } = {}) {
  const activeEl = document.activeElement;
  if (!bypassFocusGuard && (isInteractiveInputElement(activeEl, imeInput) || isAnyModalOpen())) return;
  await pasteTerminalClipboard(async ({ signal }) => {
    if (appendEnter || trimForOtp) {
      if (signal.aborted) return '';
      const rawText = await readClipboardText();
      if (signal.aborted) return '';
      const prepared = trimForOtp
        ? String(rawText || '').trim()
        : String(rawText || '').replace(/[\r\n]+$/, '');
      if (!prepared) return '';
      return appendEnter ? `${prepared}\r` : prepared;
    }
    // Native text paste keeps the existing single read fast path. Some native
    // backends reject readText for image-only clipboards, so probe images then.
    let textError;
    try {
      if (signal.aborted) return '';
      const text = await readClipboardText();
      if (text || settingsManager.settings.imageUploadEnabled === false) return text;
    } catch (error) {
      if (settingsManager.settings.imageUploadEnabled === false) throw error;
      textError = error;
    }
    if (signal.aborted) return '';
    const imageBlob = await readClipboardImage();
    if (signal.aborted) return '';
    if (imageBlob) return await uploadClipboardImage(imageBlob, { signal });
    if (textError) throw textError;
    return '';
  }, { successMessage: appendEnter ? '✅ 已貼上並送出' : '✅ 貼上完成' });
}

// Snapshot event data and cancel native insertion synchronously. Browser paste
// shortcuts use this event directly, without a second clipboard permission read.
window.addEventListener('paste', (e) => {
  const activeEl = document.activeElement;
  const clipboardData = e.clipboardData || window.clipboardData;
  if (isInteractiveInputElement(activeEl, imeInput)) {
    if (activeEl !== pushHelper.textInput || !pushHelper.isOpen ||
        activeEl.readOnly || activeEl.disabled || settingsManager.settings.imageUploadEnabled === false) return;
    if (clipboardData?.getData('text/plain') || clipboardData?.getData('text')) return;
    const imageBlob = extractClipboardImage(clipboardData);
    if (!imageBlob) return;
    e.preventDefault();
    void handleImageUploadAndInsert(imageBlob, activeEl);
    return;
  }
  if (isAnyModalOpen()) return;
  const text = clipboardData?.getData('text') || '';
  const imageBlob = !text && settingsManager.settings.imageUploadEnabled !== false
    ? extractClipboardImage(clipboardData) : null;
  e.preventDefault();
  imeInput.value = '';
  void pasteTerminalClipboard(imageBlob ? ({ signal }) => uploadClipboardImage(imageBlob, { signal }) : text);
});

// Capture before focused editors/dialogs can consume Escape. Already-issued
// uploads may finish so their deletion keys can be retained, but never insert.
window.addEventListener('keydown', (e) => {
  if (!terminalPaste.busy || e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
  terminalPaste.cancel();
  e.preventDefault();
  e.stopImmediatePropagation();
  const confirmDialog = document.getElementById('paste-confirm-dialog');
  if (confirmDialog?.open) confirmDialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  showGlobalToast('已停止貼上；若圖片已送出，會等待回應並保留可用的撤回資料', 8000);
}, { capture: true });

// Comprehensive Keyboard Mapping for BBS & Multi-Tab Shortcuts
window.addEventListener('keydown', (e) => {
  if (document.getElementById('monitor-cloud-confirm')?.open ||
      document.getElementById('paste-confirm-dialog')?.open ||
      document.getElementById('paste-recovery-dialog')?.open) {
    return;
  }

  // Ignore bare modifier keys to not interfere with OS level HUDs (e.g., Cmd+Space input method HUD)
  if (['Meta', 'Control', 'Alt', 'Shift', 'OS'].includes(e.key)) {
    return;
  }

  // Immediately let OS handle Cmd+Space / Ctrl+Space without any interference or focus shifts
  if ((e.metaKey || e.ctrlKey) && e.code === 'Space') {
    return;
  }

  // 1. IME Composition Check: MUST run before any client action or BBS translation!
  if (imeCtrl.isComposing || e.isComposing || e.key === 'Process' || e.keyCode === 229) {
    return;
  }

  if (import.meta.env.DEV && ((isMac && e.metaKey) || (!isMac && e.ctrlKey)) &&
      e.altKey && e.shiftKey && e.code === 'KeyL') {
    e.preventDefault();
    if (e.repeat) return;
    if (terminalDiagnostics.captureEnabled) {
      terminalDiagnostics.captureSave()
        .then((filename) => showGlobalToast(filename ? `已下載畫面紀錄：${filename}` : '沒有可下載的畫面紀錄'))
        .catch((error) => showGlobalToast(`畫面紀錄失敗：${error}`));
    } else {
      terminalDiagnostics.captureStart({ autoFreeze: false })
        .then(() => showGlobalToast('開始錄製最近 30 秒畫面資料；可能包含私人內容', 4000))
        .catch((error) => showGlobalToast(`無法開始錄製：${error}`));
    }
    return;
  }

  imagePreview.hideImmediate();
  settingsManager.recordActivity();

  // 2. Interactive Input Element Handling (inputs/textareas other than terminal imeInput)
  if (isInteractiveInputElement(document.activeElement, imeInput)) {
    // Escape in an input closes containing modals/widgets
    if (e.key === 'Escape') {
      if (shortcutsModal?.isOpen()) { shortcutsModal.close(); e.preventDefault(); return; }
      if (searchWidget?.isOpen) { searchWidget.close(); e.preventDefault(); return; }
      if (boardSwitcherWidget?.isOpen) { boardSwitcherWidget.close(); e.preventDefault(); return; }
      if (aidJumpModal?.isOpen) { aidJumpModal.close(); e.preventDefault(); return; }
      if (picketReportModal?.isOpen) { picketReportModal.close(); e.preventDefault(); return; }
      if (exportModal?.isOpen) { exportModal.close(); e.preventDefault(); return; }
      if (paletteWidget?.isOpen) { paletteWidget.close(); e.preventDefault(); return; }
      if (userTagsUI?.isOpen()) { userTagsUI.closeModal(); e.preventDefault(); return; }
      if (pushHelper?.isOpen) {
        if (pushHelper.isPushing) pushHelper.abort(); else pushHelper.close();
        e.preventDefault();
        return;
      }
      if (mailComposer?.isOpen) { mailComposer.requestClose(); e.preventDefault(); return; }
      if (articleComposer?.isOpen) { articleComposer.requestClose(); e.preventDefault(); return; }
      if (articleReader?.isOpen) { articleReader.close(); e.preventDefault(); return; }
      if (liveChatModal?.isOpen) { liveChatModal.close(); e.preventDefault(); return; }
      if (iosReconnectModalEl && !iosReconnectModalEl.classList.contains('hidden')) { iosAutoReconnect?.dismissPendingReconnect(); e.preventDefault(); return; }
      if (settingsUI?.isOpen()) { settingsUI.close(); e.preventDefault(); return; }
      if (savedArticlesUI?.isOpen()) {
    if (e.key === 'Escape') {
      savedArticlesUI.close();
      e.preventDefault();
    }
    return;
  }

  if (waterballUI?.isOpen()) { waterballUI.close(); e.preventDefault(); return; }
      if (articleMonitorUI?.isOpen()) { articleMonitorUI.close(); e.preventDefault(); return; }
      if (tabManager?.isTabSwitcherOpen?.()) { tabManager.closeTabSwitcher(); e.preventDefault(); return; }
    }
    // F3 / Shift+F3 in search input (if not caught by local input handler)
    if (searchWidget?.isOpen && (e.key === 'F3' || (isMac && e.metaKey && e.code === 'KeyG'))) {
      e.preventDefault();
      if (e.shiftKey) searchWidget.prevMatch();
      else searchWidget.nextMatch();
      return;
    }
    return; // Allow native typing in the focused input
  }

  // 3. Open Modal ESC / Key Handling (when focus is outside the input)
  if (shortcutsModal?.isOpen()) {
    if (e.key === 'Escape' || e.key === 'F1') {
      shortcutsModal.close();
      e.preventDefault();
      return;
    }
    return; // Modal captures keyboard
  }

  if (aidJumpModal?.isOpen) {
    if (e.key === 'Escape') { aidJumpModal.close(); e.preventDefault(); }
    return; // Never forward keys from AID buttons/backdrop into the terminal.
  }

  if (picketReportModal?.isOpen && document.activeElement?.closest?.('#picket-modal')) {
    if (e.key === 'Escape') { picketReportModal.close(); e.preventDefault(); }
    return;
  }

  if (boardSwitcherWidget?.isOpen) {
    if (e.key === 'Escape') {
      boardSwitcherWidget.close();
      e.preventDefault();
    }
    return;
  }

  if (exportModal?.isOpen) {
    if (e.key === 'Escape') {
      exportModal.close();
      e.preventDefault();
    }
    return;
  }

  if (paletteWidget?.isOpen) {
    if (e.key === 'Escape') {
      paletteWidget.close();
      e.preventDefault();
    }
    return;
  }

  if (iosReconnectModalEl && !iosReconnectModalEl.classList.contains('hidden')) {
    if (e.key === 'Escape') {
      iosAutoReconnect?.dismissPendingReconnect();
      e.preventDefault();
    }
    return;
  }

  if (settingsUI?.isOpen()) {
    if (e.key === 'Escape') {
      settingsUI.close();
      e.preventDefault();
    }
    return;
  }

  if (pushHelper?.isOpen) {
    if (e.key === 'Escape') {
      if (pushHelper.isPushing) {
        pushHelper.abort();
      } else {
        pushHelper.close();
      }
      e.preventDefault();
    }
    return;
  }

  if (savedArticlesUI?.isOpen()) {
    if (e.key === 'Escape') {
      savedArticlesUI.close();
      e.preventDefault();
    }
    return;
  }

  if (waterballUI?.isOpen()) {
    if (e.key === 'Escape') {
      waterballUI.close();
      e.preventDefault();
    }
    return;
  }

  if (userTagsUI?.isOpen()) {
    if (e.key === 'Escape') {
      userTagsUI.closeModal();
      e.preventDefault();
    }
    return;
  }

  if (articleMonitorUI?.isOpen()) {
    if (e.key === 'Escape') {
      articleMonitorUI.close();
      e.preventDefault();
    }
    return;
  }

  if (tabManager?.isTabSwitcherOpen?.()) {
    if (e.key === 'Escape') {
      tabManager.closeTabSwitcher();
      e.preventDefault();
    }
    return;
  }

  if (articleReader?.isOpen) {
    if (e.key === 'Escape') {
      articleReader.close();
      e.preventDefault();
    }
    return;
  }

  if (liveChatModal?.isOpen) {
    if (e.key === 'Escape') {
      liveChatModal.close();
      e.preventDefault();
    }
    return;
  }

  // Search Widget & Quick-Connect Popover ESC handling (searchWidget does NOT swallow other keys)
  if (e.key === 'Escape' && quickConnectUI?.isPopoverOpen()) {
    quickConnectUI.closePopover();
    e.preventDefault();
    return;
  }

  if (searchWidget?.isOpen) {
    if (e.key === 'Escape') {
      searchWidget.close();
      e.preventDefault();
      return;
    }
  }

  if ((e.key === 'BrowserBack' || e.key === 'BrowserForward') && (settingsManager.settings.mouseSideButtonAction || 'page') !== 'none') {
    e.preventDefault();
    handleMouseSideAction(e.key === 'BrowserBack' ? 'back' : 'forward');
    return;
  }

  // 4. Client Global Shortcuts Dispatch
  const env = resolveEnv({ isMac });

  if (matchShortcut('shortcuts_help', e, env)) {
    e.preventDefault();
    shortcutsModal.toggle();
    return;
  }

  const siteCaps = getActiveSiteCapabilities();

  if (matchShortcut('article_monitor', e, env)) {
    if (!siteCaps.articleMonitor) return;
    e.preventDefault();
    if (articleMonitorUI.isOpen()) {
      articleMonitorUI.close();
    } else {
      articleMonitorUI.open();
    }
    return;
  }

  if (matchShortcut('toggle_toolbar', e, env)) {
    e.preventDefault();
    toggleToolbar(true);
    return;
  }

  if (matchShortcut('push_helper', e, env)) {
    e.preventDefault();
    pushHelper.open();
    return;
  }

  if (matchShortcut('board_switcher', e, env)) {
    if (!siteCaps.boardSwitcher) return;
    e.preventDefault();
    boardSwitcherWidget.open();
    return;
  }

  if (matchShortcut('aid_jump', e, env)) {
    if (!siteCaps.aidJump) return;
    e.preventDefault();
    aidJumpModal.open();
    return;
  }

  if (matchShortcut('picket_report', e, env)) {
    if (!siteCaps.picketReport) return;
    e.preventDefault();
    picketReportModal.open();
    return;
  }

  if (matchShortcut('export_screen', e, env)) {
    e.preventDefault();
    const activeTab = tabManager.getActiveTab();
    if (activeTab) {
      exportModal.open(activeTab);
    }
    return;
  }

  if (matchShortcut('palette', e, env)) {
    e.preventDefault();
    paletteWidget.toggle();
    return;
  }

  if (matchShortcut('search_find', e, env)) {
    e.preventDefault();
    searchWidget.open();
    return;
  }

  if (matchShortcut('search_next', e, env)) {
    e.preventDefault();
    if (!searchWidget.isOpen) {
      searchWidget.open();
    } else {
      searchWidget.nextMatch();
    }
    return;
  }

  if (matchShortcut('search_prev', e, env)) {
    e.preventDefault();
    if (!searchWidget.isOpen) {
      searchWidget.open();
    } else {
      searchWidget.prevMatch();
    }
    return;
  }

  if (matchShortcut('article_reader', e, env)) {
    if (!siteCaps.articleReader) return;
    e.preventDefault();
    const activeTab = tabManager.getActiveTab();
    if (activeTab) {
      articleReader.open(activeTab, { isMail: Boolean(activeTab._lastReaderIsMail) });
    }
    return;
  }

  if (matchShortcut('live_chat', e, env)) {
    if (!siteCaps.liveChat) return;
    e.preventDefault();
    const activeTab = tabManager.getActiveTab();
    if (activeTab) {
      if (liveChatModal.isOpen) {
        liveChatModal.close();
      } else {
        liveChatModal.open(activeTab);
      }
    }
    return;
  }

  if (matchShortcut('new_tab', e, env)) {
    e.preventDefault();
    const newTab = tabManager.createTab({
      title: `連線 ${tabManager.tabs.length + 1}`,
      address: getDefaultAddress(),
      encoding: 'big5',
    });
    tabManager.switchTab(newTab.id);
    return;
  }

  if (matchShortcut('close_tab', e, env)) {
    e.preventDefault();
    const activeTab = tabManager.getActiveTab();
    if (activeTab) {
      tabManager.closeTab(activeTab.id);
    }
    return;
  }

  if (matchShortcut('cycle_tab', e, env)) {
    e.preventDefault();
    if (e.shiftKey) {
      tabManager.switchToPrevTab();
    } else {
      tabManager.switchToNextTab();
    }
    return;
  }

  if (matchShortcut('switch_tab_digits', e, env)) {
    const digit = parseInt(e.code.charAt(5), 10);
    if (digit >= 1 && digit <= 9) {
      e.preventDefault();
      tabManager.switchToTabIndex(digit - 1);
      return;
    }
  }

  if (matchShortcut('toggle_split_view', e, env)) {
    e.preventDefault();
    tabManager.toggleSplitView();
    return;
  }

  if (matchShortcut('switch_split_focus', e, env)) {
    e.preventDefault();
    if (tabManager.isSplit) {
      const nextId = tabManager.focusedTabId === tabManager.activeTabId ? tabManager.splitTabId : tabManager.activeTabId;
      if (nextId) tabManager.focusSplitPane(nextId);
    }
    return;
  }

  // 5. BBS Terminal Key Handling & Translation
  const activeTab = tabManager.getActiveTab();
  if (
    activeTab &&
    activeTab.status === 'disconnected' &&
    !isAnyModalOpen() &&
    !quickConnectUI?.isPopoverOpen() &&
    !e.repeat &&
    e.key === 'Enter' &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !e.shiftKey &&
    !e.target?.closest?.('button, a, select, input, textarea')
  ) {
    e.preventDefault();
    connectWithOptionalIosVault(null);
    return;
  }
  if (!activeTab || !activeTab.isConnected) return;

  const isTouchLayout = document.body.classList.contains('is-mobile');
  const wasImeFocused = document.activeElement === imeInput;
  if (!isTouchLayout) {
    imeCtrl.focusTerminal(true);
  }

  const view = activeTab.view;
  const buf = activeTab.buf;

  // 1. Copy Shortcut: Cmd+C (macOS) or Ctrl+C (Windows/Linux) when text selection exists
  if ((isMac ? (e.metaKey || e.ctrlKey) : e.ctrlKey) && e.code === 'KeyC' && view && view.selection) {
    e.preventDefault();
    const isAnsi = !!e.shiftKey;
    const text = isAnsi ? view.getSelectionAnsi() : view.getSelectionText();
    if (text) {
      writeClipboardText(text)
        .then(() => {
          showGlobalToast(isAnsi ? '🎨 已複製含色彩 ANSI 代碼至剪貼簿！' : '📋 已複製純文字至剪貼簿！');
        })
        .catch((err) => {
          console.error('Clipboard copy error:', err);
        });
      view.clearSelection();
    }
    return;
  }

  if (terminalPaste.busy) {
    e.preventDefault();
    if (e.code === 'Escape') terminalPaste.cancel();
    return;
  }

  // 2. Translate BBS Key (Control characters, navigation, editing keys, DBCS)
  const { seq, handled, isPaste } = translateBbsKey(e, {
    smartDbcsBackspace: settingsManager.settings.smartDbcsBackspace,
    isPrevCharDBCS: buf ? buf.isPrevCharDBCS() : false,
    isCurCharDBCSLead: buf ? buf.isCurCharDBCSLead() : false,
  });

  if (isTouchLayout && !handled && !isPaste) {
    imeCtrl.focusTerminal(true, { allowSoftKeyboard: true });
  }

  if (isPaste) {
    // Web/extension needs the browser's native paste event and its snapshot.
    if (!isTauri()) return;
    e.preventDefault();
    imeInput.value = '';
    doPaste();
    return;
  }

  if (handled && seq) {
    e.preventDefault();
    imeInput.value = '';
    connectionCtrl.sendData(seq, { sourceKey: e.code, isRepeat: e.repeat });
  } else if (handled) {
    e.preventDefault();
  } else if (!wasImeFocused && e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    imeInput.value = '';
    connectionCtrl.sendData(e.key, { sourceKey: e.code, isRepeat: e.repeat });
  }
});

window.addEventListener('keyup', (e) => {
  connectionCtrl.cancelQueuedRepeatedNavigation(e.code);
});

window.addEventListener('blur', () => {
  connectionCtrl.clearHeldScreenNavigationKeys();
});

// Background Update Check on Startup (silently check after 2 seconds)
setTimeout(async () => {
  try {
    const res = await updateChecker.checkUpdate();
    if (res.hasUpdate) {
      // 1. Show red badge on settings-btn in toolbar
      if (settingsBtn && !settingsBtn.querySelector('.tb-btn-badge-dot')) {
        const badge = document.createElement('span');
        badge.className = 'tb-btn-badge-dot';
        settingsBtn.appendChild(badge);
      }
      // 2. Pre-fill update status message in Settings screen
      const updateStatusMsg = document.getElementById('update-status-msg');
      if (updateStatusMsg) {
        updateStatusMsg.className = 'update-status-msg has-new';
        updateStatusMsg.innerHTML = `🎉 發現新版本 <strong>${res.latestVersion}</strong>！<br><a href="${res.releaseUrl}" target="_blank" class="update-status-link">👉 前往 GitHub 下載安裝包${res.publishedAt ? ` (${res.publishedAt})` : ''}</a>`;
        updateStatusMsg.classList.remove('hidden');
      }
      // 3. Show update popup modal
      updateModal.show(res);
    }
  } catch (err) {
    console.warn('[Updater] Background check failed:', err);
  }
}, 2000);

  if (isTauri()) {
    try {
      if (document.fonts?.ready) {
        await Promise.race([
          document.fonts.ready.catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 1200)),
        ]);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    } catch {}
    await safeInvoke('complete_startup').catch(() => {});
  }
}

startApp().catch(error => {
  console.error('Waterball initialization failed:', error);
  const status = document.getElementById('status-text');
  if (status) status.textContent = `初始化失敗：${error.message || error}`;
  if (isTauri()) {
    safeInvoke('complete_startup').catch(() => {});
  }
});
