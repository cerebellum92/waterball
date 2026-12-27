// Board Visual Quick Filter Bar for Terminal Article List (PTT Z / / / a / G)
import { detectCurrentBoard } from './aid_helper.js';

const FILTER_MODES = {
  title: { triggerKey: '/', placeholder: '輸入標題關鍵字', labelPrefix: '標題' },
  author: { triggerKey: 'a', placeholder: '輸入作者 ID', labelPrefix: '作者' },
  category: { triggerKey: 'G', placeholder: '輸入分類（例：新聞、問卦）', labelPrefix: '分類' },
  push: { triggerKey: 'Z', placeholder: '最低推數（例：100、30）', labelPrefix: '推數 ≥' },
};

const PROMPT_REGEX = /搜尋|請輸入|推文數|留言數|標題|作者|類別|關鍵字|增加條件|標記/i;
const FILTERED_LIST_REGEX = /系列文章|相關文章|搜尋系列|標題搜尋|推文搜尋|同作者|搜尋結果/i;
const FAILED_FILTER_REGEX = /找不到符合條件|沒有相關文章|搜尋服務異常|已達搜尋條件上限/i;

export function computeBoardFilterLayout({
  containerRect,
  canvasRect = null,
  collapsedWidth = 44,
  expandedWidth = 580,
  gap = 10,
  edgeMargin = 10,
  topPadding = 14,
} = {}) {
  const cLeft = Number(containerRect?.left) || 0;
  const cTop = Number(containerRect?.top) || 0;
  const containerWidth = Number(containerRect?.width) || Math.max(0, (Number(containerRect?.right) || 0) - cLeft);
  const cRight = Number(containerRect?.right) || (cLeft + containerWidth);
  const hasCanvas = Boolean(canvasRect && Number(canvasRect.width) > 0 && Number(canvasRect.height) > 0);
  const cvRight = hasCanvas ? Number(canvasRect.right) : cRight;
  const refTop = hasCanvas ? Number(canvasRect.top) : cTop;
  const rightMargin = Math.max(0, cRight - cvRight);

  let mode = 'overlay';
  let collapsedX = Math.round(Math.max(cLeft + 6, cRight - collapsedWidth - edgeMargin));
  if (hasCanvas && rightMargin >= collapsedWidth + gap + 6) {
    mode = 'margin';
    const centeredOffset = Math.max(gap, (rightMargin - collapsedWidth) / 2);
    collapsedX = Math.round(Math.min(cRight - collapsedWidth - 6, Math.max(cvRight + gap, cvRight + centeredOffset)));
  }

  const collapsedY = Math.round(refTop + topPadding);
  const clampedExpandedW = Math.min(expandedWidth, Math.max(240, containerWidth - 20));
  const expandedX = Math.round(cLeft + (containerWidth - clampedExpandedW) / 2);
  const expandedY = Math.round(refTop + topPadding);

  return { mode, collapsedX, collapsedY, expandedX, expandedY, rightMargin };
}

export function detectBoardFilterContext(screenText) {
  const clean = String(screenText || '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b/g, '');
  const lines = clean.split(/\r?\n/);
  const head = lines.slice(0, 3).join('\n');
  const tail = lines.slice(-3).join('\n');
  return {
    isFiltered: FILTERED_LIST_REGEX.test(head) || FILTERED_LIST_REGEX.test(tail),
  };
}

export function validateBoardFilterInput(mode, rawValue) {
  const config = FILTER_MODES[mode];
  if (!config) {
    return { valid: false, value: '', triggerKey: '', label: '', error: '不支援的篩選模式' };
  }
  const value = String(rawValue ?? '').trim();
  if (!value) {
    return { valid: false, value: '', triggerKey: config.triggerKey, label: '', error: '請先輸入篩選條件' };
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    return { valid: false, value: '', triggerKey: config.triggerKey, label: '', error: '篩選條件包含不合法的控制字元' };
  }
  if (value.length > 60) {
    return { valid: false, value: '', triggerKey: config.triggerKey, label: '', error: '篩選條件不可超過 60 個字元' };
  }
  if (mode === 'push' && !/^-?\d{1,4}$/.test(value)) {
    return { valid: false, value: '', triggerKey: config.triggerKey, label: '', error: '推文數門檻請輸入整數（例如 100 或 30）' };
  }
  const label = mode === 'push'
    ? (Number(value) >= 100 ? '🔥 爆文 (≥100)' : `${config.labelPrefix} ${value}`)
    : `${config.labelPrefix}: ${value}`;
  return {
    valid: true,
    value,
    triggerKey: config.triggerKey,
    label,
    error: '',
  };
}

export class BoardFilterBar {
  constructor({
    barEl = null,
    getActiveTab = () => null,
    getLayoutState = () => ({ isSplit: false, isMobile: false }),
    connectionCtrl = null,
    onShowToast = () => {},
    onFocusTerminal = () => {},
    onStateChange = null,
    storage = typeof localStorage !== 'undefined' ? localStorage : null,
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
    pollIntervalMs = 40,
    promptTimeoutMs = 900,
  } = {}) {
    this.barEl = barEl;
    this.getActiveTab = getActiveTab;
    this.getLayoutState = getLayoutState;
    this.connectionCtrl = connectionCtrl;
    this.onShowToast = onShowToast;
    this.onFocusTerminal = onFocusTerminal;
    this.onStateChange = onStateChange;
    this.storage = storage;
    this.doc = doc;
    this.win = win;
    this.pollIntervalMs = pollIntervalMs;
    this.promptTimeoutMs = promptTimeoutMs;

    this.activeFilters = new Map(); // tabId -> { board, filters: [{ mode, value, label }] }
    this.isBusy = false;
    this.selectedMode = 'title';
    this.collapsed = true;
    this.dockPlacement = 'side';
    this.animTimer = null;
    this._outsidePointerHandler = null;
    this._pendingApplied = null;
    this._isComposing = false;

    this.syncTimer = null;
    this.buildDom();
  }

  buildDom() {
    if (!this.barEl || !this.doc?.createElement) return;
    const doc = this.doc;

    const dockPill = doc.createElement('div');
    dockPill.className = 'bf-dock-pill';

    const pillBtn = doc.createElement('button');
    pillBtn.type = 'button';
    pillBtn.className = 'bf-expand-pill';
    pillBtn.title = '展開看板快速篩選列';
    pillBtn.setAttribute?.('aria-label', '展開看板快速篩選列');
    const pillIcon = doc.createElement('span');
    pillIcon.className = 'bf-dock-icon';
    pillIcon.textContent = '🔍';
    const pillLabel = doc.createElement('span');
    pillLabel.className = 'bf-dock-label';
    pillLabel.textContent = '篩選';
    pillBtn.append(pillIcon, pillLabel);
    pillBtn.addEventListener('click', () => this.setCollapsed(false, { animate: true }));

    const dockClearBtn = doc.createElement('button');
    dockClearBtn.type = 'button';
    dockClearBtn.className = 'bf-dock-clear hidden';
    dockClearBtn.textContent = '✕';
    dockClearBtn.title = '清除篩選返回看板列表 (←)';
    dockClearBtn.setAttribute?.('aria-label', '清除篩選');
    dockClearBtn.addEventListener('click', () => { void this.clearFilter(); });

    dockPill.append(pillBtn, dockClearBtn);

    const panel = doc.createElement('div');
    panel.className = 'bf-panel';

    const activeStackEl = doc.createElement('div');
    activeStackEl.className = 'bf-active-stack hidden';

    const presets = doc.createElement('div');
    presets.className = 'bf-presets';

    const makePreset = (label, mode, value, title) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'bf-preset-btn';
      btn.textContent = label;
      btn.title = title;
      btn._filterMode = mode;
      btn._filterValue = value;
      if (btn.dataset) {
        btn.dataset.mode = mode;
        btn.dataset.value = value;
      }
      btn.addEventListener('click', () => { void this.applyFilter(mode, value); });
      return btn;
    };
    const boomBtn = makePreset('🔥 爆文', 'push', '100', '只看推文爆文 (Z 100)');
    const push30Btn = makePreset('👍 30+', 'push', '30', '只看 30 推以上文章 (Z 30)');
    const push10Btn = makePreset('⚡ 10+', 'push', '10', '只看 10 推以上文章 (Z 10)');
    presets.append(boomBtn, push30Btn, push10Btn);

    const form = doc.createElement('form');
    form.className = 'bf-form';
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (this._isComposing) return;
      void this.applyFilter(this.modeSelect?.value || 'title', this.inputEl?.value || '');
    });

    const modeSelect = doc.createElement('select');
    modeSelect.className = 'bf-mode-select';
    modeSelect.setAttribute?.('aria-label', '篩選模式');
    for (const [value, text] of [
      ['title', '🔎 標題 /'],
      ['author', '👤 作者 a'],
      ['category', '🏷️ 分類 G'],
      ['push', '🔢 推數 Z'],
    ]) {
      const opt = doc.createElement('option');
      opt.value = value;
      opt.textContent = text;
      modeSelect.appendChild(opt);
    }
    modeSelect.value = this.selectedMode;
    modeSelect.addEventListener('change', () => {
      this.selectedMode = modeSelect.value;
      const cfg = FILTER_MODES[this.selectedMode];
      if (this.inputEl && cfg) {
        this.inputEl.placeholder = cfg.placeholder;
      }
      this.inputEl?.focus?.();
    });

    const inputEl = doc.createElement('input');
    inputEl.type = 'text';
    inputEl.className = 'bf-input';
    inputEl.placeholder = FILTER_MODES.title.placeholder;
    inputEl.setAttribute?.('aria-label', '看板篩選關鍵字');
    inputEl.setAttribute?.('autocomplete', 'off');
    inputEl.addEventListener('compositionstart', () => {
      this._isComposing = true;
    });
    inputEl.addEventListener('compositionend', () => {
      this._isComposing = false;
    });
    inputEl.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229 || this._isComposing) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        this.setCollapsed(true, { animate: true });
      }
    });

    const submitBtn = doc.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'bf-submit-btn';
    submitBtn.textContent = '篩選';

    form.append(modeSelect, inputEl, submitBtn);

    const clearBtn = doc.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'bf-clear-btn hidden';
    clearBtn.textContent = '↩ 退一層';
    clearBtn.title = '退回上一層篩選 (←)';
    clearBtn.addEventListener('click', () => { void this.clearFilter(); });

    const collapseBtn = doc.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'bf-collapse-btn';
    collapseBtn.textContent = '›';
    collapseBtn.title = '收合回右側';
    collapseBtn.setAttribute?.('aria-label', '收合回右側');
    collapseBtn.addEventListener('click', () => this.setCollapsed(true, { animate: true }));

    panel.append(activeStackEl, presets, form, clearBtn, collapseBtn);
    if (this.barEl.replaceChildren) {
      this.barEl.replaceChildren(dockPill, panel);
    } else {
      this.barEl.appendChild(dockPill);
      this.barEl.appendChild(panel);
    }

    if (this.win?.addEventListener && !this._outsidePointerHandler) {
      this._outsidePointerHandler = (e) => {
        if (this.dockPlacement === 'bottom' || this.dockPlacement === 'portrait-slot') return;
        if (this.collapsed || !this.barEl) return;
        if (this.barEl.classList?.contains?.('hidden')) return;
        if (this.barEl.contains?.(e?.target)) return;
        if (this.dockPlacement === 'landscape-popover' && e?.target?.closest?.('#ipad-bottom-dock')) return;
        this.setCollapsed(true, { animate: this.dockPlacement === 'side' });
      };
      this.win.addEventListener('pointerdown', this._outsidePointerHandler, true);
    }

    this.dockPillEl = dockPill;
    this.pillBtn = pillBtn;
    this.pillLabelEl = pillLabel;
    this.dockClearBtn = dockClearBtn;
    this.panelEl = panel;
    this.modeSelect = modeSelect;
    this.inputEl = inputEl;
    this.submitBtn = submitBtn;
    this.activeStackEl = activeStackEl;
    this.activeChipEl = null;
    this.clearBtn = clearBtn;
    this.collapseBtn = collapseBtn;
    this.presetBtns = [boomBtn, push30Btn, push10Btn];
    this.updateCollapsedUi();
  }

  _setCssVar(name, value) {
    if (!this.barEl?.style) return;
    if (typeof this.barEl.style.setProperty === 'function') {
      this.barEl.style.setProperty(name, value);
    } else {
      this.barEl.style[name] = value;
    }
  }

  updatePosition({ animate = false } = {}) {
    if (!this.barEl) return null;
    const { containerEl = null, canvasEl = null, slotEl = null } = this.getLayoutState?.() || {};
    if (this.dockPlacement === 'portrait-slot') {
      const slotRect = slotEl?.getBoundingClientRect?.();
      if (slotRect && slotRect.width > 0 && slotRect.height > 0) {
        this._setCssVar('--bf-slot-top', `${Math.round(slotRect.top)}px`);
        this._setCssVar('--bf-slot-left', `${Math.round(slotRect.left)}px`);
        this._setCssVar('--bf-slot-width', `${Math.round(slotRect.width)}px`);
        this._setCssVar('--bf-slot-height', `${Math.round(slotRect.height)}px`);
      }
      return null;
    }
    if (this.dockPlacement === 'landscape-popover' || this.dockPlacement === 'bottom') {
      return null;
    }
    const containerRect = containerEl?.getBoundingClientRect?.();
    if (!containerRect || containerRect.width <= 0 || containerRect.height <= 0) {
      return null;
    }
    const canvasRect = canvasEl?.getBoundingClientRect?.() || null;
    const measuredExpandedW = (!this.collapsed && this.panelEl?.offsetWidth > 0)
      ? this.panelEl.offsetWidth
      : 580;
    const collapsedWidth = (this.dockPillEl?.offsetWidth > 0) ? this.dockPillEl.offsetWidth : 44;

    const layout = computeBoardFilterLayout({
      containerRect,
      canvasRect,
      collapsedWidth,
      expandedWidth: measuredExpandedW,
    });

    this.barEl.classList.toggle('mode-margin', layout.mode === 'margin');
    this.barEl.classList.toggle('mode-overlay', layout.mode === 'overlay');

    if (animate) {
      if (this.animTimer) clearTimeout(this.animTimer);
      this.barEl.classList.add('is-animating');
      this.animTimer = setTimeout(() => {
        this.barEl?.classList.remove('is-animating');
        this.animTimer = null;
      }, 320);
      this.animTimer?.unref?.();
    }

    const x = this.collapsed ? layout.collapsedX : layout.expandedX;
    const y = this.collapsed ? layout.collapsedY : layout.expandedY;
    this._setCssVar('--bf-x', `${x}px`);
    this._setCssVar('--bf-y', `${y}px`);
    return layout;
  }

  getStateSummary(tabId = this.getActiveTab?.()?.id) {
    return {
      visible: Boolean(this.barEl && !this.barEl.classList?.contains?.('hidden')),
      collapsed: this.collapsed,
      filterCount: this.getFilterStack(tabId).length,
      isFiltered: Boolean(this.pillBtn?.classList?.contains?.('is-filtered')),
    };
  }

  _emitStateChange() {
    this.onStateChange?.(this.getStateSummary());
  }

  setCollapsed(collapsed, { animate = true, focusInput } = {}) {
    const next = Boolean(collapsed);
    const changed = this.collapsed !== next;
    this.collapsed = next;
    this.updateCollapsedUi();
    this.updatePosition({ animate: animate && changed && this.dockPlacement === 'side' });
    const shouldFocus = focusInput !== undefined ? Boolean(focusInput) : this.dockPlacement === 'side';
    if (!next) {
      if (shouldFocus) this.inputEl?.focus?.();
    } else if (changed) {
      this.inputEl?.blur?.();
      if (this.dockPlacement === 'side') {
        this.onFocusTerminal(true);
      }
    }
    this._emitStateChange();
  }

  updateCollapsedUi() {
    const isBottom = this.dockPlacement === 'bottom';
    const isPortraitSlot = this.dockPlacement === 'portrait-slot';
    const isLandscapePopover = this.dockPlacement === 'landscape-popover';
    this.barEl?.classList.toggle('is-collapsed', (isBottom || isPortraitSlot || isLandscapePopover) ? false : this.collapsed);
    this.barEl?.classList.toggle('is-portrait-hidden', isPortraitSlot && this.collapsed);
    this.barEl?.classList.toggle('is-popover-closed', isLandscapePopover && this.collapsed);
    this.dockPillEl?.classList.toggle('hidden', isBottom || isPortraitSlot || isLandscapePopover || !this.collapsed);
    this.panelEl?.classList.toggle('hidden', (isPortraitSlot || isLandscapePopover) ? this.collapsed : (!isBottom && this.collapsed));
    if (this.collapseBtn) {
      if (isPortraitSlot) {
        this.collapseBtn.textContent = '🛠️';
        this.collapseBtn.title = '切換回看板工具列';
        this.collapseBtn.setAttribute?.('aria-label', '切換回看板工具列');
      } else if (isLandscapePopover) {
        this.collapseBtn.textContent = '✕';
        this.collapseBtn.title = '收合篩選列';
        this.collapseBtn.setAttribute?.('aria-label', '收合篩選列');
      } else {
        this.collapseBtn.textContent = '›';
        this.collapseBtn.title = '收合回右側';
        this.collapseBtn.setAttribute?.('aria-label', '收合回右側');
      }
    }
  }

  scheduleSync(delayMs = 80) {
    if (this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.sync();
    }, delayMs);
  }

  getScreenText(tab) {
    if (!tab?.buf) return '';
    return tab.buf.getText(0, 0, tab.buf.cols - 1, tab.buf.rows - 1);
  }

  getBottomText(tab) {
    if (!tab?.buf) return '';
    const startRow = Math.max(0, tab.buf.rows - 3);
    return tab.buf.getText(0, startRow, tab.buf.cols - 1, tab.buf.rows - 1);
  }

  getFilterStack(tabId) {
    if (!tabId) return [];
    const tracked = this.activeFilters.get(tabId);
    return Array.isArray(tracked?.filters) ? tracked.filters : [];
  }

  pushFilter(tabId, board, entry) {
    if (!tabId || !entry) return [];
    const existing = this.activeFilters.get(tabId);
    const sameBoard = !(existing?.board && board && existing.board !== board);
    const nextFilters = sameBoard && Array.isArray(existing?.filters)
      ? [...existing.filters]
      : [];
    nextFilters.push({ mode: entry.mode, value: entry.value, label: entry.label });
    if (nextFilters.length > 12) {
      nextFilters.splice(0, nextFilters.length - 12);
    }
    this.activeFilters.set(tabId, {
      board: board || (sameBoard ? existing?.board : '') || '',
      filters: nextFilters,
    });
    return nextFilters;
  }

  popFilter(tabId) {
    if (!tabId) return null;
    const tracked = this.activeFilters.get(tabId);
    if (!tracked || !Array.isArray(tracked.filters) || tracked.filters.length === 0) {
      this.activeFilters.delete(tabId);
      return null;
    }
    const popped = tracked.filters.pop();
    if (tracked.filters.length === 0) {
      this.activeFilters.delete(tabId);
    }
    return popped;
  }

  renderActiveStack(stack, isFiltered) {
    this.activeChipEl = null;
    if (!this.activeStackEl || !this.doc?.createElement) return;
    const nodes = [];
    if (stack.length > 0) {
      stack.forEach((item, idx) => {
        if (idx > 0) {
          const arrow = this.doc.createElement('span');
          arrow.className = 'bf-stack-arrow';
          arrow.textContent = '›';
          nodes.push(arrow);
        }
        const chip = this.doc.createElement('span');
        const isTop = idx === stack.length - 1;
        chip.className = isTop ? 'bf-active-chip is-top' : 'bf-active-chip';
        chip.textContent = stack.length > 1 ? `${idx + 1}. ${item.label}` : item.label;
        if (isTop) {
          chip.title = '目前最外層條件（按 ← 或點退一層將優先取消）';
        }
        nodes.push(chip);
        this.activeChipEl = chip;
      });
      this.activeStackEl.classList.remove('hidden');
    } else if (isFiltered) {
      const chip = this.doc.createElement('span');
      chip.className = 'bf-active-chip is-top';
      chip.textContent = '篩選中';
      nodes.push(chip);
      this.activeChipEl = chip;
      this.activeStackEl.classList.remove('hidden');
    } else {
      this.activeStackEl.classList.add('hidden');
    }

    if (this.activeStackEl.replaceChildren) {
      this.activeStackEl.replaceChildren(...nodes);
    } else {
      this.activeStackEl.children = [];
      for (const node of nodes) this.activeStackEl.appendChild(node);
    }
  }

  handleUserTerminalInput(tabId, data) {
    if (data !== '\x1b[D' && data !== '\x1bOD' && data !== 'q') return false;
    const tab = this.getActiveTab?.();
    if (!tab || tab.id !== tabId || !tab.isConnected) return false;
    if (tab.view?.getBbsState?.() !== 'article-list') return false;
    if (PROMPT_REGEX.test(this.getBottomText(tab))) return false;
    if (this.getFilterStack(tabId).length === 0) return false;
    this.popFilter(tabId);
    this.sync();
    return true;
  }

  sync() {
    if (!this.barEl) return false;
    const tab = this.getActiveTab?.();
    if (!tab?.isConnected && tab?.id) {
      this.activeFilters.delete(tab.id);
    }
    if (tab?.isConnected && this._pendingApplied?.tabId === tab.id) {
      if (Date.now() - this._pendingApplied.at > 3000) {
        this._pendingApplied = null;
      } else if (FAILED_FILTER_REGEX.test(this.getBottomText(tab))) {
        this._pendingApplied = null;
        const rolled = this.popFilter(tab.id);
        if (rolled) {
          this.onShowToast?.(`⚠️ 找不到符合條件的文章，已取消「${rolled.label}」`);
        }
      }
    }
    const {
      isSplit = false,
      isMobile = false,
      allowOnTouch = false,
      allowBoardFilter = true,
      dockPlacement = 'side',
    } = this.getLayoutState?.() || {};
    const nextPlacement = ['bottom', 'portrait-slot', 'landscape-popover'].includes(dockPlacement)
      ? dockPlacement
      : 'side';
    if (this.dockPlacement !== nextPlacement) {
      this.dockPlacement = nextPlacement;
      if (nextPlacement === 'portrait-slot') {
        this.collapsed = false;
      } else if (nextPlacement === 'landscape-popover') {
        this.collapsed = true;
      }
    }
    this.barEl.classList.toggle('mode-bottom-dock', this.dockPlacement === 'bottom');
    this.barEl.classList.toggle('mode-portrait-slot', this.dockPlacement === 'portrait-slot');
    this.barEl.classList.toggle('mode-landscape-popover', this.dockPlacement === 'landscape-popover');
    const bbsState = tab?.view?.getBbsState?.() || 'unknown';
    const visible = Boolean(allowBoardFilter && tab?.isConnected && !isSplit && (!isMobile || allowOnTouch) && (bbsState === 'article-list' || this.isBusy));

    this.barEl.classList.toggle('hidden', !visible);
    if (!visible) {
      this._emitStateChange();
      return false;
    }

    const screen = this.getScreenText(tab);
    const board = detectCurrentBoard(tab.buf) || '';
    const tracked = this.activeFilters.get(tab.id);
    if (tracked && tracked.board && board && tracked.board !== board) {
      this.activeFilters.delete(tab.id);
    }
    const { isFiltered } = detectBoardFilterContext(screen);
    const stack = this.getFilterStack(tab.id);
    const top = stack.at(-1) || null;
    const showClear = Boolean(stack.length > 0 || isFiltered);

    this.renderActiveStack(stack, isFiltered);
    for (const btn of this.presetBtns || []) {
      const matched = stack.some((f) => f.mode === btn._filterMode && f.value === btn._filterValue);
      btn.classList?.toggle?.('is-active', matched);
    }

    const clearTitle = top
      ? `退回上一層：取消「${top.label}」(←)`
      : '退出篩選返回上一層 (←)';
    if (this.clearBtn) {
      this.clearBtn.classList.toggle('hidden', !showClear);
      this.clearBtn.textContent = stack.length > 1 ? '↩ 退一層' : '↩ 退出';
      this.clearBtn.title = clearTitle;
    }
    if (this.dockClearBtn) {
      this.dockClearBtn.classList.toggle('hidden', !showClear);
      this.dockClearBtn.title = clearTitle;
    }
    if (this.pillBtn) {
      this.pillBtn.classList.toggle('is-filtered', showClear);
      this.pillBtn.title = stack.length > 0
        ? `篩選中（${stack.map((f) => f.label).join(' → ')}）— 點擊展開`
        : (isFiltered ? '篩選中 — 點擊展開看板快速篩選列' : '展開看板快速篩選列');
    }
    if (this.pillLabelEl) {
      this.pillLabelEl.textContent = stack.length > 1
        ? `篩選(${stack.length})`
        : (showClear ? '篩選中' : '篩選');
    }
    this.updateCollapsedUi();
    this.updatePosition({ animate: false });
    this._emitStateChange();
    return true;
  }

  setBusy(busy) {
    this.isBusy = busy;
    if (this.submitBtn) this.submitBtn.disabled = busy;
    if (this.clearBtn) this.clearBtn.disabled = busy;
    if (this.dockClearBtn) this.dockClearBtn.disabled = busy;
    for (const btn of this.presetBtns || []) btn.disabled = busy;
  }

  async waitForPrompt(tab, timeoutMs = this.promptTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const bottom = this.getBottomText(tab);
      if (PROMPT_REGEX.test(bottom)) return true;
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
    return PROMPT_REGEX.test(this.getBottomText(tab));
  }

  async applyFilter(mode, rawValue) {
    if (this.isBusy) return false;
    const validated = validateBoardFilterInput(mode, rawValue);
    if (!validated.valid) {
      this.onShowToast?.(`⚠️ ${validated.error}`);
      return false;
    }

    const tab = this.getActiveTab?.();
    if (!tab?.isConnected || tab.view?.getBbsState?.() !== 'article-list') {
      this.onShowToast?.('⚠️ 請先進入看板文章列表後再使用篩選');
      return false;
    }

    const ctrl = this.connectionCtrl;
    if (!ctrl?.acquireInputLease || !ctrl?.getConnectionSession || !ctrl?.sendDataToTabAndWait) {
      this.onShowToast?.('⚠️ 連線控制器不支援自動篩選');
      return false;
    }

    const lease = ctrl.acquireInputLease(tab.id);
    if (!lease) {
      this.onShowToast?.('⚠️ 終端機正在執行其他操作，請稍候再試');
      return false;
    }

    const board = detectCurrentBoard(tab.buf) || '';
    const controller = new AbortController();
    this.setBusy(true);
    try {
      const session = await ctrl.getConnectionSession(tab.id);
      if (!session || this.getActiveTab?.() !== tab || !tab.isConnected) {
        return false;
      }
      await ctrl.sendDataToTabAndWait(tab.id, validated.triggerKey, session, lease, controller.signal);
      const gotPrompt = await this.waitForPrompt(tab);
      if (!gotPrompt) {
        this.onShowToast?.('⚠️ 目前站台未顯示搜尋提示，已取消送出');
        return false;
      }
      if (this.getActiveTab?.() !== tab || !tab.isConnected) {
        return false;
      }
      await ctrl.sendDataToTabAndWait(tab.id, `${validated.value}\r`, session, lease, controller.signal);
      this.pushFilter(tab.id, board, { mode, value: validated.value, label: validated.label });
      this._pendingApplied = { tabId: tab.id, at: Date.now() };
      if (this.inputEl && mode !== 'push') {
        this.inputEl.value = '';
      }
      this.sync();
      this.onFocusTerminal(true);
      return true;
    } catch (err) {
      this.onShowToast?.(`⚠️ 篩選失敗：${err?.message || err}`);
      return false;
    } finally {
      ctrl.releaseInputLease?.(tab.id, lease);
      this.setBusy(false);
    }
  }

  async clearFilter() {
    if (this.isBusy) return false;
    const tab = this.getActiveTab?.();
    if (!tab?.isConnected || tab.view?.getBbsState?.() !== 'article-list') {
      return false;
    }
    const ctrl = this.connectionCtrl;
    if (!ctrl?.acquireInputLease || !ctrl?.getConnectionSession || !ctrl?.sendDataToTabAndWait) {
      return false;
    }
    const lease = ctrl.acquireInputLease(tab.id);
    if (!lease) {
      this.onShowToast?.('⚠️ 終端機正在執行其他操作，請稍候再試');
      return false;
    }
    const controller = new AbortController();
    this.setBusy(true);
    try {
      const session = await ctrl.getConnectionSession(tab.id);
      if (!session || this.getActiveTab?.() !== tab || !tab.isConnected) {
        return false;
      }
      await ctrl.sendDataToTabAndWait(tab.id, '\x1b[D', session, lease, controller.signal);
      this.popFilter(tab.id);
      this.sync();
      if (this.getFilterStack(tab.id).length === 0) {
        this.setCollapsed(true, { animate: true });
      }
      this.onFocusTerminal(true);
      return true;
    } catch (err) {
      this.onShowToast?.(`⚠️ 清除篩選失敗：${err?.message || err}`);
      return false;
    } finally {
      ctrl.releaseInputLease?.(tab.id, lease);
      this.setBusy(false);
    }
  }
}
