// Quick-Connect Controls for Collapsed Toolbar (Option A: Row 1 Split Pill + Popover, Option B: Disconnected Floating Bar)
import { extractHostFromAddress } from './tab_manager.js';

function truncateLabel(text, maxChars) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function deriveShortBookmarkLabel(name) {
  const rawName = String(name || '').trim();
  if (!rawName) return 'BBS';
  if (rawName.includes('批踢踢兔') || /ptt2/i.test(rawName)) return 'PTT2';
  if (rawName.includes('批踢踢實業坊') || /ptt/i.test(rawName)) return 'PTT';
  if (rawName.includes('巴哈姆特')) return '巴哈姆特';

  const stripped = rawName.replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim();
  const segment = (stripped.split(/[˙—-]/)[0] || stripped).trim();
  return truncateLabel(segment || stripped || rawName, 8);
}

function deriveFriendlyHostName(host) {
  if (!host) return '預設站台';
  if (host.includes('ptt2.cc')) return '批踢踢兔';
  if (host.includes('ptt.cc')) return '批踢踢實業坊';
  if (host.includes('gamer.com.tw')) return '巴哈姆特';
  return host;
}

function deriveHostShortLabel(host) {
  if (!host) return 'BBS';
  if (host.includes('ptt2.cc')) return 'PTT2';
  if (host.includes('ptt.cc')) return 'PTT';
  if (host.includes('gamer.com.tw')) return '巴哈姆特';
  return truncateLabel(host, 14);
}

/**
 * Resolves display metadata for a target BBS address against saved bookmarks.
 */
export function resolveTargetSiteInfo(address, bookmarks = []) {
  const raw = typeof address === 'string' ? address.trim() : '';
  const host = extractHostFromAddress(raw);
  const list = Array.isArray(bookmarks) ? bookmarks : [];

  let matchedBookmark = list.find((b) => b?.address?.trim() === raw) || null;
  if (!matchedBookmark && host) {
    matchedBookmark = list.find((b) => {
      const bHost = extractHostFromAddress(b?.address);
      return Boolean(bHost && bHost === host);
    }) || null;
  }
  if (!matchedBookmark && host && host.includes('ptt.cc')) {
    matchedBookmark = list.find((b) => {
      const bHost = extractHostFromAddress(b?.address);
      return Boolean(bHost && bHost.includes('ptt.cc'));
    }) || null;
  }

  const displayName = matchedBookmark?.name?.trim() || deriveFriendlyHostName(host);
  const shortLabel = matchedBookmark?.name?.trim()
    ? deriveShortBookmarkLabel(matchedBookmark.name)
    : deriveHostShortLabel(host);

  return {
    address: raw,
    displayName,
    shortLabel,
    matchedBookmark,
  };
}

/**
 * Determines whether the bottom floating quick-connect bar (Option B) should appear.
 */
export function shouldShowWelcomeConnectBar({ isCollapsed, status, isSplit, dismissed } = {}) {
  return Boolean(isCollapsed && status === 'disconnected' && !isSplit && !dismissed);
}

/**
 * Determines whether the quick-connect popover can be opened in the current layout/state.
 */
export function canOpenQuickConnectPopover({ isCollapsed, isMobile, status } = {}) {
  return Boolean(isCollapsed || (isMobile && status === 'connected'));
}

export class QuickConnectUI {
  constructor({
    pillEl = null,
    primaryBtnEl = null,
    dotEl = null,
    labelEl = null,
    menuBtnEl = null,
    mobilePillEl = null,
    mobileDotEl = null,
    mobileLabelEl = null,
    popoverEl = null,
    welcomeBarEl = null,
    welcomeSelectEl = null,
    welcomeAddrEl = null,
    welcomeBtnEl = null,
    welcomeDismissEl = null,
    getState = () => ({}),
    onConnect = () => {},
    onDisconnect = () => {},
    onSelectBookmark = () => {},
    onExpandAndFocusAddress = () => {},
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
  } = {}) {
    this.pillEl = pillEl;
    this.primaryBtnEl = primaryBtnEl;
    this.dotEl = dotEl;
    this.labelEl = labelEl;
    this.menuBtnEl = menuBtnEl;
    this.mobilePillEl = mobilePillEl;
    this.mobileDotEl = mobileDotEl;
    this.mobileLabelEl = mobileLabelEl;
    this.popoverEl = popoverEl;
    this.welcomeBarEl = welcomeBarEl;
    this.welcomeSelectEl = welcomeSelectEl;
    this.welcomeAddrEl = welcomeAddrEl;
    this.welcomeBtnEl = welcomeBtnEl;
    this.welcomeDismissEl = welcomeDismissEl;

    this.getState = getState;
    this.onConnect = onConnect;
    this.onDisconnect = onDisconnect;
    this.onSelectBookmark = onSelectBookmark;
    this.onExpandAndFocusAddress = onExpandAndFocusAddress;
    this.doc = doc;
    this.win = win;

    this.popoverOpen = false;
    this.dismissedTabId = null;
    this.lastTabId = null;
    this.lastTabStatus = null;
    this.lastSelectSignature = null;
    this.lastSelectedOptionValue = '__custom__';

    this.bindEvents();
  }

  bindEvents() {
    this.primaryBtnEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      const state = this.readState();
      if (state.status === 'connecting') return;
      if (state.status === 'connected') {
        this.togglePopover();
        return;
      }
      this.closePopover();
      this.onConnect();
    });

    this.menuBtnEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePopover();
    });

    this.mobilePillEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePopover();
    });

    const stopBubble = (e) => e.stopPropagation();
    this.popoverEl?.addEventListener('click', stopBubble);
    this.popoverEl?.addEventListener('dblclick', stopBubble);
    this.welcomeBarEl?.addEventListener('click', stopBubble);
    this.welcomeBarEl?.addEventListener('dblclick', stopBubble);

    this.welcomeSelectEl?.addEventListener('change', () => {
      const value = this.welcomeSelectEl.value;
      if (value === '__expand__') {
        this.welcomeSelectEl.value = this.lastSelectedOptionValue;
        this.onExpandAndFocusAddress();
        return;
      }
      if (value === '__custom__') return;
      const state = this.readState();
      const bm = (state.bookmarks || []).find((b) => String(b.id) === String(value));
      if (bm) {
        this.lastSelectedOptionValue = String(bm.id);
        this.onSelectBookmark(bm, { connect: false });
      }
    });

    this.welcomeBtnEl?.addEventListener('click', () => {
      this.onConnect();
    });

    this.welcomeDismissEl?.addEventListener('click', () => {
      const state = this.readState();
      this.dismissedTabId = state.tabId ?? '__tab__';
      this.welcomeBarEl?.classList.add('hidden');
    });

    if (this.win?.addEventListener) {
      this.onOutsidePointerDown = (e) => {
        if (!this.popoverOpen) return;
        const target = e.target;
        if (
          this.popoverEl?.contains?.(target)
          || this.pillEl?.contains?.(target)
          || this.mobilePillEl?.contains?.(target)
        ) {
          return;
        }
        this.closePopover();
      };
      this.win.addEventListener('pointerdown', this.onOutsidePointerDown);
    }
  }

  readState() {
    const raw = this.getState?.() || {};
    return {
      tabId: raw.tabId ?? null,
      status: raw.status || 'disconnected',
      hasConnectedOnce: Boolean(raw.hasConnectedOnce),
      address: typeof raw.address === 'string' ? raw.address.trim() : '',
      bookmarks: Array.isArray(raw.bookmarks) ? raw.bookmarks : [],
      isCollapsed: Boolean(raw.isCollapsed),
      isSplit: Boolean(raw.isSplit),
      isMobile: Boolean(raw.isMobile),
    };
  }

  isPopoverOpen() {
    return Boolean(this.popoverOpen);
  }

  sync() {
    const state = this.readState();
    const { tabId, status, hasConnectedOnce, address, bookmarks, isCollapsed, isSplit } = state;

    if (tabId !== this.lastTabId || (this.lastTabStatus !== 'disconnected' && status === 'disconnected')) {
      this.dismissedTabId = null;
    }
    this.lastTabId = tabId;
    this.lastTabStatus = status;

    if (!canOpenQuickConnectPopover(state) && this.popoverOpen) {
      this.closePopover();
    }

    const info = resolveTargetSiteInfo(address, bookmarks);

    // Option A: Row 1 split quick-connect pill
    if (this.pillEl) {
      if (this.pillEl.dataset) {
        this.pillEl.dataset.state = status;
      }
    }
    if (this.dotEl) {
      this.dotEl.className = status === 'connected'
        ? 'status-dot connected'
        : status === 'connecting'
          ? 'status-dot connecting'
          : 'status-dot';
    }
    if (this.labelEl) {
      if (status === 'connected') {
        this.labelEl.textContent = info.shortLabel;
      } else if (status === 'connecting') {
        this.labelEl.textContent = '連線中...';
      } else {
        this.labelEl.textContent = `${hasConnectedOnce ? '重連' : '連線'} ${info.shortLabel}`;
      }
    }
    if (this.primaryBtnEl) {
      this.primaryBtnEl.disabled = status === 'connecting';
      if (status === 'connected') {
        this.primaryBtnEl.title = `目前連線：${info.displayName} (${info.address}) — 點擊管理連線或切換站台`;
      } else if (status === 'connecting') {
        this.primaryBtnEl.title = `正在連線至 ${info.displayName} (${info.address})...`;
      } else {
        this.primaryBtnEl.title = `${hasConnectedOnce ? '重新連線' : '立即連線'}：${info.displayName} (${info.address})`;
      }
    }
    if (this.menuBtnEl) {
      this.menuBtnEl.setAttribute('aria-expanded', this.popoverOpen ? 'true' : 'false');
    }

    if (this.mobilePillEl?.dataset) {
      this.mobilePillEl.dataset.state = status;
    }
    if (this.mobileDotEl) {
      this.mobileDotEl.className = status === 'connected'
        ? 'status-dot connected'
        : status === 'connecting'
          ? 'status-dot connecting'
          : 'status-dot';
    }
    if (this.mobileLabelEl) {
      this.mobileLabelEl.textContent = info.shortLabel;
    }
    if (this.mobilePillEl) {
      this.mobilePillEl.setAttribute('aria-expanded', this.popoverOpen ? 'true' : 'false');
      this.mobilePillEl.title = `目前連線：${info.displayName} (${info.address}) — 點擊管理連線或切換站台`;
    }

    if (this.popoverOpen) {
      this.renderPopover(state, info);
      this.positionPopover();
    }

    // Option B: Disconnected floating bottom quick-connect bar
    const showWelcome = shouldShowWelcomeConnectBar({
      isCollapsed,
      status,
      isSplit,
      dismissed: this.dismissedTabId === (tabId ?? '__tab__'),
    });

    if (this.welcomeBarEl) {
      this.welcomeBarEl.classList.toggle('hidden', !showWelcome);
    }

    if (showWelcome) {
      this.syncWelcomeSelect(bookmarks, info);
      if (this.welcomeAddrEl) {
        this.welcomeAddrEl.textContent = info.address || '尚未指定站台';
        this.welcomeAddrEl.title = info.address || '';
      }
      if (this.welcomeBtnEl) {
        const textSpan = this.welcomeBtnEl.querySelector?.('.welcome-connect-btn-text');
        const btnLabel = hasConnectedOnce ? '重新連線' : '立即連線';
        if (textSpan) {
          textSpan.textContent = btnLabel;
        } else {
          this.welcomeBtnEl.textContent = btnLabel;
        }
      }
    }
  }

  syncWelcomeSelect(bookmarks, info) {
    if (!this.welcomeSelectEl || !this.doc) return;
    const signature = JSON.stringify({
      custom: !info.matchedBookmark && Boolean(info.address),
      address: !info.matchedBookmark ? info.address : '',
      selectedId: info.matchedBookmark?.id || '__custom__',
      bookmarks: bookmarks.map((b) => [b.id, b.name, b.address]),
    });

    const targetValue = info.matchedBookmark ? String(info.matchedBookmark.id) : '__custom__';
    this.lastSelectedOptionValue = targetValue;

    if (this.lastSelectSignature === signature) {
      this.welcomeSelectEl.value = targetValue;
      return;
    }
    this.lastSelectSignature = signature;

    const fragment = [];
    if (!info.matchedBookmark && info.address) {
      const customOpt = this.doc.createElement('option');
      customOpt.value = '__custom__';
      customOpt.textContent = `🌐 ${info.address}`;
      fragment.push(customOpt);
    }

    for (const bm of bookmarks) {
      const opt = this.doc.createElement('option');
      opt.value = String(bm.id);
      opt.textContent = `⭐ ${bm.name}`;
      fragment.push(opt);
    }

    const expandOpt = this.doc.createElement('option');
    expandOpt.value = '__expand__';
    expandOpt.textContent = '✏️ 輸入其他站台位址...';
    fragment.push(expandOpt);

    this.welcomeSelectEl.replaceChildren(...fragment);
    this.welcomeSelectEl.value = targetValue;
  }

  openPopover() {
    if (!this.popoverEl || !this.doc) return;
    const state = this.readState();
    if (!canOpenQuickConnectPopover(state)) return;
    const info = resolveTargetSiteInfo(state.address, state.bookmarks);
    this.popoverOpen = true;
    this.renderPopover(state, info);
    this.popoverEl.classList.remove('hidden');
    this.menuBtnEl?.setAttribute('aria-expanded', 'true');
    this.mobilePillEl?.setAttribute('aria-expanded', 'true');
    this.positionPopover();
  }

  closePopover() {
    if (!this.popoverOpen) return;
    this.popoverOpen = false;
    this.popoverEl?.classList.add('hidden');
    this.menuBtnEl?.setAttribute('aria-expanded', 'false');
    this.mobilePillEl?.setAttribute('aria-expanded', 'false');
  }

  togglePopover() {
    if (this.popoverOpen) {
      this.closePopover();
    } else {
      this.openPopover();
    }
  }

  renderPopover(state, info) {
    if (!this.popoverEl || !this.doc) return;
    const { status, bookmarks } = state;
    const doc = this.doc;
    const children = [];

    // Header
    const header = doc.createElement('div');
    header.className = 'qc-header';

    const titleRow = doc.createElement('div');
    titleRow.className = 'qc-header-status';
    const dot = doc.createElement('span');
    dot.className = status === 'connected'
      ? 'status-dot connected'
      : status === 'connecting'
        ? 'status-dot connecting'
        : 'status-dot';
    const statusLabel = doc.createElement('span');
    statusLabel.textContent = status === 'connected' ? '目前連線站台' : '目標連線站台';
    titleRow.append(dot, statusLabel);

    const siteName = doc.createElement('div');
    siteName.className = 'qc-header-name';
    siteName.textContent = info.displayName;

    const siteAddr = doc.createElement('div');
    siteAddr.className = 'qc-header-addr';
    siteAddr.textContent = info.address || '尚未輸入站台位址';

    header.append(titleRow, siteName, siteAddr);
    children.push(header);

    // Disconnect action when connected
    if (status === 'connected') {
      const disconnectBtn = doc.createElement('button');
      disconnectBtn.type = 'button';
      disconnectBtn.className = 'qc-item qc-item-danger';
      disconnectBtn.textContent = '⏏ 斷開目前連線';
      disconnectBtn.addEventListener('click', () => {
        this.closePopover();
        this.onDisconnect();
      });
      children.push(disconnectBtn);
    }

    const divider1 = doc.createElement('div');
    divider1.className = 'qc-divider';
    children.push(divider1);

    const sectionTitle = doc.createElement('div');
    sectionTitle.className = 'qc-section-title';
    sectionTitle.textContent = '⭐ 常用站台書籤（點擊切換並連線）';
    children.push(sectionTitle);

    const listEl = doc.createElement('div');
    listEl.className = 'qc-list';
    for (const bm of bookmarks) {
      const isCurrent = Boolean(info.matchedBookmark && String(info.matchedBookmark.id) === String(bm.id));
      const itemBtn = doc.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = isCurrent ? 'qc-item is-current' : 'qc-item';
      itemBtn.setAttribute('role', 'menuitem');

      const textCol = doc.createElement('div');
      textCol.className = 'qc-item-text';

      const nameSpan = doc.createElement('div');
      nameSpan.className = 'qc-item-name';
      nameSpan.textContent = bm.name || bm.address;

      const addrSpan = doc.createElement('div');
      addrSpan.className = 'qc-item-addr';
      addrSpan.textContent = bm.address || '';

      textCol.append(nameSpan, addrSpan);

      const checkSpan = doc.createElement('span');
      checkSpan.className = 'qc-item-check';
      checkSpan.textContent = isCurrent ? '✓' : '';

      itemBtn.append(textCol, checkSpan);
      itemBtn.addEventListener('click', () => {
        this.closePopover();
        this.onSelectBookmark(bm, { connect: true });
      });
      listEl.appendChild(itemBtn);
    }
    children.push(listEl);

    const divider2 = doc.createElement('div');
    divider2.className = 'qc-divider';
    children.push(divider2);

    const footerBtn = doc.createElement('button');
    footerBtn.type = 'button';
    footerBtn.className = 'qc-item qc-item-footer';
    footerBtn.textContent = (state.isMobile && state.status === 'connected')
      ? '🔗 展開位址列（檢視／切換編碼）'
      : '✏️ 自訂位址（展開連線列）';
    footerBtn.addEventListener('click', () => {
      this.closePopover();
      this.onExpandAndFocusAddress();
    });
    children.push(footerBtn);

    this.popoverEl.replaceChildren(...children);
  }

  positionPopover() {
    const state = this.readState();
    const anchorEl = (state.isMobile && !state.isCollapsed && this.mobilePillEl?.getBoundingClientRect)
      ? this.mobilePillEl
      : this.pillEl;
    if (!this.popoverEl || !anchorEl?.getBoundingClientRect) return;
    const rect = anchorEl.getBoundingClientRect();
    const vw = this.win?.innerWidth || 1024;
    const vh = this.win?.innerHeight || 768;
    const popWidth = Math.min(280, Math.max(200, vw - 16));
    const popHeight = this.popoverEl.offsetHeight || 260;

    const alignedLeft = rect.left < vw / 2 ? rect.left : rect.right - popWidth;
    const left = Math.round(Math.max(8, Math.min(vw - popWidth - 8, alignedLeft)));
    const top = Math.round(Math.max(8, Math.min(vh - Math.min(popHeight, vh - 16) - 8, rect.bottom + 6)));
    const maxHeight = Math.max(140, vh - top - 12);

    if (this.popoverEl.style) {
      this.popoverEl.style.left = `${left}px`;
      this.popoverEl.style.top = `${top}px`;
      this.popoverEl.style.setProperty?.('--qc-max-height', `${Math.round(maxHeight)}px`);
    }
  }
}
