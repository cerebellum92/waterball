// Live Chat Mode (實況推文聊天室模式) for Waterball BBS
// Transforms PTT live match/broadcast articles into a modern, real-time streaming chat feed.

import { ArticleParser } from './article_reader.js';
import { blacklistManager } from './blacklist.js';
import { userTagsManager, TAG_COLORS } from './user_tags.js';
import { isTauri, setAlwaysOnTop, openExternalUrl } from './platform.js';
import { filenameToAid, aidToFilename, detectCurrentBoard, boardFromHeaderLine, parseAidInput } from './aid_helper.js';
import { imagePreview, isImageUrl, normalizeImageUrl, getProxiedImageUrl, parseYoutubeUrl } from './image_preview.js';
import {
  liveChatHistoryStore,
  buildArticleHistoryKey,
  parsePttWebArticlePushes,
  fetchPttArticleHtml,
} from './live_chat_history_store.js';

export class LiveChatModal {
  constructor(options = {}) {
    this.tabManager = options.tabManager;
    this.settingsManager = options.settingsManager;
    this.imagePreview = options.imagePreview || imagePreview;
    this.getConnectionSession = options.getConnectionSession;
    this.acquireInput = options.acquireInput || null;
    this.releaseInput = options.releaseInput || null;
    this.sendToTab = options.sendToTab;
    this.pushHelper = options.pushHelper;
    this.onShowToast = options.onShowToast || (() => {});
    this.onEditUserTag = options.onEditUserTag || (() => {});
    this.onShowUserTooltip = options.onShowUserTooltip || (() => {});
    this.onHideUserTooltip = options.onHideUserTooltip || (() => {});
    this.onOpenReader = options.onOpenReader || (() => {});
    this.onStateChange = options.onStateChange || (() => {});
    this.getUserId = options.getUserId || (() => '');
    this.historyStore = options.historyStore || liveChatHistoryStore;
    this.fetchArticleHtml = options.fetchArticleHtml || null;
    this.autoBackfillMaxPushes = options.autoBackfillMaxPushes ?? 400;
    this.maxRenderedPushes = options.maxRenderedPushes ?? 1200;
    this.historyPageSize = options.historyPageSize ?? 200;

    this.isOpen = false;
    this.tab = null;
    this.currentArticle = null;
    this.targetAid = null;
    this.targetBoard = null;
    this.targetTitle = '';
    this.targetAuthor = '';
    this.pollTimer = null;
    this.pollIntervalMs = 2500;
    try {
      if (typeof localStorage !== 'undefined') {
        const savedPoll = Number.parseInt(localStorage.getItem('bbsterm_live_chat_poll_ms'), 10);
        if ([0, 1500, 2500, 4000].includes(savedPoll)) {
          this.pollIntervalMs = savedPoll;
        }
      }
    } catch {}
    this.autoScroll = true;
    this.unreadCount = 0;
    this.isSending = false;
    this.isPolling = false;
    this.activeType = '1'; // '1': 推, '2': 噓, '3': →
    this.filterType = 'all'; // 'all', 'push', 'boo', 'arrow'
    this.filterUser = null;
    this.pushes = [];
    this.seenSignatures = new Set();
    this.revealedBlacklistFloors = new Set();
    this.expandedInlineImages = new Map();
    this.filteredCount = 0;
    this.isPinned = false;
    this.isCrawlingHistory = false;
    this.oldestCapturedLineNum = null;
    this.oldestCapturedPageNum = null;
    this.hasMoreHistory = false;
    this.canUseGotoPrompt = true;
    this.gotoFailCount = 0;
    this.fullBackfillRequested = false;
    this.dbArticleKey = null;
    this.dbTotalCount = 0;
    this.dbOldestLoadedSeq = null;
    this.isWebSyncingHistory = false;
    this.webSyncAttemptedKey = null;
    this.dbFilterResults = null;
    this.dbFilterMeta = null;
    this._filterQueryGeneration = 0;
    this.historyBarEl = null;
    this._suppressScrollCheck = false;
    this._suppressLoadEarlier = false;
    this._didInitialScrollToBottom = false;
    this._programmaticScrollToBottom = false;
    this._smoothScrollTimer = null;
    this._lastBottomScrollTop = 0;

    this.ytPreviewDelayMs = options.ytPreviewDelayMs ?? 180;
    this.ytHideDelayMs = options.ytHideDelayMs ?? 220;
    this.ytPreviewEl = null;
    this.ytMiniPlayerEl = null;
    this.ytShowTimer = null;
    this.ytHideTimer = null;
    this.ytPreviewVisible = false;
    this.currentHoverImgLink = null;
    this.currentHoverYtLink = null;
    this.currentHoverUserTarget = null;
    this.activeHoverYtInfo = null;
    this.activeHoverYtTriggerEl = null;
    this.activeMiniPlayerYtInfo = null;
    this.isMiniPlayerWide = false;
    this.miniPlayerManualPos = null;
    this._boundGlobalKeyDown = null;

    this.fontSize = 15;
    let savedFontSize = 15;
    try {
      if (typeof localStorage !== 'undefined') {
        const parsed = Number.parseInt(localStorage.getItem('bbsterm_live_chat_font_size'), 10);
        if (Number.isFinite(parsed) && parsed >= 12 && parsed <= 26) {
          savedFontSize = parsed;
        }
      }
    } catch {}
    this.fontSize = savedFontSize;

    this.createDom();
    if (this.speedSelect) {
      this.speedSelect.value = String(this.pollIntervalMs);
    }
    this.applyFontSize();

    // Re-render when blacklist rules change
    blacklistManager.onChange(() => {
      if (this.isOpen) {
        this.renderAllPushes();
      }
    });

    // Re-render when user tags change
    if (typeof userTagsManager?.addListener === 'function') {
      userTagsManager.addListener(() => {
        if (this.isOpen) {
          this.renderAllPushes();
        }
      });
    } else if (typeof userTagsManager?.onChange === 'function') {
      userTagsManager.onChange(() => {
        if (this.isOpen) {
          this.renderAllPushes();
        }
      });
    }
  }

  createDom() {
    if (typeof document === 'undefined') return;

    const modal = document.createElement('div');
    modal.id = 'live-chat-modal';
    modal.className = 'live-chat-modal hidden';

    modal.innerHTML = `
      <div class="live-chat-header">
        <div class="live-chat-header-left">
          <button type="button" id="live-chat-close-btn" class="live-chat-btn-close" title="關閉實況聊天室 (ESC)">✕ 關閉</button>
          <span id="live-chat-board-badge" class="live-chat-board-badge">BBS</span>
          <span class="live-pulse-badge" id="live-pulse-badge" title="推文實況自動輪詢中">
            <span class="live-pulse-dot"></span>實況中
          </span>
          <h2 id="live-chat-title" class="live-chat-title" title="文章標題">實況聊天室</h2>
        </div>
        <div class="live-chat-header-right">
          <div id="live-chat-stats-badges" class="live-chat-stats-badges">
            <span class="live-stat-badge push" id="live-stat-push" title="推數">推 0</span>
            <span class="live-stat-badge boo" id="live-stat-boo" title="噓數">噓 0</span>
            <span class="live-stat-badge arrow" id="live-stat-arrow" title="箭頭數">→ 0</span>
            <span class="live-stat-badge total" id="live-stat-total" title="總留言數">共 0 則</span>
          </div>
          <div class="live-chat-controls">
            <div class="font-size-controls" id="live-chat-font-controls" title="調整字體大小">
              <button type="button" id="live-chat-font-dec" title="縮小字體">A-</button>
              <span id="live-chat-font-val">${this.fontSize}px</span>
              <button type="button" id="live-chat-font-inc" title="放大字體">A+</button>
            </div>
            <select id="live-chat-speed-select" class="live-chat-speed-select" title="推文自動更新頻率">
              <option value="1500">⚡ 1.5 秒</option>
              <option value="2500" selected>⚡ 2.5 秒 (預設)</option>
              <option value="4000">⚡ 4.0 秒</option>
              <option value="0">⏸ 暫停更新</option>
            </select>
            <div class="live-chat-filter-group">
              <button type="button" class="live-filter-btn active" data-filter="all">全部</button>
              <button type="button" class="live-filter-btn" data-filter="push">推</button>
              <button type="button" class="live-filter-btn" data-filter="boo">噓</button>
              <button type="button" class="live-filter-btn" data-filter="arrow">→</button>
            </div>
            <button type="button" id="live-chat-pin-btn" class="live-chat-btn-action hidden" title="視窗置頂 (邊看實況邊追推文)">📌 置頂</button>
            <button type="button" id="live-chat-to-reader-btn" class="live-chat-btn-action" title="切換至圖文好讀版">📖 好讀版</button>
          </div>
        </div>
      </div>

      <div id="live-chat-filter-banner" class="live-chat-filter-banner hidden">
        <span id="live-chat-filter-banner-text">正在篩選特定使用者...</span>
        <button type="button" id="live-chat-filter-clear-btn" class="live-chat-filter-clear-btn">清除篩選</button>
      </div>

      <div class="live-chat-body" id="live-chat-scroll-container">
        <div class="live-chat-stream" id="live-chat-stream">
          <div class="live-chat-welcome-card" id="live-chat-welcome">
            <div class="welcome-icon">📺</div>
            <div class="welcome-title">歡迎進入 PTT 實況聊天室模式</div>
            <div class="welcome-desc">系統正自動追蹤最新推文串流，邊看球賽、比賽或實況轉播，邊與鄉民即時互動！</div>
            <div class="welcome-tips">💡 支援黑名單過濾、自訂標籤，於下方輸入即可直接推文。</div>
          </div>
        </div>
        <button type="button" id="live-chat-unread-pill" class="live-chat-unread-pill hidden">
          ↓ 有新推文 (點擊滾動到底部)
        </button>
      </div>

      <div class="live-chat-footer">
        <div class="live-chat-input-row">
          <div class="live-chat-type-toggles" id="live-chat-type-toggles">
            <button type="button" class="live-type-btn push active" data-type="1" title="推 (預設)">推</button>
            <button type="button" class="live-type-btn boo" data-type="2" title="噓">噓</button>
            <button type="button" class="live-type-btn arrow" data-type="3" title="只加註解 (→)">→</button>
          </div>
          <div class="live-chat-input-wrapper">
            <input type="text" id="live-chat-input" class="live-chat-input" placeholder="說點什麼... (Enter 送出，支援長文)" maxlength="500" autocomplete="off" />
            <span id="live-chat-char-counter" class="live-chat-char-counter">0 字</span>
          </div>
          <button type="button" id="live-chat-send-btn" class="live-chat-btn-send" title="送出推文 (Enter)">送出 ⏎</button>
        </div>
        <div class="live-chat-quick-chips">
          <span class="chips-label">快速用語：</span>
          <button type="button" class="quick-chip-btn" data-text="太神啦！">太神啦！</button>
          <button type="button" class="quick-chip-btn" data-text="推推推">推推推</button>
          <button type="button" class="quick-chip-btn" data-text="幫QQ">幫QQ</button>
          <button type="button" class="quick-chip-btn" data-text="笑死">笑死</button>
          <button type="button" class="quick-chip-btn" data-text="穩了">穩了</button>
          <button type="button" class="quick-chip-btn" data-text="這波操作太狂">這波操作太狂</button>
          <button type="button" class="quick-chip-btn" data-text="???">???</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    this.modalEl = modal;

    // Cache elements
    this.streamEl = modal.querySelector('#live-chat-stream');
    this.scrollContainer = modal.querySelector('#live-chat-scroll-container');
    this.titleEl = modal.querySelector('#live-chat-title');
    this.boardBadgeEl = modal.querySelector('#live-chat-board-badge');
    this.pulseBadge = modal.querySelector('#live-pulse-badge');
    this.unreadPill = modal.querySelector('#live-chat-unread-pill');
    this.inputEl = modal.querySelector('#live-chat-input');
    this.charCounter = modal.querySelector('#live-chat-char-counter');
    this.sendBtn = modal.querySelector('#live-chat-send-btn');
    this.pinBtn = modal.querySelector('#live-chat-pin-btn');
    this.speedSelect = modal.querySelector('#live-chat-speed-select');
    this.filterBanner = modal.querySelector('#live-chat-filter-banner');
    this.filterBannerText = modal.querySelector('#live-chat-filter-banner-text');

    this.statPush = modal.querySelector('#live-stat-push');
    this.statBoo = modal.querySelector('#live-stat-boo');
    this.statArrow = modal.querySelector('#live-stat-arrow');
    this.statTotal = modal.querySelector('#live-stat-total');

    this.ensureYoutubeUiDom();
    this.bindEvents();
  }

  bindEvents() {
    if (!this.modalEl) return;

    // Close button
    this.modalEl.querySelector('#live-chat-close-btn')?.addEventListener('click', () => this.close());

    // Font size controls
    this.modalEl.querySelector('#live-chat-font-dec')?.addEventListener('click', () => this.adjustFontSize(-2));
    this.modalEl.querySelector('#live-chat-font-inc')?.addEventListener('click', () => this.adjustFontSize(2));

    // Switch to Reader
    this.modalEl.querySelector('#live-chat-to-reader-btn')?.addEventListener('click', () => {
      const article = this.currentArticle;
      const tab = this.tab;
      this.close();
      this.onOpenReader?.(tab, article);
    });

    // Pin window (Always-on-top for Desktop)
    if (this.pinBtn) {
      if (isTauri()) {
        this.pinBtn.classList.remove('hidden');
      }
      this.pinBtn.addEventListener('click', async () => {
        this.isPinned = !this.isPinned;
        await setAlwaysOnTop(this.isPinned);
        this.pinBtn.classList.toggle('active', this.isPinned);
        this.pinBtn.title = this.isPinned ? '取消視窗置頂' : '視窗置頂 (邊看實況邊追推文)';
        this.onShowToast?.(this.isPinned ? '已開啟視窗置頂 📌' : '已取消視窗置頂');
      });
    }

    // Speed Select
    this.speedSelect?.addEventListener('change', (e) => {
      const ms = parseInt(e.target.value, 10);
      this.pollIntervalMs = ms;
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('bbsterm_live_chat_poll_ms', String(ms));
        }
      } catch {}
      this.restartPolling();
    });

    // Filter Buttons (All / Push / Boo / Arrow)
    this.modalEl.querySelectorAll('.live-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.modalEl.querySelectorAll('.live-filter-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.filterType = btn.dataset.filter || 'all';
        void this.refreshFilteredViewFromStore();
      });
    });

    // Clear User Filter
    this.modalEl.querySelector('#live-chat-filter-clear-btn')?.addEventListener('click', () => {
      this.filterUser = null;
      this.filterBanner?.classList.add('hidden');
      void this.refreshFilteredViewFromStore();
    });

    // Scroll listener for auto-scroll pause / resume & manual earlier-history trigger
    const cancelSmoothScrollGuard = () => {
      this._programmaticScrollToBottom = false;
      if (this._smoothScrollTimer) {
        clearTimeout(this._smoothScrollTimer);
        this._smoothScrollTimer = null;
      }
    };
    this.scrollContainer?.addEventListener('wheel', cancelSmoothScrollGuard, { passive: true });
    this.scrollContainer?.addEventListener('touchstart', cancelSmoothScrollGuard, { passive: true });
    this.scrollContainer?.addEventListener('pointerdown', cancelSmoothScrollGuard, { passive: true });

    this.scrollContainer?.addEventListener('scroll', () => {
      this.hideMediaHoverPreviews();
      if (!this.scrollContainer) return;

      const atBottom = this.isScrollContainerAtBottom();
      if (this._programmaticScrollToBottom) {
        if (atBottom) {
          cancelSmoothScrollGuard();
          this.autoScroll = true;
          this._recordBottomScrollTop();
          this.unreadCount = 0;
          this.updateUnreadPill();
        }
        return;
      }

      if (atBottom) {
        this.autoScroll = true;
        this._recordBottomScrollTop();
        this.unreadCount = 0;
        this.updateUnreadPill();
      } else {
        this.autoScroll = false;
        if (!this._suppressScrollCheck && !this._suppressLoadEarlier) {
          const scrollTop = Number(this.scrollContainer.scrollTop) || 0;
          if (scrollTop < 120 && this.hasMoreHistory && !this.isSending && !this.isPolling && !this.isCrawlingHistory) {
            void this.loadEarlierPushes(this.tab);
          }
        }
      }
    });

    // Unread Pill click
    this.unreadPill?.addEventListener('click', () => {
      this.autoScroll = true;
      this.unreadCount = 0;
      this.updateUnreadPill();
      cancelSmoothScrollGuard();
      this._programmaticScrollToBottom = true;
      this.scrollToBottom(true);
      this._smoothScrollTimer = setTimeout(() => {
        this._smoothScrollTimer = null;
        this._programmaticScrollToBottom = false;
      }, 450);
      this._smoothScrollTimer?.unref?.();
    });

    // Push Type Toggle buttons (推 / 噓 / →)
    this.modalEl.querySelectorAll('.live-type-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.modalEl.querySelectorAll('.live-type-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.activeType = btn.dataset.type || '1';
        this.inputEl?.focus();
      });
    });

    // Input typing & counter
    this.inputEl?.addEventListener('input', () => {
      this.updateCharCount();
    });

    // Guard IME composition confirmation (e.g. macOS WebKit fires compositionend before Enter keydown)
    let isInputComposing = false;
    let compositionJustEnded = false;
    let compositionEndTimer = null;

    this.inputEl?.addEventListener('compositionstart', () => {
      isInputComposing = true;
      compositionJustEnded = false;
      clearTimeout(compositionEndTimer);
    });

    this.inputEl?.addEventListener('compositionupdate', () => {
      isInputComposing = true;
    });

    this.inputEl?.addEventListener('compositionend', () => {
      isInputComposing = false;
      compositionJustEnded = true;
      clearTimeout(compositionEndTimer);
      compositionEndTimer = setTimeout(() => {
        compositionJustEnded = false;
      }, 100);
      compositionEndTimer?.unref?.();
      this.updateCharCount();
    });

    // Input Enter to send
    this.inputEl?.addEventListener('keydown', (e) => {
      if (isInputComposing || e.isComposing || e.key === 'Process' || e.keyCode === 229) return;
      if (compositionJustEnded) {
        compositionJustEnded = false;
        clearTimeout(compositionEndTimer);
        if (e.key === 'Enter') {
          e.preventDefault();
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.handleSendPush();
      }
    });

    // Send button click
    this.sendBtn?.addEventListener('click', () => {
      this.handleSendPush();
    });

    // Quick chips
    this.modalEl.querySelectorAll('.quick-chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const text = btn.dataset.text || '';
        if (this.inputEl) {
          this.inputEl.value = (this.inputEl.value + ' ' + text).trim();
          this.updateCharCount();
          this.inputEl.focus();
        }
      });
    });

    this.bindMediaPreviewEvents();
  }

  updateCharCount() {
    if (!this.inputEl || !this.charCounter) return;
    const text = this.inputEl.value;
    const len = text.length;
    if (len === 0) {
      this.charCounter.textContent = '0 字';
      this.charCounter.classList.remove('near-limit');
      return;
    }
    const segments = this.pushHelper?.splitText ? this.pushHelper.splitText(text) : [text];
    const segCount = Math.max(1, segments.length);
    this.charCounter.textContent = segCount > 1 ? `${len} 字 (${segCount} 段)` : `${len} 字`;
    this.charCounter.classList.toggle('near-limit', len >= 400);
  }

  applyFontSize() {
    const fontVal = this.modalEl?.querySelector('#live-chat-font-val');
    if (fontVal) fontVal.textContent = `${this.fontSize}px`;

    if (this.modalEl) {
      if (this.modalEl.style?.setProperty) {
        this.modalEl.style.setProperty('--live-chat-font-size', `${this.fontSize}px`);
      } else if (this.modalEl.style) {
        this.modalEl.style['--live-chat-font-size'] = `${this.fontSize}px`;
      }
    }
  }

  adjustFontSize(delta) {
    this.fontSize = Math.max(12, Math.min(26, this.fontSize + delta));
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('bbsterm_live_chat_font_size', String(this.fontSize));
      }
    } catch {}
    this.applyFontSize();
  }

  async open(tab, initialArticle = null) {
    if (!tab || !tab.buf) return;
    this.tab = tab;
    this.isOpen = true;
    const toReaderBtn = this.modalEl?.querySelector?.('#live-chat-to-reader-btn');
    if (toReaderBtn) {
      const appMode = Boolean(this.isAppMode?.());
      toReaderBtn.textContent = appMode ? '📖 回文章' : '📖 好讀版';
      toReaderBtn.title = appMode ? '返回文章內容' : '切換至圖文好讀版';
    }
    this.unreadCount = 0;
    this.autoScroll = true;
    this.pushes = [];
    this.seenSignatures.clear();
    this.revealedBlacklistFloors.clear();
    this.filterType = 'all';
    this.filterUser = null;
    this.filterBanner?.classList.add('hidden');
    this.modalEl?.querySelectorAll('.live-filter-btn').forEach((btn) => {
      btn.classList.toggle('active', (btn.dataset?.filter || 'all') === 'all');
    });
    this.targetAid = null;
    this.targetBoard = null;
    this.targetTitle = '';
    this.targetAuthor = '';
    this.currentArticle = null;
    this.stopPolling();
    this.clearMediaPreviewsAndMiniPlayer();
    this.isCrawlingHistory = false;
    this.isPolling = false;

    if (this.titleEl) {
      this.titleEl.textContent = '載入中...';
      this.titleEl.title = '';
    }
    if (this.boardBadgeEl) {
      this.boardBadgeEl.textContent = 'BBS';
    }
    this.updateStats();
    this.updateUnreadPill();
    this.updateAuthorModeUi();
    this.renderAllPushes();

    this.applyFontSize();

    if (this.modalEl) {
      this.modalEl.classList.remove('hidden');
    }
    this.onStateChange();

    this.sessionGeneration = (this.sessionGeneration || 0) + 1;
    this.oldestCapturedLineNum = null;
    this.oldestCapturedPageNum = null;
    this.hasMoreHistory = false;
    this.canUseGotoPrompt = true;
    this.gotoFailCount = 0;
    this.fullBackfillRequested = false;
    this.dbArticleKey = null;
    this.dbTotalCount = 0;
    this.dbOldestLoadedSeq = null;
    this.isWebSyncingHistory = false;
    this.webSyncAttemptedKey = null;
    this.dbFilterResults = null;
    this.dbFilterMeta = null;
    this._filterQueryGeneration = 0;
    this._suppressScrollCheck = false;
    this._suppressLoadEarlier = false;
    this._didInitialScrollToBottom = false;
    this._programmaticScrollToBottom = false;
    this._smoothScrollTimer = null;
    this._lastBottomScrollTop = 0;
    const openGen = this.sessionGeneration;

    // 1. Initial article hydration
    if (initialArticle && Array.isArray(initialArticle.pushList) && initialArticle.pushList.length > 0) {
      if (this.normalizeTitleForMatch(initialArticle.title)) this.targetTitle = initialArticle.title;
      if (initialArticle.author && initialArticle.author.trim() !== 'BBS 使用者') this.targetAuthor = initialArticle.author;
      if (initialArticle.board && initialArticle.board !== 'BBS') this.targetBoard = initialArticle.board;
      if (initialArticle.aid) {
        this.targetAid = initialArticle.aid;
      } else if (initialArticle.articleId) {
        this.targetAid = filenameToAid(initialArticle.articleId);
      }
      this.setArticle(initialArticle);
      void (async () => {
        if (this.detectBbsState(tab.buf) === 'article_list' && tab.isConnected && this.sendToTab && this.getConnectionSession) {
          try {
            await this.withInputLease(tab, async (lease) => {
              if (!this.isOpen || openGen !== this.sessionGeneration) return false;
              const session = await this.getConnectionSession(tab.id);
              if (!session || !this.isOpen || openGen !== this.sessionGeneration) return false;
              return this.ensureInTargetArticle(tab, session, openGen, lease);
            }, { waitMs: 500 });
          } catch (_) {}
        }
        if (this.isOpen && openGen === this.sessionGeneration) {
          this.startPolling(tab);
        }
      })();
    } else {
      void this.hydrateArticleAndHistory(tab, openGen);
    }

    // Focus input
    setTimeout(() => {
      this.inputEl?.focus();
    }, 100);
  }

  close() {
    const closingTab = this.tab;
    const canRewindToEof = closingTab && closingTab.isConnected && this.sendToTab && this.getConnectionSession && (() => {
      if (this.detectBbsState(closingTab.buf) !== 'reading') return false;
      const lines = this.getScreenLines(closingTab.buf);
      if (this.isReadingAtEof(lines)) return false;
      const parsed = ArticleParser.parseLines(lines);
      const aidMeta = this.extractAidMetadata(lines);
      return this.matchesTargetArticle({
        ...parsed,
        board: parsed.board || this.getBoardFromScreen(lines, closingTab.buf) || aidMeta.board,
        aid: parsed.aid || aidMeta.aid,
      });
    })();

    this.sessionGeneration = (this.sessionGeneration || 0) + 1;
    this.oldestCapturedLineNum = null;
    this.oldestCapturedPageNum = null;
    this.hasMoreHistory = false;
    this.fullBackfillRequested = false;
    this.dbArticleKey = null;
    this.dbTotalCount = 0;
    this.dbOldestLoadedSeq = null;
    this.isWebSyncingHistory = false;
    this.webSyncAttemptedKey = null;
    this.dbFilterResults = null;
    this.dbFilterMeta = null;
    this._filterQueryGeneration = 0;
    this.historyBarEl = null;
    this._suppressScrollCheck = false;
    this.expandedInlineImages?.clear?.();
    this.stopPolling();
    this.clearMediaPreviewsAndMiniPlayer();
    this._didInitialScrollToBottom = false;
    this._programmaticScrollToBottom = false;
    this._suppressLoadEarlier = false;
    this._lastBottomScrollTop = 0;
    if (this._smoothScrollTimer) {
      clearTimeout(this._smoothScrollTimer);
      this._smoothScrollTimer = null;
    }
    this.isOpen = false;
    this.isCrawlingHistory = false;
    this.isPolling = false;
    this.targetAid = null;
    this.targetBoard = null;
    this.targetTitle = '';
    this.targetAuthor = '';
    this.currentArticle = null;
    this.pushes = [];
    this.seenSignatures.clear();
    this.revealedBlacklistFloors.clear();
    this.filterType = 'all';
    this.filterUser = null;
    this.filterBanner?.classList.add('hidden');
    if (this.streamEl) {
      this.streamEl.innerHTML = '';
    }
    if (this.titleEl) {
      this.titleEl.textContent = '載入中...';
      this.titleEl.title = '';
    }
    if (this.boardBadgeEl) {
      this.boardBadgeEl.textContent = 'BBS';
    }
    this.updateStats();
    this.updateUnreadPill();
    if (this.isPinned) {
      this.isPinned = false;
      this.pinBtn?.classList.remove('active');
      void setAlwaysOnTop(false);
    }
    if (this.modalEl) {
      this.modalEl.classList.add('hidden');
    }
    this.onStateChange();

    // Ensure terminal is left at the end of the target article if verified inside it
    if (canRewindToEof && !this.isPolling && !this.isSending && !this.isCrawlingHistory) {
      void this.withInputLease(closingTab, async (lease) => {
        const session = await this.getConnectionSession(closingTab.id);
        if (session) await this._send(closingTab, '$', session, lease);
      }).catch(() => {});
    }

    this.tab?.term?.focus?.();
  }

  setArticle(article, { replace = false } = {}) {
    const prevKey = `${this.targetBoard || ''}:${this.targetAid || ''}`;
    const nextBoard = (article?.board && article.board !== 'BBS') ? article.board : this.targetBoard;
    const nextAid = article?.aid || (article?.articleId ? filenameToAid(article.articleId) : this.targetAid);
    const nextKey = `${nextBoard || ''}:${nextAid || ''}`;
    if (prevKey !== ':' && nextKey !== ':' && prevKey !== nextKey) {
      this.expandedInlineImages?.clear?.();
    }
    if (replace) {
      this.pushes = [];
      this.seenSignatures.clear();
    }
    const validTitle = this.normalizeTitleForMatch(article.title) ? article.title : '';
    const validBoard = (article.board && article.board !== 'BBS') ? article.board : '';
    this.currentArticle = {
      ...article,
      title: validTitle || this.targetTitle || article.title || '實況文章',
      board: validBoard || this.targetBoard || article.board || 'BBS',
    };
    if (article.aid) {
      this.targetAid = article.aid;
    } else if (article.articleId) {
      this.targetAid = filenameToAid(article.articleId);
    }
    if (validBoard) {
      this.targetBoard = validBoard;
    }
    if (validTitle) {
      this.targetTitle = validTitle;
    }

    const displayTitle = validTitle || this.targetTitle || '實況文章';
    const displayBoard = validBoard || this.targetBoard || 'BBS';
    if (this.titleEl) {
      this.titleEl.textContent = displayTitle;
      this.titleEl.title = displayTitle;
    }
    if (this.boardBadgeEl) {
      this.boardBadgeEl.textContent = displayBoard;
    }

    let updatedExisting = false;
    if (Array.isArray(article.pushList)) {
      for (const p of article.pushList) {
        const res = this.upsertPushItem(p);
        if (res === 'added') {
          this.pushes.push(p);
        } else if (res === 'updated') {
          updatedExisting = true;
        }
      }
    }

    this.renderAllPushes(this.autoScroll);
    this.updateStats();
    this.updateAuthorModeUi();
    this.updateHistoryBar();
    if (this.autoScroll) {
      this.scrollToBottom();
    } else if (updatedExisting) {
      this.updateStats();
    }
    if (this.isOpen && !this.isCrawlingHistory) {
      void this.maybeSyncWebHistory(this.sessionGeneration);
    }
  }

  checkIsOp() {
    const opUser = (this.currentArticle?.author || '').split(' ')?.[0]?.trim();
    const myUser = this.getUserId(this.tab) || this.pushHelper?.detectUserId?.(this.tab) || '';
    return Boolean(opUser && myUser && opUser.toLowerCase() === myUser.toLowerCase());
  }

  updateAuthorModeUi() {
    const isOp = this.checkIsOp();
    const pushBtn = this.modalEl?.querySelector('.live-type-btn.push');
    const booBtn = this.modalEl?.querySelector('.live-type-btn.boo');
    const arrowBtn = this.modalEl?.querySelector('.live-type-btn.arrow');

    if (isOp) {
      this.activeType = '3';
      if (pushBtn) {
        pushBtn.disabled = true;
        pushBtn.classList.remove('active');
        pushBtn.title = '原PO推文一律為加註 (→)';
      }
      if (booBtn) {
        booBtn.disabled = true;
        booBtn.classList.remove('active');
        booBtn.title = '原PO推文一律為加註 (→)';
      }
      if (arrowBtn) {
        arrowBtn.classList.add('active');
        arrowBtn.title = '原PO加註 (→)';
      }
    } else {
      if (pushBtn) {
        pushBtn.disabled = false;
        pushBtn.title = '推 (預設)';
      }
      if (booBtn) {
        booBtn.disabled = false;
        booBtn.title = '噓';
      }
    }
  }

  makeSignature(p) {
    if (p?.commentSeq != null) {
      return `new:${p.commentSeq}:${(p.user || '').trim().toLowerCase()}`;
    }
    return `${p.tag || ''}:${p.user || ''}:${(p.content || '').trim()}:${p.time || ''}`;
  }

  upsertPushItem(p) {
    const sig = this.makeSignature(p);
    if (!this.seenSignatures.has(sig)) {
      this.seenSignatures.add(sig);
      return 'added';
    }
    if (p?.commentSeq != null) {
      const idx = this.pushes.findIndex((existing) => this.makeSignature(existing) === sig);
      if (idx !== -1) {
        const prev = this.pushes[idx];
        const changed = prev.content !== p.content
          || Boolean(prev.isEdited) !== Boolean(p.isEdited)
          || Boolean(prev.isDeleted) !== Boolean(p.isDeleted)
          || prev.ip !== p.ip
          || prev.time !== p.time;
        if (changed) {
          this.pushes[idx] = { ...prev, ...p };
          return 'updated';
        }
      }
    }
    return 'duplicate';
  }

  updateStats() {
    let pushCount = 0;
    let booCount = 0;
    let arrowCount = 0;

    for (const p of this.pushes) {
      if (p.tag === '推') pushCount++;
      else if (p.tag === '噓') booCount++;
      else arrowCount++;
    }

    if (this.statPush) this.statPush.textContent = `推 ${pushCount}`;
    if (this.statBoo) this.statBoo.textContent = `噓 ${booCount}`;
    if (this.statArrow) this.statArrow.textContent = `→ ${arrowCount}`;
    if (this.statTotal) {
      if (this.dbArticleKey && this.dbTotalCount > this.pushes.length) {
        this.statTotal.textContent = `共 ${this.dbTotalCount} 則`;
        this.statTotal.title = `本機已快取 ${this.dbTotalCount} 則，畫面顯示最新 ${this.pushes.length} 則`;
      } else {
        this.statTotal.textContent = `共 ${this.pushes.length} 則`;
        this.statTotal.title = '總留言數';
      }
    }
  }

  updateLoadingStatus(loading, text = '') {
    if (this.pulseBadge) {
      const activeBackfill = !this.dbArticleKey && !this.isWebSyncingHistory && this.hasMoreHistory && (this.fullBackfillRequested || this.pushes.length < this.autoBackfillMaxPushes);
      if (loading) {
        this.pulseBadge.innerHTML = `<span class="live-pulse-dot loading"></span>${this.escapeHtml(text || '載入歷史中...')}`;
        this.pulseBadge.title = '正在載入實況文歷史推文與統計...';
      } else if (activeBackfill) {
        this.pulseBadge.innerHTML = `<span class="live-pulse-dot"></span>實況中 · 載入舊推文`;
        this.pulseBadge.title = '即時更新最新推文，同時背景補齊歷史推文中...';
      } else {
        this.pulseBadge.innerHTML = `<span class="live-pulse-dot"></span>實況中`;
        this.pulseBadge.title = '推文實況自動輪詢中';
      }
    }
  }

  buildHistoryBarElement() {
    if (typeof document === 'undefined') return null;
    const bar = document.createElement('div');
    bar.className = 'live-chat-history-bar hidden';
    this.historyBarEl = bar;
    this.syncHistoryBarContent(bar);
    return bar;
  }

  syncHistoryBarContent(bar = this.historyBarEl) {
    if (!bar) return;
    const showDb = Boolean(this.dbArticleKey && this.dbOldestLoadedSeq != null && this.dbOldestLoadedSeq > 1);
    const showTerminal = Boolean(!this.dbArticleKey && this.hasMoreHistory);
    const show = Boolean(this.isWebSyncingHistory || showDb || showTerminal);

    if (!show) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }

    bar.classList.remove('hidden');
    if (this.isWebSyncingHistory) {
      bar.innerHTML = `<span class="live-history-text">⚡ 正在從 PTT 網頁版高速載入歷史推文...</span>`;
      return;
    }

    if (showDb) {
      const remaining = Math.max(0, this.dbOldestLoadedSeq - 1);
      const batchSize = Math.min(this.historyPageSize, remaining || this.historyPageSize);
      bar.innerHTML = `
        <span class="live-history-text">📦 本機已快取 ${this.dbTotalCount} 則歷史推文（尚有 ${remaining} 則更早推文）</span>
        <div class="live-history-actions">
          <button type="button" class="live-history-btn live-history-load-btn">⬆️ 載入更早 ${batchSize} 則</button>
        </div>
      `;
      bar.querySelector('.live-history-load-btn')?.addEventListener('click', () => {
        void this.loadEarlierPushes(this.tab);
      });
      return;
    }

    const statusText = this.fullBackfillRequested
      ? `⏬ 正在背景載入全部歷史推文（目前已載入 ${this.pushes.length} 則）`
      : `⬆️ 尚有更早之前的歷史推文（目前已載入 ${this.pushes.length} 則）`;
    const toggleLabel = this.fullBackfillRequested ? '⏹ 停止載入' : '⏬ 背景載入全部';
    bar.innerHTML = `
      <span class="live-history-text">${statusText}</span>
      <div class="live-history-actions">
        <button type="button" class="live-history-btn live-history-load-btn">⬆️ 載入更早推文</button>
        <button type="button" class="live-history-btn live-history-full-btn">${toggleLabel}</button>
      </div>
    `;
    bar.querySelector('.live-history-load-btn')?.addEventListener('click', () => {
      void this.loadEarlierPushes(this.tab);
    });
    bar.querySelector('.live-history-full-btn')?.addEventListener('click', () => {
      this.fullBackfillRequested = !this.fullBackfillRequested;
      this.updateHistoryBar();
      this.updateLoadingStatus(false);
      if (this.fullBackfillRequested && this.isOpen && !this.isPolling && !this.isCrawlingHistory && this.tab?.isConnected) {
        void this.pollLatest(this.tab);
      }
    });
  }

  updateHistoryBar() {
    if (!this.historyBarEl && this.streamEl) {
      const existing = this.streamEl.querySelector?.('.live-chat-history-bar');
      if (existing) this.historyBarEl = existing;
    }
    this.syncHistoryBarContent(this.historyBarEl);
  }

  getWebHistoryTarget() {
    if (!this.targetBoard || this.targetBoard === 'BBS') return null;
    if ((this.tab?.address || '').toLowerCase().includes('ptt2.cc')) return null;
    const rawId = this.targetAid || this.currentArticle?.articleId;
    const articleKey = buildArticleHistoryKey(this.targetBoard, rawId);
    if (!articleKey) return null;
    const [board, filename] = articleKey.split(':');
    return { board, filename, articleKey };
  }

  async maybeSyncWebHistory(generation = this.sessionGeneration) {
    if (!this.isOpen || generation !== this.sessionGeneration || this.isCrawlingHistory || !this.historyStore) return false;
    const target = this.getWebHistoryTarget();
    if (!target || this.webSyncAttemptedKey === target.articleKey) return false;

    const { board, filename, articleKey } = target;
    this.webSyncAttemptedKey = articleKey;
    this.isWebSyncingHistory = true;
    this.updateHistoryBar();

    try {
      const existingMeta = await this.historyStore.getArticleMeta(articleKey);
      const isFresh = existingMeta && existingMeta.webSyncedAt > 0 && (Date.now() - existingMeta.webSyncedAt < 30000) && existingMeta.totalCount > 0;
      if (!isFresh) {
        const fetcher = this.fetchArticleHtml || fetchPttArticleHtml;
        const html = await fetcher(board, filename);
        if (!this.isOpen || generation !== this.sessionGeneration) return false;
        const parsed = parsePttWebArticlePushes(html);
        if (!parsed.ok || parsed.pushes.length === 0) {
          return false;
        }
        await this.historyStore.saveWebHistory(articleKey, {
          board,
          filename,
          aid: this.targetAid || '',
          title: parsed.title || this.targetTitle || '',
          author: parsed.author || this.targetAuthor || '',
          pushes: parsed.pushes,
        });
      }

      if (!this.isOpen || generation !== this.sessionGeneration) return false;

      let latestTotal = (await this.historyStore.getArticleMeta(articleKey))?.totalCount || 0;
      if (this.pushes.length > 0) {
        const merged = await this.historyStore.appendPushes(articleKey, this.pushes);
        latestTotal = merged.totalCount;
      }

      if (!this.isOpen || generation !== this.sessionGeneration) return false;

      if (this.pushes.length === 0 && latestTotal > 0) {
        const recent = await this.historyStore.getRecentWindow(articleKey, this.historyPageSize);
        if (!this.isOpen || generation !== this.sessionGeneration) return false;
        this.pushes = recent.pushes;
        for (const p of this.pushes) this.seenSignatures.add(this.makeSignature(p));
        this.dbOldestLoadedSeq = recent.oldestSeq ?? 1;
        this.renderAllPushes(this.autoScroll);
      } else {
        let matchedSeq = null;
        const probeLimit = Math.min(5, this.pushes.length);
        for (let idx = 0; idx < probeLimit; idx++) {
          const seq = await this.historyStore.findPushSeq(articleKey, this.pushes[idx]);
          if (!this.isOpen || generation !== this.sessionGeneration) return false;
          if (seq != null) {
            matchedSeq = Math.max(1, seq - idx);
            break;
          }
        }
        this.dbOldestLoadedSeq = matchedSeq ?? Math.max(1, latestTotal - this.pushes.length + 1);
      }

      this.dbArticleKey = articleKey;
      this.dbTotalCount = latestTotal;
      this.hasMoreHistory = Boolean(this.dbOldestLoadedSeq && this.dbOldestLoadedSeq > 1);
      return true;
    } catch {
      return false;
    } finally {
      if (generation === this.sessionGeneration) {
        this.isWebSyncingHistory = false;
        this.updateStats();
        this.updateLoadingStatus(false);
        this.updateHistoryBar();
        if (this.dbArticleKey && (this.filterUser || this.filterType !== 'all')) {
          void this.refreshFilteredViewFromStore();
        }
      }
    }
  }

  trimRenderedWindowIfNeeded() {
    if (!this.autoScroll || this.filterUser || this.filterType !== 'all') return 0;
    if (!Array.isArray(this.pushes) || this.pushes.length <= this.maxRenderedPushes) return 0;

    const targetLen = Math.max(100, this.maxRenderedPushes - Math.min(100, Math.floor(this.maxRenderedPushes * 0.2)));
    if (this.pushes.length <= targetLen) return 0;

    const dropCount = this.pushes.length - targetLen;
    const dropped = this.pushes.splice(0, dropCount);
    const remainingSigs = new Set(this.pushes.map((p) => this.makeSignature(p)));
    for (const old of dropped) {
      const sig = this.makeSignature(old);
      if (!remainingSigs.has(sig)) {
        this.seenSignatures.delete(sig);
      }
    }

    this.hasMoreHistory = true;
    if (this.dbArticleKey && this.dbOldestLoadedSeq != null) {
      this.dbOldestLoadedSeq += dropCount;
    }

    if (this.streamEl?.children) {
      let removed = 0;
      const toRemove = [];
      for (const child of this.streamEl.children) {
        if (removed >= dropCount) break;
        if (child?.classList?.contains?.('live-chat-msg') || /\blive-chat-msg\b/.test(child?.className || '')) {
          toRemove.push(child);
          removed++;
        }
      }
      for (const node of toRemove) {
        if (typeof node.remove === 'function') {
          node.remove();
        } else {
          this.streamEl.children = this.streamEl.children.filter((c) => c !== node);
        }
      }
    }

    this.updateHistoryBar();
    this.updateStats();
    return dropCount;
  }

  async refreshFilteredViewFromStore() {
    const queryGen = ++this._filterQueryGeneration;
    if (!this.dbArticleKey || (!this.filterUser && this.filterType === 'all')) {
      this.dbFilterResults = null;
      this.dbFilterMeta = null;
      if (this.filterUser && this.filterBannerText) {
        this.filterBannerText.textContent = `🎯 正在只顯示【${this.filterUser}】的發言`;
      }
      this.renderAllPushes(this.autoScroll);
      return;
    }

    const res = await this.historyStore.queryPushes(this.dbArticleKey, {
      user: this.filterUser,
      filterType: this.filterType,
      limit: this.maxRenderedPushes,
    });
    if (!this.isOpen || queryGen !== this._filterQueryGeneration) return;
    this.dbFilterResults = res.pushes;
    this.dbFilterMeta = { totalMatched: res.totalMatched, truncated: res.truncated };
    if (this.filterUser && this.filterBannerText) {
      this.filterBannerText.textContent = `🎯 已從本機快取 ${this.dbTotalCount} 則中篩選【${this.filterUser}】共 ${res.totalMatched} 則${res.truncated ? `（僅顯示最新 ${res.pushes.length} 則）` : ''}`;
    }
    this.renderAllPushes(false);
  }

  startPolling(tab = this.tab) {
    this.stopPolling();
    if (!this.isOpen || this.pollIntervalMs <= 0 || this.isCrawlingHistory) return;
    this.scheduleNextPoll(this.pollIntervalMs, tab);
  }

  scheduleNextPoll(delayMs = this.pollIntervalMs, tab = this.tab) {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (!this.isOpen || this.pollIntervalMs <= 0 || this.isCrawlingHistory) return;
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null;
      if (!this.isOpen || this.isCrawlingHistory) return;
      const pollStartedAt = Date.now();
      try {
        await this.pollLatest(tab);
      } finally {
        if (this.isOpen && this.pollIntervalMs > 0 && !this.pollTimer && !this.isCrawlingHistory) {
          const elapsed = Date.now() - pollStartedAt;
          const nextDelay = Math.max(200, this.pollIntervalMs - elapsed);
          this.scheduleNextPoll(nextDelay, tab);
        }
      }
    }, delayMs);
    if (typeof this.pollTimer?.unref === 'function') {
      this.pollTimer.unref();
    }
  }

  restartPolling() {
    this.stopPolling();
    if (this.isOpen && this.pollIntervalMs > 0 && !this.isCrawlingHistory) {
      this.scheduleNextPoll(this.pollIntervalMs, this.tab);
    }
  }

  stopPolling() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getBottomLines(lines, count = 3) {
    const nonEmpty = [];
    for (let r = lines.length - 1; r >= 0 && nonEmpty.length < count; r--) {
      if (lines[r] && lines[r].trim()) {
        nonEmpty.unshift(lines[r]);
      }
    }
    return nonEmpty;
  }

  detectBbsState(buf) {
    const lines = this.getScreenLines(buf);
    if (lines.length === 0) return 'unknown';

    const top = lines.slice(0, Math.min(3, lines.length)).join('\n');
    const bottomPhysical = lines.slice(Math.max(0, lines.length - 3));
    const bottomNonEmpty = this.getBottomLines(lines, 3);
    const bottom = [...new Set([...bottomNonEmpty, ...bottomPhysical])].join('\n');

    if (/從上次(?:閱讀|離開)處繼續|要從上次/.test(bottom)) {
      return 'resume_prompt';
    }

    if (/要直接進入實況模式看新推文嗎/.test(bottom)) {
      return 'live_prompt';
    }

    if (/實況中\s+\d{2}:\d{2}\s+\[\+\d+\]/.test(bottom)) {
      return 'native_live';
    }

    const lastLine = bottomPhysical[bottomPhysical.length - 1] || '';
    const isNonComposeFooter = /瀏覽\s+第\s*\d+|目前顯示\s*[:：]|文章選讀|文章列表|系列文章|文摘列表|信件列表/.test(lastLine);
    if (
      /可多行.*TAB|按\s*TAB\s*加行|Backspace\s*刪空行|取消評分|評分明細|不喜歡\s*[（(]噓[）)]|編輯\s*[:：]\s*\[1\]\s*文章內文|每行最多可容納|編輯文章|請輸入標題|請輸入密碼|請輸入推文|請輸入留言|推文確認|確定要送出嗎|留言\s+\d+\/\d+|確認.*[Yy/Nn]|Ctrl[-+]X|\(Ctrl\+X\)|\^X\s*(?:發表|寄出|存檔)/i.test(bottom)
      || (!isNonComposeFooter && /請輸入留言\s*[（(][^）)\n]*(?:Tab\/Ctrl-I|Enter換行)/i.test(lines.join('\n')))
    ) {
      return 'compose';
    }

    if (/(?:請\s*)?按\s*(?:任意|任何|空白)\s*鍵.*繼續|按回車鍵|按\s*\[RETURN\]\s*繼續|先前已評分過/.test(bottom)) {
      return 'waiting_enter';
    }

    if (lines.some((l) => /^(?:【[^】]+】\s*)?(?:請輸入|搜尋)文章代碼(?:\s*[（(]AID[）)])?\s*[:：]\s*(?:#[0-9a-zA-Z_-]*)?\s*$/.test(l.trim()))) {
      return 'aid_input';
    }

    if (/^\s*跳至此(?:頁(?:\([^)]*\))?|行)\s*[:：]/m.test(bottom)) {
      return 'goto_prompt';
    }

    // Ignore board article-list hotkey hint "[z]精華區" / "(z)精華區" while still excluding real Announce/Digest submodes
    const submodeSource = `${top}\n${bottom}`.replace(/[\[（(][zZ][\]）)]\s*精華區/g, '');
    if (/【\s*精華公佈欄\s*】|\[精華區\]|精華列表|精華管理|標記項目|相關文章|搜尋系列/.test(submodeSource)
      || /^\s*(?:瀏覽)?精華區\b/m.test(bottom)
      || /^(?:搜尋|請輸入)(?:標題|作者|推文|關鍵字)/m.test(bottom)) {
      return 'unknown';
    }

    // 1. Article List must be checked BEFORE reading to prevent list footer "(h)說明" or titles with push-like words from matching reading.
    let articleRowCount = 0;
    for (let r = 1; r < lines.length - 1; r++) {
      if (this.parseArticleListRow(lines[r])) {
        articleRowCount++;
      }
    }

    const hasReadingFooter = /瀏覽\s+第\s*\d+|目前顯示\s*[:：]?\s*第\s*\d+|\(←(?:\/q)?\)離開|\[←(?:\/q)?\]離開|主題閱讀|閱讀文章|下面還有喔/.test(bottom);
    const isList = /文章選讀|文章列表|系列文章|文摘列表/.test(bottom)
      || /看板[《【]/.test(top)
      || lines.slice(0, 4).some((l) => /編號\s+日\s*期\s+作\s*者/.test(l))
      || (articleRowCount >= 2 && !hasReadingFooter);

    if (isList) return 'article_list';

    if (/看板列表|討論區列表|主功能表|個人設定|偏好設定列表|我的最愛|分類看板|網路遊樂場/.test(top)) {
      return 'unknown';
    }

    // 2. Reading state
    const hasPushLine = lines.some((l) =>
      /^\s*[推噓→]\s+[a-zA-Z0-9_-]+\s*[:：]/.test(l)
      || ArticleParser.isNewRawCommentHeader(l)
      || Boolean(ArticleParser.parseNewInlineCommentLine(l, { allowOpWithoutId: false, allowNarrow: false }))
      || Boolean(ArticleParser.parseNewFormattedCommentHeader(l, { allowNarrow: false }))
    );
    const isReading = hasReadingFooter
      || /100%/.test(bottom)
      || lines.slice(0, 5).some((l) => /^\s*(?:作者(?:\s*[:：]\s*|\s+)|標題(?:\s*[:：]\s*|\s+)|時間(?:\s*[:：]\s*|\s+))/.test(l))
      || hasPushLine;

    if (isReading) return 'reading';

    return 'unknown';
  }

  hasArticleHeader(lines) {
    return lines.slice(0, 5).some((l) =>
      /^\s*(?:作者(?:\s*[:：]\s*|\s+)|標題(?:\s*[:：]\s*|\s+)|看板(?:\s*[:：]\s*|\s+))/.test(l)
    );
  }

  getBoardFromScreen(lines, buf) {
    const fromBuf = detectCurrentBoard(buf);
    if (fromBuf) return fromBuf;
    for (let i = 0; i < Math.min(5, lines.length); i++) {
      const b = boardFromHeaderLine(lines[i]);
      if (b) return b;
    }
    return null;
  }

  parseArticleListRow(rowStr) {
    if (!rowStr || typeof rowStr !== 'string') return null;
    const m = rowStr.match(
      /^\s*(?:[>●○◎☆★]\s*)?(?:\d+|[★*])(?:\s+|[+爆MmSs~!Xx=*])[+爆MmSs~!Xx=*\-\d\s]{0,16}?\d{1,2}\/\d{1,2}\s+([a-zA-Z0-9_-]+)\s+(.*)$/
    );
    if (!m) return null;
    const author = m[1].trim();
    const rawRest = m[2].trim();
    const title = rawRest.replace(/^(?:[□◆◇★轉])\s*/, '').trim();
    return { author, title, rawRest };
  }

  parseArticleListCursor(lines, buf) {
    for (let r = 1; r < lines.length; r++) {
      if (/^\s*[>●]/.test(lines[r])) {
        const parsed = this.parseArticleListRow(lines[r]);
        if (parsed) return { ...parsed, row: r };
      }
    }

    if (buf && Number.isInteger(buf.cur_y) && buf.cur_y >= 1 && buf.cur_y < lines.length) {
      const parsed = this.parseArticleListRow(lines[buf.cur_y]);
      if (parsed) return { ...parsed, row: buf.cur_y };
    }

    return null;
  }

  normalizeTitleForMatch(title) {
    if (!title || typeof title !== 'string') return '';
    const trimmed = title.trim();
    if (trimmed === 'BBS 文章' || trimmed === '實況文章') return '';
    return trimmed
      .replace(/\u3000/g, ' ')
      .replace(/^(?:[□◆◇★●>轉])\s*/, '')
      .replace(/^R:\s*/i, 'Re: ')
      .replace(/\s+/g, ' ')
      .replace(/(?:…|\.\.\.)+\s*$/, '')
      .trim()
      .toLowerCase();
  }

  titlesMatch(a, b) {
    const na = this.normalizeTitleForMatch(a);
    const nb = this.normalizeTitleForMatch(b);
    if (!na || !nb) return true;
    if (na === nb) return true;
    const minLen = Math.min(na.length, nb.length);
    if (minLen >= 6 && (na.startsWith(nb) || nb.startsWith(na))) return true;
    const prefixLen = Math.min(minLen, 14);
    return prefixLen >= 8 && na.slice(0, prefixLen) === nb.slice(0, prefixLen);
  }

  authorsMatch(a, b) {
    if (!a || !b) return true;
    const isPlaceholder = (s) => !s || s.trim() === 'BBS 使用者';
    if (isPlaceholder(a) || isPlaceholder(b)) return true;
    const cleanAuthor = (s) => s.trim().split(/[\s(（]/)[0].toLowerCase();
    const aa = cleanAuthor(a);
    const bb = cleanAuthor(b);
    if (!aa || !bb) return true;
    if (aa === bb) return true;
    if (Math.min(aa.length, bb.length) >= 4) {
      return aa.startsWith(bb) || bb.startsWith(aa);
    }
    return false;
  }

  extractAidMetadata(lines) {
    let aid = null;
    let board = null;
    let title = null;
    for (const line of lines) {
      const urlMatch = line.match(/(?:※\s*)?文章網址\s*[:：]\s*(https?:\/\/(?:www\.)?ptt\.cc\/bbs\/([a-zA-Z0-9_-]{1,32})\/(M\.\d{1,10}\.A(?:\.[0-9A-Fa-f]{3})?)\.html)/i);
      if (urlMatch) {
        const parsed = parseAidInput(urlMatch[1]);
        if (parsed.isValid) {
          aid = parsed.aid;
          board = parsed.board || board;
          break;
        }
      }
      const aidMatch = line.match(/(?:文章代碼(?:\(AID\))?|AID)\s*[:：]\s*#?([0-9a-zA-Z_-]{8})(?:\s*[（(]([a-zA-Z0-9_-]{1,32})[）)])?(?:\s*\[[^\]]+\]\s*(.+))?/i);
      if (aidMatch) {
        const parsed = parseAidInput(`#${aidMatch[1]}`, aidMatch[2] || null);
        if (parsed.isValid) {
          aid = parsed.aid;
          if (parsed.board) board = parsed.board;
          if (aidMatch[3]) {
            const cleanTitle = aidMatch[3].replace(/[│┃].*$/, '').trim();
            if (cleanTitle) title = cleanTitle;
          }
        }
      }
    }
    return { aid, board, title };
  }

  getTargetAidClean() {
    const aid = this.targetAid || this.currentArticle?.aid;
    if (!aid || typeof aid !== 'string') return null;
    const clean = aid.replace(/^#/, '').trim();
    return clean.length === 8 ? clean : null;
  }

  hasLockedArticleIdentity() {
    const targetAid = this.targetAid || this.currentArticle?.aid;
    const targetAuthor = this.targetAuthor || this.currentArticle?.author;
    const hasAuthor = Boolean(targetAuthor && targetAuthor.trim() && targetAuthor.trim() !== 'BBS 使用者');
    const hasTitle = Boolean(this.normalizeTitleForMatch(this.targetTitle || this.currentArticle?.title));
    return Boolean(targetAid || hasAuthor || hasTitle);
  }

  hasCandidateIdentity(candidate = {}) {
    if (!candidate) return false;
    const hasAid = Boolean(candidate.aid && String(candidate.aid).replace(/^#/, '').trim());
    const hasAuthor = Boolean(candidate.author && String(candidate.author).trim() && String(candidate.author).trim() !== 'BBS 使用者');
    const hasTitle = Boolean(this.normalizeTitleForMatch(candidate.title));
    return hasAid || hasAuthor || hasTitle;
  }

  matchesTargetArticle(candidate = {}, { requireEvidence = false, requireBoard = false } = {}) {
    if (!candidate) return !requireEvidence || !this.hasLockedArticleIdentity();
    const targetAid = this.targetAid || this.currentArticle?.aid;
    const targetBoard = this.targetBoard || (this.currentArticle?.board !== 'BBS' ? this.currentArticle?.board : null);
    const targetAuthor = this.targetAuthor || this.currentArticle?.author;
    const targetTitle = this.normalizeTitleForMatch(this.targetTitle || this.currentArticle?.title)
      ? (this.targetTitle || this.currentArticle?.title)
      : '';

    if (requireEvidence && this.hasLockedArticleIdentity() && !this.hasCandidateIdentity(candidate)) {
      return false;
    }

    if (requireBoard && targetBoard) {
      if (!candidate.board || candidate.board === 'BBS') return false;
      if (targetBoard.toLowerCase() !== String(candidate.board).trim().toLowerCase()) return false;
    }

    if (targetAid && candidate.aid) {
      const cleanTarget = targetAid.replace(/^#/, '').trim();
      const cleanCand = String(candidate.aid).replace(/^#/, '').trim();
      if (cleanTarget && cleanCand && cleanTarget !== cleanCand) return false;
    }
    if (targetBoard && candidate.board && candidate.board !== 'BBS') {
      if (targetBoard.toLowerCase() !== candidate.board.trim().toLowerCase()) return false;
    }
    if (targetAuthor && candidate.author) {
      if (!this.authorsMatch(targetAuthor, candidate.author)) return false;
    }
    if (targetTitle && candidate.title) {
      if (!this.titlesMatch(targetTitle, candidate.title)) return false;
    }
    return true;
  }

  lockArticleIdentity(meta = {}) {
    if (this.normalizeTitleForMatch(meta.title) && !this.targetTitle) {
      this.targetTitle = meta.title;
    }
    if (meta.board && meta.board !== 'BBS' && !this.targetBoard) {
      this.targetBoard = meta.board;
    }
    if (meta.author && meta.author.trim() !== 'BBS 使用者' && !this.targetAuthor) {
      this.targetAuthor = meta.author;
    }
    const resolvedAid = meta.aid || (meta.articleId ? filenameToAid(meta.articleId) : null);
    if (resolvedAid && !this.targetAid) {
      this.targetAid = resolvedAid;
    }
    if (this.titleEl && this.targetTitle) {
      this.titleEl.textContent = this.targetTitle;
      this.titleEl.title = this.targetTitle;
    }
    if (this.boardBadgeEl && this.targetBoard) {
      this.boardBadgeEl.textContent = this.targetBoard;
    }
    if (this.isOpen && !this.isCrawlingHistory) {
      void this.maybeSyncWebHistory(this.sessionGeneration);
    }
  }

  extractPageLineRange(lines) {
    const candidates = this.getBottomLines(lines, 4);
    for (let r = candidates.length - 1; r >= 0; r--) {
      const line = candidates[r] || '';
      const lineMatch = line.match(/目前顯示\s*[:：]?\s*第\s*0*(\d+)\s*[~～-]\s*0*(\d+)\s*行/);
      if (lineMatch) {
        return {
          startNum: parseInt(lineMatch[1], 10),
          endNum: parseInt(lineMatch[2], 10),
        };
      }
    }
    return null;
  }

  extractPageProgress(lines) {
    const candidates = this.getBottomLines(lines, 3);
    for (let r = candidates.length - 1; r >= 0; r--) {
      const footer = candidates[r] || '';
      const pageMatch = footer.match(/瀏覽\s+第\s*(\d+)\s*(?:\/\s*(\d+))?\s*頁/);
      const hasPct100 = footer.includes('100%');
      if (pageMatch || hasPct100) {
        const curPage = pageMatch ? parseInt(pageMatch[1], 10) : null;
        const totalPages = pageMatch?.[2] ? parseInt(pageMatch[2], 10) : null;
        const isLastPage = Boolean(hasPct100 || (curPage && totalPages && curPage >= totalPages));
        return { curPage, totalPages, isLastPage, raw: footer };
      }
    }
    return { curPage: null, totalPages: null, isLastPage: false, raw: lines[lines.length - 1] || '' };
  }

  isReadingAtEof(lines) {
    return this.extractPageProgress(lines).isLastPage;
  }

  recordScreenLines(lines, allLinesMap, fallbackLines) {
    const contentRows = lines.slice(0, Math.max(0, lines.length - 1));
    const range = this.extractPageLineRange(lines);
    if (range) {
      contentRows.forEach((txt, idx) => {
        allLinesMap.set(range.startNum + idx, txt);
      });
    } else if (fallbackLines) {
      fallbackLines.push(...contentRows);
    }
    const { aid, board } = this.extractAidMetadata(lines);
    if (aid || board) {
      const cand = { aid, board };
      if (this.matchesTargetArticle(cand)) {
        this.lockArticleIdentity(cand);
      }
    }
    return range;
  }

  async withInputLease(tab, fn, { waitMs = 0 } = {}) {
    if (!tab || !tab.id) return false;
    let lease = null;
    if (typeof this.acquireInput === 'function') {
      const deadline = Date.now() + waitMs;
      while (true) {
        lease = this.acquireInput(tab.id);
        if (lease || Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      if (!lease) {
        return false;
      }
    }
    try {
      return await fn(lease);
    } finally {
      if (lease && typeof this.releaseInput === 'function') {
        try {
          this.releaseInput(tab.id, lease);
        } catch (_) {}
      }
    }
  }

  _send(tab, data, session, lease = null) {
    return lease != null
      ? this.sendToTab(tab.id, data, session, lease)
      : this.sendToTab(tab.id, data, session);
  }

  async hydrateArticleAndHistory(tab, generation = this.sessionGeneration) {
    if (!this.isOpen || generation !== this.sessionGeneration || !tab || !tab.isConnected || !this.sendToTab || !this.getConnectionSession) return;
    this.isCrawlingHistory = true;
    this.updateLoadingStatus(true, '載入中...');

    try {
      await this.withInputLease(tab, async (lease) => {
        if (!this.isOpen || generation !== this.sessionGeneration) return;
        const session = await this.getConnectionSession(tab.id);
        if (!session || !this.isOpen || generation !== this.sessionGeneration) {
          return;
        }
        const send = (data) => this._send(tab, data, session, lease);

        try {
          // 0. If opened from article list, lock cursor + authoritative AID first before entering
          let initialState = this.detectBbsState(tab.buf);
          if (initialState === 'article_list') {
            const listLines = this.getScreenLines(tab.buf);
            const listBoard = this.getBoardFromScreen(listLines, tab.buf);
            const cursor = this.parseArticleListCursor(listLines, tab.buf);
            this.lockArticleIdentity({
              board: listBoard,
              author: cursor?.author,
              title: cursor?.title,
            });

            await this.captureAidFromArticleList(tab, session, generation, lease);
            if (!this.isOpen || generation !== this.sessionGeneration) return;

            const enteredOk = await this.enterTargetArticleFromList(tab, session, generation, {
              abortIfBusy: false,
              jumpToEof: false,
              lease,
            });
            if (!enteredOk || !this.isOpen || generation !== this.sessionGeneration) {
              return;
            }
            initialState = this.detectBbsState(tab.buf);
          } else if (initialState === 'resume_prompt' || initialState === 'live_prompt') {
            const waitResumed = this.waitForBbsState(tab, 'reading', 2000, generation, { requireUpdate: true });
            await send('n\r');
            const resumed = await waitResumed;
            if (!resumed || !this.isOpen || generation !== this.sessionGeneration) {
              return;
            }
            initialState = this.detectBbsState(tab.buf);
          } else if (initialState === 'goto_prompt' || initialState === 'aid_input') {
            const targetAfter = initialState === 'aid_input' ? 'article_list' : 'reading';
            const waitRecovered = this.waitForBbsState(tab, targetAfter, 1200, generation, { requireUpdate: true });
            await send('\r');
            const recovered = await waitRecovered;
            if (!recovered || !this.isOpen || generation !== this.sessionGeneration) {
              return;
            }
            initialState = this.detectBbsState(tab.buf);
          }

          if (initialState !== 'reading') {
            if (this.titleEl && !this.targetTitle) {
              this.titleEl.textContent = '請先進入文章畫面';
            }
            return;
          }

          // 1. Capture any pushes already visible at EOF before rewinding to Page 1 for instant display
          let screen = this.getScreenLines(tab.buf);
          const initialScreenAid = this.extractAidMetadata(screen);
          if (initialScreenAid.aid || initialScreenAid.board) {
            this.lockArticleIdentity(initialScreenAid);
          }
          const initialEofPreview = this.isReadingAtEof(screen) ? this.parseScreenLinesSafely(screen) : null;
          if (!this.hasArticleHeader(screen)) {
            if (this.titleEl && !this.targetTitle) this.titleEl.textContent = '📖 正在取得文章資訊...';
            const waitTop = this.waitForScreenCondition(
              tab,
              (lines, s) => s === 'reading' && (this.hasArticleHeader(lines) || this.extractPageProgress(lines).curPage === 1),
              { timeoutMs: 2500, settleMs: 55, requireUpdate: true, generation }
            );
            await send('\x1b[1~');
            const atTop = await waitTop;
            if (!this.isOpen || generation !== this.sessionGeneration) return;
            if (!atTop && this.detectBbsState(tab.buf) !== 'reading') {
              console.warn('[LiveChat] Failed to rewind to Page 1 cleanly');
              return;
            }
            screen = this.getScreenLines(tab.buf);
          }

          // Parse & lock header metadata from Page 1
          const headerParsed = ArticleParser.parseLines(screen);
          const screenBoard = this.getBoardFromScreen(screen, tab.buf);
          if (!headerParsed.board && screenBoard) headerParsed.board = screenBoard;
          const aidMeta = this.extractAidMetadata(screen);
          if (aidMeta.aid && !headerParsed.aid) headerParsed.aid = aidMeta.aid;
          if (aidMeta.board && !headerParsed.board) headerParsed.board = aidMeta.board;

          const headerMatch = this.matchesTargetArticle(headerParsed, {
            requireBoard: Boolean(this.targetBoard && this.targetBoard !== 'BBS'),
          });
          if (!headerMatch) {
            console.warn('[LiveChat] Page 1 header mismatch aborted hydration', headerParsed);
            return;
          }
          this.lockArticleIdentity(headerParsed);

          // Show latest pushes immediately (<1s) if the user opened Live Chat while already at EOF
          if (initialEofPreview && Array.isArray(initialEofPreview.pushList) && initialEofPreview.pushList.length > 0 && this.pushes.length === 0) {
            this.setArticle({
              ...initialEofPreview,
              title: this.targetTitle || initialEofPreview.title,
              board: this.targetBoard || initialEofPreview.board,
              author: this.targetAuthor || initialEofPreview.author,
              aid: this.targetAid || initialEofPreview.aid,
            });
          }

          // Actively lock AID first if Page 1 did not expose a Web URL / AID (e.g. long multi-page thread)
          if (!this.getTargetAidClean() && this.hasLockedArticleIdentity()) {
            const waitList = this.waitForBbsState(tab, 'article_list', 2000, generation, { requireUpdate: true });
            await send('q');
            let reachedList = await waitList;
            if (!this.isOpen || generation !== this.sessionGeneration) return;
            if (!reachedList && this.detectBbsState(tab.buf) === 'article_list') {
              reachedList = true;
            }
            if (reachedList) {
              await this.captureAidFromArticleList(tab, session, generation, lease);
              if (!this.isOpen || generation !== this.sessionGeneration) return;
              if (this.detectBbsState(tab.buf) === 'waiting_enter') {
                const waitBack = this.waitForBbsState(tab, 'article_list', 1200, generation, { requireUpdate: true });
                await send(' ');
                await waitBack;
                if (!this.isOpen || generation !== this.sessionGeneration) return;
              }
              const reEntered = await this.enterTargetArticleFromList(tab, session, generation, {
                abortIfBusy: false,
                jumpToEof: false,
                lease,
              });
              if (!reEntered || !this.isOpen || generation !== this.sessionGeneration) {
                console.warn('[LiveChat] Failed to re-enter target article after AID lock', {
                  aid: this.targetAid,
                  board: this.targetBoard,
                  state: this.detectBbsState(tab.buf),
                });
                return;
              }
              screen = this.getScreenLines(tab.buf);
            } else if (this.detectBbsState(tab.buf) !== 'reading') {
              console.warn('[LiveChat] Unexpected BBS state while locking AID:', this.detectBbsState(tab.buf));
              return;
            }
          }

          if (this.detectBbsState(tab.buf) !== 'reading') {
            return;
          }

          if (this.titleEl && !this.targetTitle) {
            this.titleEl.textContent = '實況文章';
          }

      // 2. Determine total pages from Page 1 footer.
      // NOTE: On huge PTT articles, pmore omits "/total" on Page 1 ("瀏覽 第 1 頁 (  0%)"),
      // returning totalPages === null. Treat null (when not already at EOF) as a large thread
      // so we jump straight to EOF ($) and PageUp with '\x1b[5~' instead of crawling 34 Spaces.
      const initialProg = this.extractPageProgress(screen);
      const isKnownShort = initialProg.isLastPage || (initialProg.totalPages != null && initialProg.totalPages <= 15);

      if (isKnownShort) {
        const allLinesMap = new Map();
        const fallbackLines = [];
        this.recordScreenLines(screen, allLinesMap, fallbackLines);
        let pageCount = 1;

        while (pageCount < 20 && this.isOpen && generation === this.sessionGeneration) {
          const curScreen = this.getScreenLines(tab.buf);
          const curState = this.detectBbsState(tab.buf);
          if (curState !== 'reading') break;

          const curProg = this.extractPageProgress(curScreen);
          if (curProg.isLastPage) break;

          const curRange = this.extractPageLineRange(curScreen);
          const curHash = curScreen.slice(0, Math.max(0, curScreen.length - 1)).join('\n');

          const waitAdvanced = this.waitForScreenCondition(
            tab,
            (lines, s) => {
              if (s !== 'reading') return true; // Exit wait immediately if state unexpectedly left reading
              const nextProg = this.extractPageProgress(lines);
              const nextRange = this.extractPageLineRange(lines);
              const nextHash = lines.slice(0, Math.max(0, lines.length - 1)).join('\n');
              if (curRange && nextRange && nextRange.startNum !== curRange.startNum) return true;
              if (curProg.curPage && nextProg.curPage && nextProg.curPage !== curProg.curPage) return true;
              if (nextProg.isLastPage && !curProg.isLastPage) return true;
              return nextHash !== curHash;
            },
            { timeoutMs: 2000, settleMs: 50, requireUpdate: true, generation }
          );
          await send(' ');
          const advanced = await waitAdvanced;
          if (!advanced || !this.isOpen || generation !== this.sessionGeneration) break;
          if (this.detectBbsState(tab.buf) !== 'reading') break;

          const nextScreen = this.getScreenLines(tab.buf);
          const nextHash = nextScreen.slice(0, Math.max(0, nextScreen.length - 1)).join('\n');
          if (nextHash === curHash) break;

          this.recordScreenLines(nextScreen, allLinesMap, fallbackLines);
          pageCount++;
        }

        if (!this.isOpen || generation !== this.sessionGeneration) return;
        const fullLines = allLinesMap.size > 0
          ? Array.from(allLinesMap.keys()).sort((a, b) => a - b).map((k) => allLinesMap.get(k))
          : fallbackLines;
        const fullParsed = ArticleParser.parseLines(fullLines);
        if (!this.matchesTargetArticle(fullParsed)) return;
        if (this.targetTitle) fullParsed.title = this.targetTitle;
        if (this.targetBoard) fullParsed.board = this.targetBoard;
        if (this.targetAuthor && !fullParsed.author) fullParsed.author = this.targetAuthor;
        if (allLinesMap.size > 0) {
          this.oldestCapturedLineNum = Math.min(...allLinesMap.keys());
        }
        this.oldestCapturedPageNum = 1;
        this.hasMoreHistory = false;
        this.setArticle(fullParsed, { replace: true });
      } else {
        // Large or unknown-page-count thread:
        // Jump directly to EOF with '$' and strictly wait for 100% EOF, then step back with KEY_PGUP ('\x1b[5~').
        // IMPORTANT: never send '$' unless strictly confirmed in 'reading' (on article_list, '$' jumps to bottom!).
        if (this.detectBbsState(tab.buf) !== 'reading') return;
        const eofLinesMap = new Map();
        const fallbackLines = [];

        const waitEof = this.waitForReadingEof(tab, 3000, generation, { requireUpdate: true });
        await send('$');
        const eofOk = await waitEof;
        if (!eofOk || !this.isOpen || generation !== this.sessionGeneration) {
          return;
        }
        if (this.detectBbsState(tab.buf) !== 'reading') {
          return;
        }

        let curScreen = this.getScreenLines(tab.buf);
        const eofParsed = this.parseScreenLinesSafely(curScreen);
        const eofAid = this.extractAidMetadata(curScreen);
        const eofCand = {
          ...eofParsed,
          board: eofParsed.board || this.getBoardFromScreen(curScreen, tab.buf) || eofAid.board,
          aid: eofParsed.aid || eofAid.aid,
        };
        if (!this.matchesTargetArticle(eofCand)) {
          return;
        }
        let curRange = this.recordScreenLines(curScreen, eofLinesMap, fallbackLines);
        const eofProg = this.extractPageProgress(curScreen);
        let minPageSeen = eofProg.curPage || null;

        // Immediately display the latest EOF pushes (<1s) before progressively streaming earlier pages
        const initialEof = { ...eofParsed };
        if (this.targetTitle) initialEof.title = this.targetTitle;
        if (this.targetBoard) initialEof.board = this.targetBoard;
        if (this.targetAuthor && !initialEof.author) initialEof.author = this.targetAuthor;
        if (eofLinesMap.size > 0) {
          this.oldestCapturedLineNum = Math.min(...eofLinesMap.keys());
        }
        this.oldestCapturedPageNum = minPageSeen;
        this.hasMoreHistory = Boolean(
          this.oldestCapturedLineNum &&
          this.oldestCapturedLineNum > 1 &&
          (!minPageSeen || minPageSeen > 1)
        );
        this.setArticle(initialEof);
        this.updateLoadingStatus(true, '實況中 · 載入舊推文');

        const maxBackSteps = (eofProg.totalPages != null && eofProg.totalPages <= 15)
          ? Math.max(0, eofProg.totalPages - 1)
          : 8;

        for (let step = 0; step < maxBackSteps && this.isOpen && generation === this.sessionGeneration; step++) {
          const curProg = this.extractPageProgress(curScreen);
          if (curProg.curPage === 1) {
            minPageSeen = 1;
            break;
          }
          const prevStart = curRange?.startNum ?? null;
          const prevPage = curProg.curPage ?? null;
          const prevHash = curScreen.slice(0, Math.max(0, curScreen.length - 1)).join('\n');

          const waitMovedBack = this.waitForScreenCondition(
            tab,
            (lines, s) => {
              if (s !== 'reading') return true;
              const nr = this.extractPageLineRange(lines);
              const np = this.extractPageProgress(lines);
              const nh = lines.slice(0, Math.max(0, lines.length - 1)).join('\n');
              if (prevStart != null && nr && nr.startNum < prevStart) return true;
              if (prevPage != null && np.curPage && np.curPage < prevPage) return true;
              return nh !== prevHash && prevStart == null;
            },
            { timeoutMs: 2000, settleMs: 50, requireUpdate: true, generation }
          );
          await send('\x1b[5~');
          const movedBack = await waitMovedBack;
          if (!movedBack || !this.isOpen || generation !== this.sessionGeneration) break;
          if (this.detectBbsState(tab.buf) !== 'reading') break;

          const nextScreen = this.getScreenLines(tab.buf);
          const nextParsed = this.parseScreenLinesSafely(nextScreen);
          const nextAid = this.extractAidMetadata(nextScreen);
          if (!this.matchesTargetArticle({
            ...nextParsed,
            board: nextParsed.board || this.getBoardFromScreen(nextScreen, tab.buf) || nextAid.board,
            aid: nextParsed.aid || nextAid.aid,
          })) {
            break;
          }

          curScreen = nextScreen;
          curRange = this.recordScreenLines(curScreen, eofLinesMap, fallbackLines);
          const nextProg = this.extractPageProgress(curScreen);
          if (nextProg.curPage && (!minPageSeen || nextProg.curPage < minPageSeen)) {
            minPageSeen = nextProg.curPage;
          }
          if (eofLinesMap.size > 0) {
            this.oldestCapturedLineNum = Math.min(...eofLinesMap.keys());
          }
          this.oldestCapturedPageNum = minPageSeen;
          this.hasMoreHistory = Boolean(
            this.oldestCapturedLineNum &&
            this.oldestCapturedLineNum > 1 &&
            (!minPageSeen || minPageSeen > 1)
          );
          if (Array.isArray(nextParsed.pushList) && nextParsed.pushList.length > 0) {
            this.prependHistoricalPushes(nextParsed.pushList);
          }
        }

        if (!this.isOpen || generation !== this.sessionGeneration) return;

        // Return terminal cleanly to EOF if verified still in target article
        if (this.detectBbsState(tab.buf) === 'reading' && !this.isReadingAtEof(this.getScreenLines(tab.buf))) {
          await send('$');
          await this.waitForReadingEof(tab, 2000, generation);
        }

        if (!this.isOpen || generation !== this.sessionGeneration) return;
        const recentLines = eofLinesMap.size > 0
          ? Array.from(eofLinesMap.keys()).sort((a, b) => a - b).map((k) => eofLinesMap.get(k))
          : this.getScreenLines(tab.buf);
        const oldestLineNum = eofLinesMap.size > 0 ? Math.min(...eofLinesMap.keys()) : null;
        const startsMidArticle = Boolean((oldestLineNum && oldestLineNum > 1) || (minPageSeen && minPageSeen > 1));
        const parsed = ArticleParser.parseLines(startsMidArticle ? ['', ...recentLines] : recentLines);
        if (!this.matchesTargetArticle(parsed)) return;
        if (this.targetTitle) parsed.title = this.targetTitle;
        if (this.targetBoard) parsed.board = this.targetBoard;
        if (this.targetAuthor && !parsed.author) parsed.author = this.targetAuthor;
        if (eofLinesMap.size > 0) {
          this.oldestCapturedLineNum = Math.min(...eofLinesMap.keys());
        }
        this.oldestCapturedPageNum = minPageSeen;
        this.hasMoreHistory = Boolean(
          this.oldestCapturedLineNum &&
          this.oldestCapturedLineNum > 1 &&
          (!minPageSeen || minPageSeen > 1)
        );
        if (Array.isArray(parsed.pushList) && parsed.pushList.length > 0) {
          this.prependHistoricalPushes(parsed.pushList);
        }
      }
        } finally {
          if (this.isOpen && tab.isConnected && !this.isSending && this.detectBbsState(tab.buf) === 'reading' && !this.isReadingAtEof(this.getScreenLines(tab.buf))) {
            try {
              const waitEof = this.waitForReadingEof(tab, 1500, generation, { requireUpdate: true });
              await send('$');
              await waitEof;
            } catch (_) {}
          }
        }
      }, { waitMs: 800 });
    } catch (err) {
      console.warn('[LiveChat] hydrate history error:', err);
    } finally {
      if (generation === this.sessionGeneration) {
        this.isCrawlingHistory = false;
        if (this.isOpen && !this.currentArticle && this.pushes.length === 0) {
          if (this.titleEl) {
            this.titleEl.textContent = this.targetTitle || '⚠️ 無法取得實況推文';
          }
        }
        this.updateLoadingStatus(false);
        if (this.isOpen && generation === this.sessionGeneration) {
          void this.maybeSyncWebHistory(generation);
        }
        if (this.isOpen && this.pollIntervalMs > 0 && generation === this.sessionGeneration) {
          this.startPolling(tab);
        }
      }
    }
  }

  prependHistoricalPushes(pushList) {
    if (!Array.isArray(pushList) || pushList.length === 0) return 0;

    const newEarlier = [];
    let updatedExisting = false;
    for (const p of pushList) {
      const res = this.upsertPushItem(p);
      if (res === 'added') {
        newEarlier.push(p);
      } else if (res === 'updated') {
        updatedExisting = true;
      }
    }
    if (newEarlier.length === 0) {
      if (updatedExisting) this.renderAllPushes(false);
      return 0;
    }

    this.pushes.unshift(...newEarlier);
    for (let i = 0; i < this.pushes.length; i++) {
      if (this.pushes[i].commentSeq == null) {
        this.pushes[i].floor = i + 1;
      }
    }

    const container = this.scrollContainer;
    if (this._didInitialScrollToBottom && !this._programmaticScrollToBottom) {
      this.syncAutoScrollFromContainer();
    }
    const wasAtBottom = this.autoScroll;
    const oldScrollHeight = container?.scrollHeight || 0;
    const oldScrollTop = container?.scrollTop || 0;

    if (this.streamEl && typeof this.streamEl.insertBefore === 'function' && typeof document?.createDocumentFragment === 'function') {
      const fragment = document.createDocumentFragment();
      for (const p of newEarlier) {
        if (!this.matchesFilter(p)) continue;
        const el = this.createPushElement(p, p.floor || 1);
        if (el) fragment.appendChild(el);
      }
      const anchorEl = this.streamEl.querySelector?.('.live-chat-history-bar')
        || this.streamEl.querySelector?.('.live-chat-welcome-card')
        || null;
      const insertRef = anchorEl ? anchorEl.nextSibling : this.streamEl.firstChild;
      this.streamEl.insertBefore(fragment, insertRef);
    } else {
      this.renderAllPushes(false);
    }

    if (container) {
      this._suppressLoadEarlier = true;
      if (wasAtBottom) {
        this.scrollToBottom();
        this.autoScroll = true;
      } else {
        const delta = container.scrollHeight - oldScrollHeight;
        container.scrollTop = oldScrollTop + Math.max(0, delta);
      }
      const release = setTimeout(() => {
        this._suppressLoadEarlier = false;
      }, 40);
      release?.unref?.();
    }

    this.updateStats();
    return newEarlier.length;
  }

  parseScreenLinesSafely(lines) {
    if (!Array.isArray(lines) || lines.length === 0) {
      return ArticleParser.parseLines(lines);
    }
    const range = this.extractPageLineRange(lines);
    const prog = this.extractPageProgress(lines);
    const definitelyMidArticle =
      (range && range.startNum > 1) || (prog && prog.curPage != null && prog.curPage > 1);
    return ArticleParser.parseLines(definitelyMidArticle ? ['', ...lines] : lines);
  }

  async crawlBackwardBatch(tab, session, generation, maxPages = 8, lease = null) {
    if (!this.isOpen || generation !== this.sessionGeneration || !tab?.buf || !session || !this.sendToTab) return false;
    if (!this.hasMoreHistory || !this.oldestCapturedLineNum || this.oldestCapturedLineNum <= 1) {
      this.hasMoreHistory = false;
      this.updateLoadingStatus(false);
      return false;
    }

    let entryState = this.detectBbsState(tab.buf);
    if (entryState !== 'reading' && entryState !== 'goto_prompt') return false;

    const verifyCurrentTarget = () => {
      if (this.detectBbsState(tab.buf) !== 'reading') return false;
      const lines = this.getScreenLines(tab.buf);
      const parsed = this.parseScreenLinesSafely(lines);
      const aidMeta = this.extractAidMetadata(lines);
      return this.matchesTargetArticle({
        ...parsed,
        board: parsed.board || this.getBoardFromScreen(lines, tab.buf) || aidMeta.board,
        aid: parsed.aid || aidMeta.aid,
      });
    };

    if (entryState === 'reading' && !verifyCurrentTarget()) return false;

    const batchLinesMap = new Map();
    const fallbackLines = [];
    let reachedTop = false;
    let minPageSeen = this.oldestCapturedPageNum || null;

    if (this.canUseGotoPrompt) {
      const targetLine = Math.max(1, this.oldestCapturedLineNum - 20);
      const beforeJumpRange = entryState === 'reading'
        ? this.extractPageLineRange(this.getScreenLines(tab.buf))
        : null;
      const beforeJumpStart = beforeJumpRange?.startNum ?? Infinity;

      let inGoto = entryState === 'goto_prompt';
      if (!inGoto) {
        const waitGoto = this.waitForBbsState(tab, 'goto_prompt', 2000, generation, { requireUpdate: true });
        await this._send(tab, ':', session, lease);
        inGoto = await waitGoto;
        if (!this.isOpen || generation !== this.sessionGeneration) return false;
      }

      if (!inGoto) {
        if (this.detectBbsState(tab.buf) === 'goto_prompt') {
          const waitCleared = this.waitForBbsState(tab, 'reading', 1200, generation, { requireUpdate: true });
          await this._send(tab, '\r', session, lease);
          await waitCleared;
        } else {
          this.gotoFailCount = (this.gotoFailCount || 0) + 1;
          if (this.gotoFailCount >= 5) {
            this.canUseGotoPrompt = false;
          }
        }
        return false;
      }

      const waitJumped = this.waitForScreenCondition(
        tab,
        (lines, s) => {
          if (s !== 'reading') return false;
          const nr = this.extractPageLineRange(lines);
          const np = this.extractPageProgress(lines);
          return Boolean(
            (nr && (nr.startNum <= targetLine + 35 || (Number.isFinite(beforeJumpStart) && nr.startNum < beforeJumpStart))) ||
            np.curPage === 1
          );
        },
        { timeoutMs: 2500, settleMs: 45, requireUpdate: true, generation }
      );
      await this._send(tab, `${targetLine}\r`, session, lease);
      const jumped = await waitJumped;
      if (!this.isOpen || generation !== this.sessionGeneration) return false;

      if (!jumped) {
        if (this.detectBbsState(tab.buf) === 'goto_prompt') {
          const waitCleared = this.waitForBbsState(tab, 'reading', 1200, generation, { requireUpdate: true });
          await this._send(tab, '\r', session, lease);
          await waitCleared;
        }
        this.gotoFailCount = (this.gotoFailCount || 0) + 1;
        if (this.gotoFailCount >= 5) {
          this.canUseGotoPrompt = false;
        }
        return false;
      }
      this.gotoFailCount = 0;
      if (!verifyCurrentTarget()) return false;
    } else if (entryState === 'goto_prompt') {
      const waitCleared = this.waitForBbsState(tab, 'reading', 1200, generation, { requireUpdate: true });
      await this._send(tab, '\r', session, lease);
      const cleared = await waitCleared;
      if (!cleared || !this.isOpen || generation !== this.sessionGeneration || !verifyCurrentTarget()) return false;
    }

    let curScreen = this.getScreenLines(tab.buf);
    let curRange = this.recordScreenLines(curScreen, batchLinesMap, fallbackLines);
    const startProg = this.extractPageProgress(curScreen);
    if (startProg.curPage && (!minPageSeen || startProg.curPage < minPageSeen)) {
      minPageSeen = startProg.curPage;
    }
    if (startProg.curPage === 1 || (curRange && curRange.startNum <= 1)) {
      reachedTop = true;
    }

    for (let step = 0; !reachedTop && step < maxPages && this.isOpen && generation === this.sessionGeneration; step++) {
      if (this.isSending) break;
      const curProg = this.extractPageProgress(curScreen);
      if (curProg.curPage === 1 || (curRange && curRange.startNum <= 1)) {
        reachedTop = true;
        minPageSeen = 1;
        break;
      }
      const prevStart = curRange?.startNum ?? null;
      const prevPage = curProg.curPage ?? null;
      const prevHash = curScreen.slice(0, Math.max(0, curScreen.length - 1)).join('\n');

      const waitMoved = this.waitForScreenCondition(
        tab,
        (lines, s) => {
          if (s !== 'reading') return true;
          const nr = this.extractPageLineRange(lines);
          const np = this.extractPageProgress(lines);
          const nh = lines.slice(0, Math.max(0, lines.length - 1)).join('\n');
          if (prevStart != null && nr && nr.startNum < prevStart) return true;
          if (prevPage != null && np.curPage && np.curPage < prevPage) return true;
          return nh !== prevHash && prevStart == null;
        },
        { timeoutMs: 1800, settleMs: 50, requireUpdate: true, generation }
      );
      await this._send(tab, '\x1b[5~', session, lease);
      const moved = await waitMoved;
      if (!moved || !this.isOpen || generation !== this.sessionGeneration) break;
      if (!verifyCurrentTarget()) break;

      curScreen = this.getScreenLines(tab.buf);
      curRange = this.recordScreenLines(curScreen, batchLinesMap, fallbackLines);
      const stepProg = this.extractPageProgress(curScreen);
      if (stepProg.curPage && (!minPageSeen || stepProg.curPage < minPageSeen)) {
        minPageSeen = stepProg.curPage;
      }
      if (stepProg.curPage === 1 || (curRange && curRange.startNum <= 1)) {
        reachedTop = true;
      }
    }

    if (this.isOpen && generation === this.sessionGeneration && verifyCurrentTarget() && !this.isReadingAtEof(this.getScreenLines(tab.buf))) {
      const waitEof = this.waitForReadingEof(tab, 2000, generation, { requireUpdate: true });
      await this._send(tab, '$', session, lease);
      await waitEof;
    }

    if (!this.isOpen || generation !== this.sessionGeneration) return false;

    const sortedKeys = batchLinesMap.size > 0
      ? Array.from(batchLinesMap.keys()).sort((a, b) => a - b)
      : [];
    const batchLines = sortedKeys.length > 0
      ? sortedKeys.map((k) => batchLinesMap.get(k))
      : fallbackLines;

    if (batchLines.length > 0) {
      const startsAfterHeader = sortedKeys.length > 0 && sortedKeys[0] > 1;
      const parsed = ArticleParser.parseLines(startsAfterHeader ? ['', ...batchLines] : batchLines);
      if (startsAfterHeader || this.matchesTargetArticle(parsed)) {
        if (sortedKeys.length > 0) {
          this.oldestCapturedLineNum = Math.min(this.oldestCapturedLineNum ?? Infinity, sortedKeys[0]);
        }
        this.oldestCapturedPageNum = minPageSeen;
        if (reachedTop || (sortedKeys.length > 0 && sortedKeys[0] <= 1) || minPageSeen === 1) {
          this.hasMoreHistory = false;
        }
        this.prependHistoricalPushes(parsed.pushList || []);
        this.updateLoadingStatus(false);
        return true;
      }
    }
    return false;
  }

  async loadEarlierPushes(tab = this.tab) {
    if (!this.isOpen || this.isSending || this.isCrawlingHistory || !this.hasMoreHistory) return;
    const gen = this.sessionGeneration;

    if (this.dbArticleKey && this.dbOldestLoadedSeq != null && this.dbOldestLoadedSeq > 1) {
      this.isCrawlingHistory = true;
      try {
        const res = await this.historyStore.getWindowBefore(this.dbArticleKey, this.dbOldestLoadedSeq, this.historyPageSize);
        if (this.isOpen && gen === this.sessionGeneration) {
          this.dbOldestLoadedSeq = res.oldestSeq ?? 1;
          this.hasMoreHistory = Boolean(res.hasMore && this.dbOldestLoadedSeq > 1);
          this.prependHistoricalPushes(res.pushes);
          this.updateHistoryBar();
        }
      } catch (err) {
        console.warn('[LiveChat] DB loadEarlierPushes error:', err);
      } finally {
        if (gen === this.sessionGeneration) {
          this.isCrawlingHistory = false;
        }
      }
      return;
    }

    if (!tab || !tab.isConnected || this.isPolling) return;
    this.isCrawlingHistory = true;

    try {
      if (!this.sendToTab || !this.getConnectionSession) return;
      await this.withInputLease(tab, async (lease) => {
        if (!this.isOpen || gen !== this.sessionGeneration) return;
        const session = await this.getConnectionSession(tab.id);
        if (!session || !this.isOpen || gen !== this.sessionGeneration) return;
        await this.crawlBackwardBatch(tab, session, gen, 6, lease);
      });
    } catch (err) {
      console.warn('[LiveChat] loadEarlierPushes error:', err);
    } finally {
      if (gen === this.sessionGeneration) {
        this.isCrawlingHistory = false;
        this.updateHistoryBar();
      }
    }
  }

  waitForScreenCondition(tab, predicate, { timeoutMs = 2000, settleMs = 45, requireUpdate = false, generation = this.sessionGeneration } = {}) {
    return new Promise((resolve) => {
      if (!tab?.buf) {
        resolve(false);
        return;
      }

      let resolved = false;
      let sawUpdate = false;
      let settleTimer = null;
      const orig = tab.buf.onUpdate;

      const finish = (result) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(maxTimer);
        if (settleTimer) clearTimeout(settleTimer);
        if (tab?.buf) tab.buf.onUpdate = orig;
        resolve(result);
      };

      const maxTimer = setTimeout(() => finish(false), timeoutMs);
      maxTimer?.unref?.();

      const evaluate = () => {
        if (resolved) return;
        if (!this.isOpen || generation !== this.sessionGeneration) {
          finish(false);
          return;
        }
        if (requireUpdate && !sawUpdate) return;

        const lines = this.getScreenLines(tab.buf);
        const state = this.detectBbsState(tab.buf);
        if (predicate(lines, state)) {
          if (settleMs <= 0) {
            finish(true);
            return;
          }
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            if (resolved) return;
            if (!this.isOpen || generation !== this.sessionGeneration) {
              finish(false);
              return;
            }
            const stableLines = this.getScreenLines(tab.buf);
            const stableState = this.detectBbsState(tab.buf);
            if (predicate(stableLines, stableState)) {
              finish(true);
            }
          }, settleMs);
          settleTimer?.unref?.();
        } else if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
      };

      tab.buf.onUpdate = () => {
        if (orig) orig();
        sawUpdate = true;
        evaluate();
      };

      if (!requireUpdate) {
        evaluate();
      }
    });
  }

  waitForBbsState(tab, targetState, maxWaitMs = 1500, generation = this.sessionGeneration, extraOpts = {}) {
    return this.waitForScreenCondition(tab, (_lines, state) => state === targetState, {
      timeoutMs: maxWaitMs,
      settleMs: 45,
      generation,
      ...extraOpts,
    });
  }

  waitForArticleList(tab, maxWaitMs = 1500, generation = this.sessionGeneration, extraOpts = {}) {
    return this.waitForBbsState(tab, 'article_list', maxWaitMs, generation, extraOpts);
  }

  waitForReadingEof(tab, maxWaitMs = 2500, generation = this.sessionGeneration, extraOpts = {}) {
    return this.waitForScreenCondition(
      tab,
      (lines, state) => state === 'reading' && this.isReadingAtEof(lines),
      {
        timeoutMs: maxWaitMs,
        settleMs: 55,
        generation,
        ...extraOpts,
      }
    );
  }

  async captureAidFromArticleList(tab, session, generation = this.sessionGeneration, lease = null) {
    const existing = this.getTargetAidClean();
    if (existing) return existing;
    if (!this.isOpen || generation !== this.sessionGeneration || !tab?.buf || !session || !this.sendToTab) return null;
    if (this.detectBbsState(tab.buf) !== 'article_list') return null;

    const listLines = this.getScreenLines(tab.buf);
    const listBoard = this.getBoardFromScreen(listLines, tab.buf);
    const cursor = this.parseArticleListCursor(listLines, tab.buf);
    if (this.hasLockedArticleIdentity()) {
      const cursorMatches = Boolean(cursor) && this.matchesTargetArticle({
        board: listBoard,
        author: cursor.author,
        title: cursor.title,
      }, { requireEvidence: true, requireBoard: true });
      if (!cursorMatches) {
        return null;
      }
    } else if (cursor) {
      this.lockArticleIdentity({
        board: listBoard,
        author: cursor.author,
        title: cursor.title,
      });
    }

    const waitAidBox = this.waitForScreenCondition(
      tab,
      (lines) => Boolean(this.extractAidMetadata(lines).aid),
      { timeoutMs: 1500, settleMs: 35, requireUpdate: true, generation }
    );
    await this._send(tab, 'Q', session, lease);
    const gotAidBox = await waitAidBox;
    if (!this.isOpen || generation !== this.sessionGeneration) return null;

    const qLines = this.getScreenLines(tab.buf);
    const qMeta = this.extractAidMetadata(qLines);
    const popupVisible = Boolean(qMeta.aid) || this.detectBbsState(tab.buf) === 'waiting_enter';
    const qMatches = this.matchesTargetArticle(qMeta, { requireBoard: true });
    if ((gotAidBox || qMeta.aid) && qMeta.aid && qMatches) {
      this.lockArticleIdentity(qMeta);
    }

    // Only send Space to dismiss when the 'Q' popup is actually visible (never Space on raw article_list)
    if (popupVisible) {
      const waitDismiss = this.waitForScreenCondition(
        tab,
        (lines, s) => s === 'article_list' && !this.extractAidMetadata(lines).aid,
        { timeoutMs: 1200, settleMs: 35, requireUpdate: true, generation }
      );
      await this._send(tab, ' ', session, lease);
      await waitDismiss;
    }

    return this.getTargetAidClean();
  }

  async jumpToTargetAidInList(tab, session, generation = this.sessionGeneration, lease = null) {
    if (!this.isOpen || generation !== this.sessionGeneration || !tab?.buf || !session || !this.sendToTab) return false;
    const cleanAid = this.getTargetAidClean();
    if (!cleanAid) {
      return false;
    }
    if (this.detectBbsState(tab.buf) !== 'article_list') {
      return false;
    }

    const currentBoard = this.getBoardFromScreen(this.getScreenLines(tab.buf), tab.buf);
    if (this.targetBoard && this.targetBoard !== 'BBS') {
      if (!currentBoard || currentBoard.toLowerCase() !== this.targetBoard.toLowerCase()) {
        return false;
      }
    }

    const waitAidPrompt = this.waitForBbsState(tab, 'aid_input', 1500, generation, { requireUpdate: true });
    await this._send(tab, '#', session, lease);
    const inAidPrompt = await waitAidPrompt;
    if (!inAidPrompt || !this.isOpen || generation !== this.sessionGeneration) {
      return false;
    }

    const waitBackToList = this.waitForScreenCondition(
      tab,
      (lines, s) => {
        if (s !== 'article_list') return false;
        const boardAfter = this.getBoardFromScreen(lines, tab.buf);
        const cursor = this.parseArticleListCursor(lines, tab.buf);
        if (!cursor) return false;
        return this.matchesTargetArticle({
          board: boardAfter,
          author: cursor.author,
          title: cursor.title,
        }, { requireEvidence: true, requireBoard: true });
      },
      { timeoutMs: 2500, settleMs: 45, requireUpdate: true, generation }
    );
    await this._send(tab, `${cleanAid}\r`, session, lease);
    const backToList = await waitBackToList;
    return Boolean(backToList && this.isOpen && generation === this.sessionGeneration);
  }

  async enterTargetArticleFromList(
    tab,
    session,
    generation = this.sessionGeneration,
    { abortIfBusy = false, eofTimeoutMs = 2500, requireEof = true, jumpToEof = true, lease = null } = {}
  ) {
    const isAborted = () => !this.isOpen
      || generation !== this.sessionGeneration
      || (abortIfBusy && (this.isSending || this.isCrawlingHistory));

    if (!this.getTargetAidClean()) {
      await this.captureAidFromArticleList(tab, session, generation, lease);
      if (isAborted()) return false;
    }

    const cleanAid = this.getTargetAidClean();
    if (cleanAid) {
      // Whenever AID is locked, ALWAYS locate and verify via '#<AID>' before entering.
      const jumped = await this.jumpToTargetAidInList(tab, session, generation, lease);
      if (!jumped || isAborted()) return false;
    } else {
      const listLines = this.getScreenLines(tab.buf);
      const listBoard = this.getBoardFromScreen(listLines, tab.buf);
      const cursor = this.parseArticleListCursor(listLines, tab.buf);
      const cursorOk = cursor
        ? this.matchesTargetArticle({
            board: listBoard,
            author: cursor.author,
            title: cursor.title,
          }, { requireEvidence: true, requireBoard: true })
        : (!this.hasLockedArticleIdentity() && this.matchesTargetArticle({ board: listBoard }, { requireBoard: true }));
      if (!cursorOk) {
        return false;
      }
    }

    const waitEntered = this.waitForScreenCondition(
      tab,
      (_l, s) => s === 'reading' || s === 'resume_prompt' || s === 'live_prompt',
      { timeoutMs: 2500, settleMs: 45, requireUpdate: true, generation }
    );
    await this._send(tab, '\r', session, lease);
    const entered = await waitEntered;
    if (!entered || isAborted()) {
      return false;
    }

    let curEnterState = this.detectBbsState(tab.buf);
    while (curEnterState === 'resume_prompt' || curEnterState === 'live_prompt') {
      const waitResumed = this.waitForScreenCondition(
        tab,
        (_l, s) => s === 'reading' || s === 'resume_prompt' || s === 'live_prompt',
        { timeoutMs: 2000, settleMs: 45, requireUpdate: true, generation }
      );
      await this._send(tab, 'n\r', session, lease);
      const resumed = await waitResumed;
      if (!resumed || isAborted()) return false;
      curEnterState = this.detectBbsState(tab.buf);
    }

    if (this.detectBbsState(tab.buf) !== 'reading') {
      return false;
    }

    // Always verify Page 1 header/AID before accepting the opened screen (board verified on article_list and checked whenever header includes it)
    const entryLines = this.getScreenLines(tab.buf);
    const entryMeta = ArticleParser.parseLines(entryLines);
    const entryAid = this.extractAidMetadata(entryLines);
    const entryOk = this.matchesTargetArticle({
      ...entryMeta,
      board: entryMeta.board || this.getBoardFromScreen(entryLines, tab.buf) || entryAid.board,
      aid: entryMeta.aid || entryAid.aid,
    }, { requireEvidence: true });
    if (!entryOk) {
      return false;
    }

    if (jumpToEof && !this.isReadingAtEof(entryLines)) {
      const waitEof = this.waitForReadingEof(tab, eofTimeoutMs, generation, { requireUpdate: true });
      await this._send(tab, '$', session, lease);
      const atEof = await waitEof;
      if (isAborted()) return false;
      if (requireEof && !atEof) return false;
    }

    return !isAborted() && this.detectBbsState(tab.buf) === 'reading';
  }

  async ensureInTargetArticle(tab, session, generation = this.sessionGeneration, lease = null) {
    if (!tab || !tab.buf) return false;
    let state = this.detectBbsState(tab.buf);
    if ((state === 'goto_prompt' || state === 'aid_input') && session && this.sendToTab) {
      const targetAfter = state === 'aid_input' ? 'article_list' : 'reading';
      const waitCleared = this.waitForBbsState(tab, targetAfter, 1200, generation, { requireUpdate: true });
      await this._send(tab, '\r', session, lease);
      await waitCleared;
      state = this.detectBbsState(tab.buf);
    }
    if (state === 'reading') {
      const lines = this.getScreenLines(tab.buf);
      const parsed = this.parseScreenLinesSafely(lines);
      const aidMeta = this.extractAidMetadata(lines);
      return this.matchesTargetArticle({
        ...parsed,
        board: parsed.board || this.getBoardFromScreen(lines, tab.buf) || aidMeta.board,
        aid: parsed.aid || aidMeta.aid,
      });
    }

    if (!session || !this.sendToTab) return false;

    if (state === 'article_list') {
      return this.enterTargetArticleFromList(tab, session, generation, {
        abortIfBusy: false,
        eofTimeoutMs: 2000,
        requireEof: false,
        lease,
      });
    }
    return false;
  }

  async pollLatest(tab = this.tab) {
    if (!this.isOpen || !tab || !tab.isConnected || this.isSending || this.isPolling || this.isCrawlingHistory) return;
    const gen = this.sessionGeneration;
    const pollStartedAt = Date.now();
    this.isPolling = true;

    try {
      await this.withInputLease(tab, async (lease) => {
        if (!this.isOpen || gen !== this.sessionGeneration || this.isSending || this.isCrawlingHistory) return;
        if (!this.sendToTab || !this.getConnectionSession) return;
        const session = await this.getConnectionSession(tab.id);
        if (!session || !this.isOpen || gen !== this.sessionGeneration || this.isSending || this.isCrawlingHistory) return;

        let state = this.detectBbsState(tab.buf);

        // Step 0: Recover if a previous ':' goto-line or '#' AID prompt arrived late or stayed open
        if (state === 'goto_prompt' || state === 'aid_input') {
          const targetAfter = state === 'aid_input' ? 'article_list' : 'reading';
          const waitCleared = this.waitForBbsState(tab, targetAfter, 1200, gen, { requireUpdate: true });
          await this._send(tab, '\r', session, lease);
          const cleared = await waitCleared;
          if (!cleared || !this.isOpen || gen !== this.sessionGeneration || this.isSending || this.isCrawlingHistory) {
            return;
          }
          state = this.detectBbsState(tab.buf);
        }

        // Step 1: If inside reading, verify we are in our locked article before exiting with 'q'
        if (state === 'reading') {
          const preLines = this.getScreenLines(tab.buf);
          const preMeta = this.parseScreenLinesSafely(preLines);
          const preAid = this.extractAidMetadata(preLines);
          const preOk = this.matchesTargetArticle({
            ...preMeta,
            board: preMeta.board || this.getBoardFromScreen(preLines, tab.buf) || preAid.board,
            aid: preMeta.aid || preAid.aid,
          });
          if (!preOk) {
            return;
          }

          const waitList = this.waitForBbsState(tab, 'article_list', 1500, gen, { requireUpdate: true });
          await this._send(tab, 'q', session, lease);
          const inList = await waitList;
          if (!inList || !this.isOpen || gen !== this.sessionGeneration || this.isSending || this.isCrawlingHistory) {
            return;
          }
          state = this.detectBbsState(tab.buf);
        }

        // Only proceed to re-enter if STRICTLY confirmed on article_list
        if (state !== 'article_list') {
          return;
        }

        // Step 2-4: Verify board/cursor (or locate via #AID), re-enter on Page 1, and jump to EOF
        const enteredAtEof = await this.enterTargetArticleFromList(tab, session, gen, {
          abortIfBusy: true,
          eofTimeoutMs: 2500,
          requireEof: true,
          lease,
        });
        if (!enteredAtEof) {
          return;
        }

        const screenLines = this.getScreenLines(tab.buf);
        const parsed = this.parseScreenLinesSafely(screenLines);
        const eofAid = this.extractAidMetadata(screenLines);
        const candidateMeta = {
          ...parsed,
          board: parsed.board || this.getBoardFromScreen(screenLines, tab.buf) || eofAid.board,
          aid: parsed.aid || eofAid.aid || (parsed.articleId ? filenameToAid(parsed.articleId) : null),
        };

        // Step 5: Final cross-article check before scraping any pushes
        if (!this.matchesTargetArticle(candidateMeta)) {
          return;
        }
        this.lockArticleIdentity(candidateMeta);

        if (parsed.pushList && parsed.pushList.length > 0) {
          // Catch gap if massive burst arrived since previous EOF page.
          // Use KEY_PGUP ('\x1b[5~'), NEVER 'b' ('b' = previous article on PTT!).
          if (this.pushes.length > 0 && !this.seenSignatures.has(this.makeSignature(parsed.pushList[0]))) {
            const eofRange = this.extractPageLineRange(screenLines);
            const eofProg = this.extractPageProgress(screenLines);
            if (eofProg.curPage !== 1) {
              const waitMovedUp = this.waitForScreenCondition(
                tab,
                (lines, s) => {
                  if (s !== 'reading') return true;
                  const nr = this.extractPageLineRange(lines);
                  const np = this.extractPageProgress(lines);
                  if (eofRange && nr && nr.startNum < eofRange.startNum) return true;
                  return Boolean(eofProg.curPage && np.curPage && np.curPage < eofProg.curPage);
                },
                { timeoutMs: 1500, settleMs: 45, requireUpdate: true, generation: gen }
              );
              await this._send(tab, '\x1b[5~', session, lease);
              const movedUp = await waitMovedUp;
              if (!this.isOpen || gen !== this.sessionGeneration || this.detectBbsState(tab.buf) !== 'reading') {
                return;
              }
              const upLines = this.getScreenLines(tab.buf);
              const upParsed = this.parseScreenLinesSafely(upLines);
              const upAid = this.extractAidMetadata(upLines);
              const upOk = this.matchesTargetArticle({
                ...upParsed,
                aid: upParsed.aid || upAid.aid,
                board: upParsed.board || this.getBoardFromScreen(upLines, tab.buf) || upAid.board,
              });
              if (!upOk) {
                return;
              }
              let gapAddedCount = 0;
              const gapAdded = [];
              let needsRerender = false;
              if (movedUp && upParsed.pushList) {
                this.syncAutoScrollFromContainer();
                for (const p of upParsed.pushList) {
                  const res = this.upsertPushItem(p);
                  if (res === 'added') {
                    if (p.commentSeq == null) p.floor = this.pushes.length + 1;
                    this.pushes.push(p);
                    gapAdded.push(p);
                    if (!this.dbFilterResults) this.appendPushElement(p);
                    gapAddedCount++;
                  } else if (res === 'updated') {
                    gapAdded.push(p);
                    needsRerender = true;
                  }
                }
                if (this.dbArticleKey && gapAdded.length > 0) {
                  void this.historyStore.appendPushes(this.dbArticleKey, gapAdded).then((r) => {
                    if (r && gen === this.sessionGeneration && this.isOpen) {
                      this.dbTotalCount = r.totalCount;
                      this.updateStats();
                      this.updateHistoryBar();
                    }
                  }).catch(() => {});
                }
                if (needsRerender && !this.dbFilterResults) {
                  this.renderAllPushes(this.autoScroll);
                }
                if (gapAddedCount > 0) {
                  this.trimRenderedWindowIfNeeded();
                  this.updateStats();
                  if (this.autoScroll) {
                    this.scrollToBottom();
                  } else {
                    this.unreadCount += gapAddedCount;
                    this.updateUnreadPill();
                  }
                }
              }
              if (this.isOpen && gen === this.sessionGeneration && this.detectBbsState(tab.buf) === 'reading' && !this.isReadingAtEof(upLines)) {
                const waitEof = this.waitForReadingEof(tab, 1500, gen, { requireUpdate: true });
                await this._send(tab, '$', session, lease);
                await waitEof;
              }
            }
          }

          if (!this.isOpen || gen !== this.sessionGeneration) return;

          this.syncAutoScrollFromContainer();
          const newlyAdded = [];
          let addedCount = 0;
          let updatedExisting = false;
          for (const p of parsed.pushList) {
            const res = this.upsertPushItem(p);
            if (res === 'added') {
              if (p.commentSeq == null) p.floor = this.pushes.length + 1;
              this.pushes.push(p);
              newlyAdded.push(p);
              if (!this.dbFilterResults) this.appendPushElement(p);
              addedCount++;
            } else if (res === 'updated') {
              newlyAdded.push(p);
              updatedExisting = true;
            }
          }

          if (this.dbArticleKey && newlyAdded.length > 0) {
            void this.historyStore.appendPushes(this.dbArticleKey, newlyAdded).then((r) => {
              if (r && gen === this.sessionGeneration && this.isOpen) {
                this.dbTotalCount = r.totalCount;
                this.updateStats();
                this.updateHistoryBar();
                if (this.filterUser || this.filterType !== 'all') {
                  void this.refreshFilteredViewFromStore();
                }
              }
            }).catch(() => {});
          }

          if (updatedExisting && !this.dbFilterResults) {
            this.renderAllPushes(this.autoScroll);
            this.updateStats();
          } else if (addedCount > 0) {
            this.trimRenderedWindowIfNeeded();
            this.updateStats();
            if (this.autoScroll) {
              this.scrollToBottom();
            } else {
              this.unreadCount += addedCount;
              this.updateUnreadPill();
            }
          }
        }

        // Automatically backfill older history with a bounded cap unless full backfill is explicitly requested.
        if (
          this.isOpen &&
          gen === this.sessionGeneration &&
          this.hasMoreHistory &&
          this.canUseGotoPrompt &&
          !this.dbArticleKey &&
          !this.isWebSyncingHistory &&
          (this.fullBackfillRequested || this.pushes.length < this.autoBackfillMaxPushes) &&
          this.oldestCapturedLineNum > 1 &&
          !this.isSending &&
          !this.isCrawlingHistory &&
          this.detectBbsState(tab.buf) === 'reading'
        ) {
          await this.crawlBackwardBatch(tab, session, gen, 8, lease);
        }
      });
    } catch (err) {
      // Background poll failure should stay silent without interrupting user
      console.warn('[LiveChat] Poll error:', err);
    } finally {
      this.isPolling = false;
      if (this.isOpen && this.pollIntervalMs > 0 && !this.isCrawlingHistory) {
        const elapsed = Date.now() - pollStartedAt;
        const nextDelay = Math.max(200, this.pollIntervalMs - elapsed);
        this.scheduleNextPoll(nextDelay, tab);
      }
    }
  }

  updateUnreadPill() {
    if (!this.unreadPill) return;
    if (this.unreadCount > 0 && !this.autoScroll) {
      this.unreadPill.textContent = `↓ 有 ${this.unreadCount} 則新推文 (點擊滾動至最新)`;
      this.unreadPill.classList.remove('hidden');
    } else {
      this.unreadPill.classList.add('hidden');
    }
  }

  isScrollContainerAtBottom(threshold = 8) {
    const c = this.scrollContainer;
    if (!c) return true;
    const scrollHeight = Number(c.scrollHeight) || 0;
    const clientHeight = Number(c.clientHeight) || 0;
    const scrollTop = Number(c.scrollTop) || 0;
    if (scrollHeight <= clientHeight) return true;
    return (scrollHeight - scrollTop - clientHeight) <= threshold;
  }

  _recordBottomScrollTop() {
    if (!this.scrollContainer) return;
    const scrollHeight = Number(this.scrollContainer.scrollHeight) || 0;
    const clientHeight = Number(this.scrollContainer.clientHeight) || 0;
    this._lastBottomScrollTop = Math.max(0, scrollHeight - clientHeight);
  }

  syncAutoScrollFromContainer() {
    if (!this.scrollContainer || !this._didInitialScrollToBottom || this._programmaticScrollToBottom) {
      return;
    }
    const atBottom = this.isScrollContainerAtBottom();
    if (atBottom) {
      this.autoScroll = true;
      this._recordBottomScrollTop();
      if (this.unreadCount > 0) {
        this.unreadCount = 0;
        this.updateUnreadPill();
      }
      return;
    }
    const currentTop = Number(this.scrollContainer.scrollTop) || 0;
    if (currentTop < this._lastBottomScrollTop - 8) {
      this.autoScroll = false;
    }
  }

  scrollToBottom(smooth = false) {
    if (!this.scrollContainer) return;
    this._didInitialScrollToBottom = true;
    const scrollHeight = Number(this.scrollContainer.scrollHeight) || 0;
    this._recordBottomScrollTop();
    if (typeof this.scrollContainer.scrollTo === 'function') {
      this.scrollContainer.scrollTo({
        top: scrollHeight,
        behavior: smooth ? 'smooth' : 'auto',
      });
    }
    if (!smooth) {
      this.scrollContainer.scrollTop = scrollHeight;
    }
  }

  renderAllPushes(anchorBottom = true) {
    if (!this.streamEl) return;
    const container = this.scrollContainer;
    const prevScrollTop = (!this.autoScroll && container) ? (Number(container.scrollTop) || 0) : null;

    const fragment = (typeof document !== 'undefined' && document.createDocumentFragment)
      ? document.createDocumentFragment()
      : null;

    if (!fragment) {
      this.streamEl.innerHTML = '';
    }

    const welcomeEl = document.createElement('div');
    welcomeEl.className = 'live-chat-welcome-card';
    welcomeEl.innerHTML = `
      <div class="welcome-icon">📺</div>
      <div class="welcome-title">PTT 實況推文聊天室模式</div>
      <div class="welcome-desc">${this.escapeHtml(this.currentArticle?.title || this.targetTitle || '實況串流監聽中')}</div>
    `;
    const historyBar = this.buildHistoryBarElement();
    if (fragment) {
      fragment.appendChild(welcomeEl);
      if (historyBar) fragment.appendChild(historyBar);
    } else {
      this.streamEl.appendChild(welcomeEl);
      if (historyBar) this.streamEl.appendChild(historyBar);
    }

    const sourceList = this.dbFilterResults || this.pushes;
    let visibleIndex = 1;
    for (const p of sourceList) {
      if (!this.dbFilterResults && !this.matchesFilter(p)) continue;
      const el = this.createPushElement(p, visibleIndex++);
      if (el) {
        if (fragment) fragment.appendChild(el);
        else this.streamEl.appendChild(el);
      }
    }

    if (fragment) {
      this.streamEl.innerHTML = '';
      this.streamEl.appendChild(fragment);
    }

    if (anchorBottom && this.autoScroll && container) {
      this.scrollToBottom();
    } else if (!this.autoScroll && container && prevScrollTop !== null) {
      const maxTop = Math.max(0, (Number(container.scrollHeight) || 0) - (Number(container.clientHeight) || 0));
      container.scrollTop = Math.min(prevScrollTop, maxTop);
    }
  }

  appendPushElement(p, isOptimistic = false) {
    if (!this.streamEl) return;
    if (!this.matchesFilter(p)) return;

    const el = this.createPushElement(p, this.pushes.length, isOptimistic);
    if (el) {
      this.streamEl.appendChild(el);
      // Fade in animation
      el.classList.add('animate-in');
    }
  }

  matchesFilter(p) {
    if (this.filterType === 'push' && p.tag !== '推') return false;
    if (this.filterType === 'boo' && p.tag !== '噓') return false;
    if (this.filterType === 'arrow' && p.tag !== '→' && p.tag !== '留言') return false;
    if (this.filterUser && p.user?.toLowerCase() !== this.filterUser.toLowerCase()) return false;
    return true;
  }

  createPushElement(p, index, isOptimistic = false) {
    const user = p.user || '';
    const content = p.content || '';
    const tag = p.tag || '→';
    const tagTypeClass = tag === '推' ? 'push' : tag === '噓' ? 'boo' : tag === '留言' ? 'comment' : 'arrow';

    // Blacklist check
    const isUserBlacklisted = typeof blacklistManager?.isBlacklisted === 'function' ? blacklistManager.isBlacklisted(user) : false;
    const matchedKeyword = typeof blacklistManager?.isKeywordBlacklisted === 'function' ? blacklistManager.isKeywordBlacklisted(content) : null;
    const isBlacklisted = isUserBlacklisted || Boolean(matchedKeyword);
    const mode = typeof blacklistManager?.getMode === 'function' ? blacklistManager.getMode() : 'dim';
    const reason = isUserBlacklisted ? `黑名單用戶 ${user}` : `命中關鍵字「${matchedKeyword}」`;

    const isRevealed = this.revealedBlacklistFloors.has(index);

    if (isBlacklisted && mode === 'hide' && !isRevealed && !isOptimistic) {
      return null;
    }

    const row = document.createElement('div');
    row.className = `live-chat-msg tag-${tagTypeClass}${p.isDeleted ? ' is-deleted' : ''}`;
    const msgKey = this.makeSignature(p);
    if (row.dataset) row.dataset.msgKey = msgKey;
    if (isOptimistic || p.isMine) row.classList.add('is-mine');
    if (isBlacklisted) {
      if (mode === 'dim') row.classList.add('blacklisted-dim');
      else if (mode === 'mask' && !isRevealed) row.classList.add('blacklisted-mask');
    }

    if (isBlacklisted && mode === 'mask' && !isRevealed && !isOptimistic) {
      row.innerHTML = `
        <div class="live-msg-mask-content">
          <span class="mask-icon">🛡️</span>
          <span class="mask-text">此留言依黑名單規則隱藏 (${this.escapeHtml(reason)})</span>
          <button type="button" class="btn-reveal-msg">顯示</button>
        </div>
      `;
      row.querySelector('.btn-reveal-msg')?.addEventListener('click', () => {
        this.revealedBlacklistFloors.add(index);
        this.renderAllPushes();
      });
      return row;
    }

    // Determine OP badge
    const opUser = (this.currentArticle?.author || '').split(' ')?.[0]?.trim();
    const isOp = opUser && user.toLowerCase() === opUser.toLowerCase();

    // Determine User Tag
    const tagInfo = userTagsManager?.getTag?.(user);

    let tagHtml = '';
    if (tagInfo && tagInfo.tag) {
      const colorScheme = TAG_COLORS?.[tagInfo.color] || { text: '#60a5fa', bg: 'rgba(59, 130, 246, 0.18)', border: '#388bfd' };
      tagHtml = `<span class="live-user-tag" data-user="${this.escapeHtml(user)}" style="background:${this.escapeHtml(colorScheme.bg)}; color:${this.escapeHtml(colorScheme.text)}; border-color:${this.escapeHtml(colorScheme.border)};">🏷️ ${this.escapeHtml(tagInfo.tag)}</span>`;
    }

    const opBadgeHtml = isOp ? `<span class="live-op-badge" title="本文章原PO">原PO</span>` : '';
    const nameTitleAttr = tagInfo ? '' : ' title="點擊開啟操作選單"';

    // Autolink URLs in content
    const linkedContent = this.autolinkContent(content);

    const floorBadgeHtml = p.commentSeq != null
      ? `<span class="live-floor-badge">#${p.isEdited ? '~' : ''}${this.escapeHtml(String(p.commentSeq))}</span>`
      : '';

    row.innerHTML = `
      <div class="live-msg-header">
        <span class="live-tag-badge ${tagTypeClass}">${this.escapeHtml(tag)}</span>
        ${floorBadgeHtml}
        <span class="live-user-name" data-user="${this.escapeHtml(user)}"${nameTitleAttr}>${this.escapeHtml(user)}</span>
        ${opBadgeHtml}
        ${tagHtml}
        <span class="live-msg-time">${this.escapeHtml(p.time || '')}</span>
      </div>
      <div class="live-msg-content">${linkedContent}</div>
    `;

    // Click author to show quick actions menu
    row.querySelector('.live-user-name')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.showUserMenu(e, user);
    });

    if (this.expandedInlineImages?.size > 0 && msgKey) {
      for (const entry of this.expandedInlineImages.values()) {
        if (entry.msgKey === msgKey) {
          row.appendChild(this.createInlineImageElement(entry.imageUrl, entry.rawUrl, entry.msgKey));
        }
      }
    }

    return row;
  }

  createInlineImageElement(imageUrl, rawUrl, msgKey = '') {
    const wrap = document.createElement('div');
    wrap.className = 'live-inline-img-wrap';
    wrap.setAttribute?.('data-img-url', imageUrl);
    wrap.setAttribute?.('data-raw-url', rawUrl || imageUrl);
    if (wrap.dataset) {
      wrap.dataset.imgUrl = imageUrl;
      wrap.dataset.rawUrl = rawUrl || imageUrl;
    }

    const img = document.createElement('img');
    img.className = 'live-inline-img';
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    img.alt = '留言圖片';
    img.src = imageUrl;
    img.addEventListener('click', (e) => {
      e?.stopPropagation?.();
      wrap.classList?.toggle?.('is-expanded');
    });
    img.onload = () => {
      if (this.autoScroll && this.streamEl) {
        this.streamEl.scrollTop = this.streamEl.scrollHeight;
      }
    };
    img.onerror = () => {
      if (img.dataset && !img.dataset.proxyTried) {
        img.dataset.proxyTried = 'true';
        img.src = getProxiedImageUrl(imageUrl);
      } else {
        wrap.classList?.add?.('is-broken');
      }
    };

    const errorSpan = document.createElement('span');
    errorSpan.className = 'live-inline-img-error';
    errorSpan.textContent = '圖片載入失敗，可點右側在瀏覽器開啟';

    const actions = document.createElement('div');
    actions.className = 'live-inline-img-actions';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'live-inline-img-btn live-inline-img-close';
    closeBtn.textContent = '▲ 收合';
    closeBtn.addEventListener('click', (e) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
      if (msgKey) this.expandedInlineImages?.delete?.(`${msgKey}|${imageUrl}`);
      if (typeof wrap.remove === 'function') {
        wrap.remove();
      } else {
        wrap.parentElement?.removeChild?.(wrap);
      }
    });

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'live-inline-img-btn live-inline-img-open';
    openBtn.textContent = '↗ 瀏覽器';
    openBtn.addEventListener('click', (e) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
      openExternalUrl(rawUrl || imageUrl).catch(console.error);
    });

    actions.appendChild(closeBtn);
    actions.appendChild(openBtn);
    wrap.appendChild(img);
    wrap.appendChild(errorSpan);
    wrap.appendChild(actions);
    return wrap;
  }

  toggleInlineImage(imgLink) {
    if (!imgLink) return null;
    const rawUrl = this._getAttr(imgLink, 'imgUrl', 'data-img-url') || imgLink.href || '';
    const normalized = normalizeImageUrl(rawUrl);
    let imageUrl;
    try {
      const parsed = new URL(normalized);
      if (!['http:', 'https:'].includes(parsed.protocol)) return null;
      imageUrl = parsed.href;
    } catch {
      return null;
    }

    const row = this._findAncestorByClass(imgLink, 'live-chat-msg') || imgLink.parentElement;
    if (!row) return null;
    const msgKey = row.dataset?.msgKey || '';
    const entryKey = `${msgKey}|${imageUrl}`;

    const children = Array.from(row.children || []);
    const existing = children.find((child) => {
      if (!child?.classList?.contains?.('live-inline-img-wrap')) return false;
      const childUrl = this._getAttr(child, 'imgUrl', 'data-img-url');
      return childUrl === imageUrl;
    });

    if (existing) {
      if (msgKey) this.expandedInlineImages?.delete?.(entryKey);
      if (typeof existing.remove === 'function') {
        existing.remove();
      } else {
        row.removeChild?.(existing);
      }
      return 'collapsed';
    }

    const inlineWrap = this.createInlineImageElement(imageUrl, rawUrl || imageUrl, msgKey);
    row.appendChild(inlineWrap);
    if (msgKey) {
      this.expandedInlineImages?.set?.(entryKey, { msgKey, imageUrl, rawUrl: rawUrl || imageUrl });
    }
    return 'expanded';
  }

  showUserMenu(e, user) {
    if (!user) return;
    this.hideUserTooltip();
    // Remove existing menu if open
    document.querySelectorAll('.live-chat-user-popover').forEach((el) => el.remove());

    const menu = document.createElement('div');
    menu.className = 'live-chat-user-popover';

    const isBlacklisted = typeof blacklistManager?.isBlacklisted === 'function' ? blacklistManager.isBlacklisted(user) : false;

    menu.innerHTML = `
      <div class="user-popover-header">
        <strong>${this.escapeHtml(user)}</strong>
      </div>
      <button type="button" class="popover-action-btn" id="btn-user-filter">🔍 只看此人推文</button>
      <button type="button" class="popover-action-btn" id="btn-user-tag">🏷️ 設定鄉民標籤</button>
      <button type="button" class="popover-action-btn" id="btn-user-blacklist">${isBlacklisted ? '✅ 移出黑名單' : '🚫 加入黑名單'}</button>
      <button type="button" class="popover-action-btn" id="btn-user-copy">📋 複製 ID</button>
    `;

    // Position menu near cursor
    const x = Math.min(e.clientX, window.innerWidth - 200);
    const y = Math.min(e.clientY, window.innerHeight - 180);
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;

    document.body.appendChild(menu);

    const closeMenu = () => menu.remove();
    setTimeout(() => {
      document.addEventListener('click', closeMenu, { once: true });
    }, 10);

    menu.querySelector('#btn-user-filter')?.addEventListener('click', () => {
      this.filterUser = user;
      if (this.filterBanner && this.filterBannerText) {
        this.filterBannerText.textContent = `🎯 正在只顯示【${user}】的發言`;
        this.filterBanner.classList.remove('hidden');
      }
      void this.refreshFilteredViewFromStore();
      closeMenu();
    });

    menu.querySelector('#btn-user-tag')?.addEventListener('click', () => {
      this.onEditUserTag?.(user);
      closeMenu();
    });

    menu.querySelector('#btn-user-blacklist')?.addEventListener('click', () => {
      if (isBlacklisted) {
        blacklistManager?.remove?.(user);
        this.onShowToast?.(`已將 ${user} 從黑名單移出`);
      } else {
        blacklistManager?.add?.(user);
        this.onShowToast?.(`已將 ${user} 加入黑名單`);
      }
      closeMenu();
    });

    menu.querySelector('#btn-user-copy')?.addEventListener('click', () => {
      navigator.clipboard?.writeText(user).then(() => {
        this.onShowToast?.(`已複製 ID: ${user}`);
      });
      closeMenu();
    });
  }

  _splitUrlTrailingPunctuation(rawUrl) {
    let url = rawUrl;
    let trailing = '';
    while (url.length > 0) {
      const lastChar = url[url.length - 1];
      if (/[.,;:!?]/.test(lastChar)) {
        trailing = lastChar + trailing;
        url = url.slice(0, -1);
      } else if (lastChar === ')' && !url.includes('(')) {
        trailing = lastChar + trailing;
        url = url.slice(0, -1);
      } else {
        break;
      }
    }
    return { url, trailing };
  }

  _formatPlainSegment(text) {
    if (!text) return '';
    const floorRefRegex = />>(\d{1,5})\b/g;
    let last = 0;
    let out = '';
    let m;
    while ((m = floorRefRegex.exec(text)) !== null) {
      out += this.escapeHtml(text.slice(last, m.index)).replace(/\n/g, '<br>');
      out += `<span class="live-floor-ref" data-floor="${this.escapeHtml(m[1])}">${this.escapeHtml(m[0])}</span>`;
      last = m.index + m[0].length;
    }
    return out + this.escapeHtml(text.slice(last)).replace(/\n/g, '<br>');
  }

  autolinkContent(text) {
    if (!text) return '';
    const urlPattern = /(https?:\/\/[^\s<>"']+)/g;
    let lastIndex = 0;
    let html = '';
    let match;

    while ((match = urlPattern.exec(text)) !== null) {
      const start = match.index;
      const end = urlPattern.lastIndex;
      html += this._formatPlainSegment(text.slice(lastIndex, start));
      const { url, trailing } = this._splitUrlTrailingPunctuation(match[0]);
      if (!url) {
        html += this.escapeHtml(match[0]);
        lastIndex = end;
        continue;
      }

      const safeUrl = this.escapeHtml(url);
      const ytInfo = parseYoutubeUrl(url);
      if (ytInfo) {
        const safeWatch = this.escapeHtml(ytInfo.watchUrl);
        const safeId = this.escapeHtml(ytInfo.videoId);
        html += `<a href="${safeUrl}" class="live-chat-link live-chat-yt-link" target="_blank" rel="noopener noreferrer" data-yt-id="${safeId}" data-yt-start="${ytInfo.startSeconds}" data-yt-url="${safeWatch}">${safeUrl}</a>`;
        html += `<button type="button" class="live-yt-mini-trigger" data-yt-id="${safeId}" data-yt-start="${ytInfo.startSeconds}" data-yt-url="${safeWatch}" title="以 YouTube 小視窗播放" aria-label="以 YouTube 小視窗播放">▶</button>`;
      } else if (isImageUrl(url)) {
        html += `<a href="${safeUrl}" class="live-chat-link live-chat-img-link" target="_blank" rel="noopener noreferrer" data-img-url="${safeUrl}">${safeUrl}</a>`;
      } else {
        html += `<a href="${safeUrl}" class="live-chat-link" target="_blank" rel="noopener noreferrer">${safeUrl}</a>`;
      }

      if (trailing) {
        html += this._formatPlainSegment(trailing);
      }
      lastIndex = end;
    }
    html += this._formatPlainSegment(text.slice(lastIndex));
    return html;
  }

  _findAncestorByClass(el, className) {
    let cur = el;
    while (cur) {
      if (cur.classList?.contains?.(className)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  _getAttr(el, dataKey, attrName) {
    if (!el) return '';
    if (el.dataset && el.dataset[dataKey] !== undefined) {
      return el.dataset[dataKey];
    }
    if (typeof el.getAttribute === 'function') {
      return el.getAttribute(attrName) || '';
    }
    return '';
  }

  _getYtInfoFromElement(el) {
    if (!el) return null;
    const rawUrl = this._getAttr(el, 'ytUrl', 'data-yt-url') || el.href || this._getAttr(el, '', 'href');
    if (rawUrl) {
      const parsed = parseYoutubeUrl(rawUrl);
      if (parsed) return parsed;
    }
    const videoId = this._getAttr(el, 'ytId', 'data-yt-id');
    const startRaw = this._getAttr(el, 'ytStart', 'data-yt-start');
    if (!videoId) return null;
    const start = Number.parseInt(startRaw, 10);
    const suffix = Number.isFinite(start) && start > 0 ? `&t=${start}s` : '';
    return parseYoutubeUrl(`https://www.youtube.com/watch?v=${videoId}${suffix}`);
  }

  _getPointerCoords(event, targetEl) {
    if (typeof event?.clientX === 'number' && typeof event?.clientY === 'number') {
      return { x: event.clientX, y: event.clientY };
    }
    const rect = targetEl?.getBoundingClientRect?.();
    if (rect) {
      return {
        x: Math.round(rect.left + (rect.width || 0) / 2),
        y: Math.round(rect.top),
      };
    }
    return { x: 240, y: 240 };
  }

  _isHoverPreviewEnabled() {
    return this.settingsManager?.settings?.imagePreviewEnabled !== false;
  }

  ensureYoutubeUiDom() {
    if (typeof document === 'undefined' || !this.modalEl) return;

    if (!this.ytPreviewEl) {
      const hovercard = document.createElement('div');
      hovercard.id = 'live-yt-hovercard';
      hovercard.className = 'live-yt-hovercard';
      hovercard.classList?.add('hidden');
      hovercard.setAttribute?.('role', 'tooltip');

      const thumbBtn = document.createElement('button');
      thumbBtn.type = 'button';
      thumbBtn.className = 'live-yt-hovercard-thumb-btn';
      thumbBtn.title = '點擊於小視窗播放';

      const thumbImg = document.createElement('img');
      thumbImg.className = 'live-yt-hovercard-thumb';
      thumbImg.alt = 'YouTube 影片縮圖';
      thumbImg.referrerPolicy = 'no-referrer';
      thumbImg.addEventListener('error', () => {
        const info = this.activeHoverYtInfo;
        if (!info || this._ytThumbFallbackUsed) return;
        this._ytThumbFallbackUsed = true;
        thumbImg.src = info.fallbackThumbnailUrl;
      });

      const playBadge = document.createElement('span');
      playBadge.className = 'live-yt-hovercard-play-badge';
      playBadge.textContent = '▶ 點擊於小視窗播放';

      thumbBtn.appendChild(thumbImg);
      thumbBtn.appendChild(playBadge);

      const metaRow = document.createElement('div');
      metaRow.className = 'live-yt-hovercard-meta';

      const labelEl = document.createElement('span');
      labelEl.className = 'live-yt-hovercard-label';
      labelEl.textContent = 'YouTube 縮圖預覽';

      const extLink = document.createElement('a');
      extLink.className = 'live-yt-hovercard-ext';
      extLink.target = '_blank';
      extLink.rel = 'noopener noreferrer';
      extLink.textContent = '↗ YouTube 開啟';

      metaRow.appendChild(labelEl);
      metaRow.appendChild(extLink);
      hovercard.appendChild(thumbBtn);
      hovercard.appendChild(metaRow);

      this.modalEl.appendChild(hovercard);
      this.ytPreviewEl = hovercard;
      this.ytPreviewThumbBtn = thumbBtn;
      this.ytPreviewThumbEl = thumbImg;
      this.ytPreviewExtLink = extLink;

      hovercard.addEventListener('mouseenter', () => this._cancelYtHideTimer());
      hovercard.addEventListener('mouseover', () => this._cancelYtHideTimer());
      hovercard.addEventListener('focusin', () => this._cancelYtHideTimer());
      hovercard.addEventListener('mouseleave', () => this.scheduleHideYoutubePreview());
      hovercard.addEventListener('focusout', (e) => {
        if (!hovercard.contains?.(e?.relatedTarget)) {
          this.scheduleHideYoutubePreview();
        }
      });

      thumbBtn.addEventListener('click', (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        if (this.activeHoverYtInfo) {
          this.openYoutubeMiniPlayer(this.activeHoverYtInfo);
        }
      });
    }

    if (!this.ytMiniPlayerEl) {
      const mini = document.createElement('div');
      mini.id = 'live-yt-miniplayer';
      mini.className = 'live-yt-miniplayer';
      mini.classList?.add('hidden');
      mini.setAttribute?.('role', 'dialog');
      mini.setAttribute?.('aria-label', 'YouTube 小視窗播放器');

      const header = document.createElement('div');
      header.className = 'live-yt-miniplayer-header';

      const title = document.createElement('span');
      title.className = 'live-yt-miniplayer-title';
      title.textContent = '▶ YouTube 小視窗';

      const actions = document.createElement('div');
      actions.className = 'live-yt-miniplayer-actions';

      const sizeBtn = document.createElement('button');
      sizeBtn.type = 'button';
      sizeBtn.className = 'live-yt-miniplayer-btn';
      sizeBtn.title = '切換標準 / 放大尺寸';
      sizeBtn.textContent = '放大';
      sizeBtn.addEventListener('click', (e) => {
        e?.stopPropagation?.();
        this.isMiniPlayerWide = !this.isMiniPlayerWide;
        mini.classList.toggle('wide', this.isMiniPlayerWide);
        sizeBtn.textContent = this.isMiniPlayerWide ? '標準' : '放大';
        this.positionYoutubeMiniPlayer();
      });

      const extLink = document.createElement('a');
      extLink.className = 'live-yt-miniplayer-ext';
      extLink.target = '_blank';
      extLink.rel = 'noopener noreferrer';
      extLink.title = '在 YouTube 開啟';
      extLink.textContent = '↗';

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'live-yt-miniplayer-close';
      closeBtn.title = '關閉小視窗 (ESC)';
      closeBtn.setAttribute?.('aria-label', '關閉 YouTube 小視窗');
      closeBtn.textContent = '✕';
      closeBtn.addEventListener('click', (e) => {
        e?.stopPropagation?.();
        this.closeYoutubeMiniPlayer();
      });

      actions.appendChild(sizeBtn);
      actions.appendChild(extLink);
      actions.appendChild(closeBtn);
      header.appendChild(title);
      header.appendChild(actions);

      const stage = document.createElement('div');
      stage.className = 'live-yt-miniplayer-stage';

      mini.appendChild(header);
      mini.appendChild(stage);
      this.modalEl.appendChild(mini);

      this.ytMiniPlayerEl = mini;
      this.ytMiniPlayerHeader = header;
      this.ytMiniPlayerStage = stage;
      this.ytMiniPlayerSizeBtn = sizeBtn;
      this.ytMiniPlayerExtLink = extLink;

      this._bindMiniPlayerDrag(header, actions, mini, stage);
    }
  }

  _bindMiniPlayerDrag(headerEl, actionsEl, miniEl, stageEl) {
    if (typeof document === 'undefined' || !headerEl || !miniEl) return;
    let dragState = null;

    headerEl.addEventListener('pointerdown', (e) => {
      if (e?.button !== undefined && e.button !== 0) return;
      if (actionsEl?.contains?.(e?.target)) return;
      const rect = miniEl.getBoundingClientRect?.();
      if (!rect) return;
      e?.preventDefault?.();
      dragState = {
        startX: e.clientX,
        startY: e.clientY,
        origLeft: rect.left,
        origTop: rect.top,
      };
      if (stageEl?.style) stageEl.style.pointerEvents = 'none';

      const onMove = (moveEvt) => {
        if (!dragState) return;
        const dx = moveEvt.clientX - dragState.startX;
        const dy = moveEvt.clientY - dragState.startY;
        this.miniPlayerManualPos = this._clampMiniPlayerCoords(
          dragState.origLeft + dx,
          dragState.origTop + dy
        );
        this.positionYoutubeMiniPlayer();
      };

      const onUp = () => {
        dragState = null;
        if (stageEl?.style) stageEl.style.pointerEvents = '';
        document.removeEventListener?.('pointermove', onMove);
        document.removeEventListener?.('pointerup', onUp);
      };

      document.addEventListener?.('pointermove', onMove);
      document.addEventListener?.('pointerup', onUp);
    });
  }

  bindMediaPreviewEvents() {
    if (!this.streamEl) return;

    this.streamEl.addEventListener('mouseover', (e) => {
      if (!this.isOpen) return;

      const userTarget =
        this._findAncestorByClass(e?.target, 'live-user-name') ||
        this._findAncestorByClass(e?.target, 'live-user-tag');
      if (userTarget) {
        const hoverUser = this._getAttr(userTarget, 'user', 'data-user');
        if (hoverUser && userTagsManager?.hasTag?.(hoverUser)) {
          this.currentHoverUserTarget = userTarget;
          const { x, y } = this._getPointerCoords(e, userTarget);
          this.onShowUserTooltip?.(hoverUser, x, y);
        } else if (this.currentHoverUserTarget) {
          this.hideUserTooltip();
        }
        return;
      }
      if (this.currentHoverUserTarget) {
        this.hideUserTooltip();
      }

      if (!this._isHoverPreviewEnabled()) return;

      const ytLink = this._findAncestorByClass(e?.target, 'live-chat-yt-link');
      if (ytLink) {
        if (this.currentHoverImgLink) {
          this.currentHoverImgLink = null;
          this.imagePreview?.hideImmediate?.();
        }
        if (this.currentHoverYtLink !== ytLink) {
          this.currentHoverYtLink = ytLink;
          const ytInfo = this._getYtInfoFromElement(ytLink);
          if (ytInfo) {
            const { x, y } = this._getPointerCoords(e, ytLink);
            this.scheduleYoutubePreview(ytInfo, x, y, ytLink);
          }
        }
        return;
      }

      const imgLink = this._findAncestorByClass(e?.target, 'live-chat-img-link');
      if (imgLink) {
        if (typeof document !== 'undefined' && document.body?.classList?.contains?.('is-mobile')) return;
        this.hideYoutubePreviewImmediate();
        this.currentHoverYtLink = null;
        if (this.currentHoverImgLink !== imgLink) {
          this.currentHoverImgLink = imgLink;
          const imgUrl = this._getAttr(imgLink, 'imgUrl', 'data-img-url') || imgLink.href;
          if (imgUrl) {
            const { x, y } = this._getPointerCoords(e, imgLink);
            this.imagePreview?.show?.(imgUrl, x, y);
          }
        }
      }
    });

    this.streamEl.addEventListener('mousemove', (e) => {
      if (!this.isOpen) return;
      if (this.currentHoverUserTarget && typeof e?.clientX === 'number' && typeof e?.clientY === 'number') {
        const hoverUser = this._getAttr(this.currentHoverUserTarget, 'user', 'data-user');
        if (hoverUser && userTagsManager?.hasTag?.(hoverUser)) {
          this.onShowUserTooltip?.(hoverUser, e.clientX, e.clientY);
        } else {
          this.hideUserTooltip();
        }
      }
      if (!this.currentHoverImgLink) return;
      if (typeof e?.clientX === 'number' && typeof e?.clientY === 'number') {
        this.imagePreview?.updatePosition?.(e.clientX, e.clientY);
      }
    });

    this.streamEl.addEventListener('mouseout', (e) => {
      const userTarget =
        this._findAncestorByClass(e?.target, 'live-user-name') ||
        this._findAncestorByClass(e?.target, 'live-user-tag');
      if (userTarget && this.currentHoverUserTarget === userTarget) {
        if (!userTarget.contains?.(e?.relatedTarget)) {
          this.hideUserTooltip();
        }
        return;
      }

      const ytLink = this._findAncestorByClass(e?.target, 'live-chat-yt-link');
      if (ytLink && this.currentHoverYtLink === ytLink) {
        if (!ytLink.contains?.(e?.relatedTarget) && !this.ytPreviewEl?.contains?.(e?.relatedTarget)) {
          this.currentHoverYtLink = null;
          this.scheduleHideYoutubePreview();
        }
        return;
      }

      const imgLink = this._findAncestorByClass(e?.target, 'live-chat-img-link');
      if (imgLink && this.currentHoverImgLink === imgLink) {
        if (!imgLink.contains?.(e?.relatedTarget)) {
          this.currentHoverImgLink = null;
          this.imagePreview?.hide?.();
        }
      }
    });

    this.streamEl.addEventListener('focusin', (e) => {
      if (!this.isOpen || !this._isHoverPreviewEnabled()) return;

      const ytLink = this._findAncestorByClass(e?.target, 'live-chat-yt-link');
      if (ytLink) {
        this.currentHoverImgLink = null;
        this.imagePreview?.hideImmediate?.();
        this.currentHoverYtLink = ytLink;
        const ytInfo = this._getYtInfoFromElement(ytLink);
        if (ytInfo) {
          const { x, y } = this._getPointerCoords(e, ytLink);
          this._cancelYtHideTimer();
          this.showYoutubeHovercard(ytInfo, x, y, ytLink);
        }
        return;
      }

      const imgLink = this._findAncestorByClass(e?.target, 'live-chat-img-link');
      if (imgLink) {
        if (typeof document !== 'undefined' && document.body?.classList?.contains?.('is-mobile')) return;
        this.hideYoutubePreviewImmediate();
        this.currentHoverYtLink = null;
        this.currentHoverImgLink = imgLink;
        const imgUrl = this._getAttr(imgLink, 'imgUrl', 'data-img-url') || imgLink.href;
        if (imgUrl) {
          const { x, y } = this._getPointerCoords(e, imgLink);
          this.imagePreview?.show?.(imgUrl, x, y);
        }
      }
    });

    this.streamEl.addEventListener('focusout', (e) => {
      const ytLink = this._findAncestorByClass(e?.target, 'live-chat-yt-link');
      if (ytLink && this.currentHoverYtLink === ytLink) {
        if (!this.ytPreviewEl?.contains?.(e?.relatedTarget)) {
          this.currentHoverYtLink = null;
          this.scheduleHideYoutubePreview();
        }
        return;
      }

      const imgLink = this._findAncestorByClass(e?.target, 'live-chat-img-link');
      if (imgLink && this.currentHoverImgLink === imgLink) {
        this.currentHoverImgLink = null;
        this.imagePreview?.hide?.();
      }
    });

    this.streamEl.addEventListener('click', (e) => {
      if (!this.isOpen) return;
      const triggerBtn = this._findAncestorByClass(e?.target, 'live-yt-mini-trigger');
      if (triggerBtn) {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        const ytInfo = this._getYtInfoFromElement(triggerBtn);
        if (ytInfo) {
          this.openYoutubeMiniPlayer(ytInfo);
        }
        return;
      }

      const imgLink = this._findAncestorByClass(e?.target, 'live-chat-img-link');
      if (imgLink) {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        this.currentHoverImgLink = null;
        this.imagePreview?.hideImmediate?.();
        this.toggleInlineImage(imgLink);
      }
    });

    if (typeof document !== 'undefined' && !this._boundGlobalKeyDown) {
      this._boundGlobalKeyDown = (e) => {
        if (!this.isOpen || e?.key !== 'Escape') return;
        if (this.ytPreviewVisible || this.currentHoverImgLink) {
          this.hideMediaHoverPreviews();
          e?.stopPropagation?.();
          return;
        }
        if (this.activeMiniPlayerYtInfo) {
          this.closeYoutubeMiniPlayer();
          e?.stopPropagation?.();
        }
      };
      document.addEventListener?.('keydown', this._boundGlobalKeyDown, true);
    }
  }

  _cancelYtShowTimer() {
    if (this.ytShowTimer) {
      clearTimeout(this.ytShowTimer);
      this.ytShowTimer = null;
    }
  }

  _cancelYtHideTimer() {
    if (this.ytHideTimer) {
      clearTimeout(this.ytHideTimer);
      this.ytHideTimer = null;
    }
  }

  scheduleYoutubePreview(ytInfo, cursorX, cursorY, triggerEl = null) {
    this._cancelYtHideTimer();
    this._cancelYtShowTimer();

    if (this.ytPreviewVisible || this.ytPreviewDelayMs <= 0) {
      this.showYoutubeHovercard(ytInfo, cursorX, cursorY, triggerEl);
      return;
    }

    this.ytShowTimer = setTimeout(() => {
      this.ytShowTimer = null;
      if (!this.isOpen) return;
      this.showYoutubeHovercard(ytInfo, cursorX, cursorY, triggerEl);
    }, this.ytPreviewDelayMs);
  }

  scheduleHideYoutubePreview() {
    this._cancelYtShowTimer();
    this._cancelYtHideTimer();
    if (this.ytHideDelayMs <= 0) {
      this.hideYoutubePreviewImmediate();
      return;
    }
    this.ytHideTimer = setTimeout(() => {
      this.ytHideTimer = null;
      this.hideYoutubePreviewImmediate();
    }, this.ytHideDelayMs);
  }

  showYoutubeHovercard(ytInfo, cursorX, cursorY, triggerEl = null) {
    if (!ytInfo || !this.isOpen) return;
    this.ensureYoutubeUiDom();
    if (!this.ytPreviewEl || !this.ytPreviewThumbEl) return;

    if (this.activeHoverYtTriggerEl && this.activeHoverYtTriggerEl !== triggerEl) {
      this.activeHoverYtTriggerEl.removeAttribute?.('aria-describedby');
    }

    this.activeHoverYtInfo = ytInfo;
    this.activeHoverYtTriggerEl = triggerEl;
    this._ytThumbFallbackUsed = false;
    this.ytPreviewThumbEl.src = ytInfo.thumbnailUrl;
    if (this.ytPreviewExtLink) {
      this.ytPreviewExtLink.href = ytInfo.watchUrl;
    }
    if (triggerEl?.setAttribute) {
      triggerEl.setAttribute('aria-describedby', 'live-yt-hovercard');
    }

    this.ytPreviewEl.classList.remove('hidden');
    this.ytPreviewVisible = true;
    this.positionYoutubeHovercard(cursorX, cursorY);
  }

  positionYoutubeHovercard(cursorX, cursorY) {
    if (!this.ytPreviewEl?.style) return;
    const vw = typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024;
    const vh = typeof window !== 'undefined' ? (window.innerHeight || 768) : 768;
    const cardW = 280;
    const cardH = 210;
    const pad = 16;

    let left = (Number.isFinite(cursorX) ? cursorX : 240) + pad;
    let top = (Number.isFinite(cursorY) ? cursorY : 240) + pad;

    if (left + cardW > vw - pad) {
      left = Math.max(pad, (Number.isFinite(cursorX) ? cursorX : vw) - cardW - pad);
    }
    if (top + cardH > vh - pad) {
      top = Math.max(pad, vh - cardH - pad);
    }
    left = Math.max(pad, left);
    top = Math.max(pad, top);

    this.ytPreviewEl.style.left = `${left}px`;
    this.ytPreviewEl.style.top = `${top}px`;
  }

  hideYoutubePreviewImmediate() {
    this._cancelYtShowTimer();
    this._cancelYtHideTimer();
    this.ytPreviewVisible = false;
    this.activeHoverYtInfo = null;
    if (this.activeHoverYtTriggerEl?.removeAttribute) {
      this.activeHoverYtTriggerEl.removeAttribute('aria-describedby');
    }
    this.activeHoverYtTriggerEl = null;
    this.ytPreviewEl?.classList.add('hidden');
  }

  hideUserTooltip() {
    this.currentHoverUserTarget = null;
    this.onHideUserTooltip?.();
  }

  hideMediaHoverPreviews() {
    this.currentHoverImgLink = null;
    this.currentHoverYtLink = null;
    this.hideUserTooltip();
    this.imagePreview?.hideImmediate?.();
    this.hideYoutubePreviewImmediate();
  }

  _clampMiniPlayerCoords(left, top) {
    const vw = typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024;
    const vh = typeof window !== 'undefined' ? (window.innerHeight || 768) : 768;
    const width = Math.min(this.isMiniPlayerWide ? 520 : 360, vw - 24);
    const height = Math.round(width * 9 / 16) + 38;
    const pad = 12;
    return {
      left: Math.max(pad, Math.min(vw - width - pad, left)),
      top: Math.max(pad, Math.min(vh - height - pad, top)),
    };
  }

  positionYoutubeMiniPlayer() {
    if (!this.ytMiniPlayerEl?.style) return;
    const vw = typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024;
    const vh = typeof window !== 'undefined' ? (window.innerHeight || 768) : 768;
    const width = Math.min(this.isMiniPlayerWide ? 520 : 360, vw - 24);
    const height = Math.round(width * 9 / 16) + 38;

    const target = this.miniPlayerManualPos
      ? this._clampMiniPlayerCoords(this.miniPlayerManualPos.left, this.miniPlayerManualPos.top)
      : this._clampMiniPlayerCoords(vw - width - 20, vh - height - 92);

    this.ytMiniPlayerEl.style.left = `${target.left}px`;
    this.ytMiniPlayerEl.style.top = `${target.top}px`;
  }

  openYoutubeMiniPlayer(ytInfo) {
    if (!ytInfo || typeof document === 'undefined') return;
    this.ensureYoutubeUiDom();
    if (!this.ytMiniPlayerEl || !this.ytMiniPlayerStage) return;

    this.hideMediaHoverPreviews();
    this._clearMiniPlayerIframe();

    const iframe = document.createElement('iframe');
    iframe.className = 'live-yt-miniplayer-iframe';
    iframe.src = ytInfo.embedUrl;
    iframe.title = 'YouTube 小視窗播放器';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    iframe.allowFullscreen = true;
    iframe.setAttribute?.('allowfullscreen', '');

    this.ytMiniPlayerStage.appendChild(iframe);
    if (this.ytMiniPlayerExtLink) {
      this.ytMiniPlayerExtLink.href = ytInfo.watchUrl;
    }

    this.activeMiniPlayerYtInfo = ytInfo;
    this.ytMiniPlayerEl.classList.remove('hidden');
    this.positionYoutubeMiniPlayer();
  }

  _clearMiniPlayerIframe() {
    if (!this.ytMiniPlayerStage) return;
    const existing = this.ytMiniPlayerStage.querySelector?.('iframe');
    if (existing) {
      existing.src = 'about:blank';
    }
    if (typeof this.ytMiniPlayerStage.replaceChildren === 'function') {
      this.ytMiniPlayerStage.replaceChildren();
    } else {
      this.ytMiniPlayerStage.innerHTML = '';
    }
  }

  closeYoutubeMiniPlayer() {
    this._clearMiniPlayerIframe();
    this.activeMiniPlayerYtInfo = null;
    this.ytMiniPlayerEl?.classList.add('hidden');
  }

  clearMediaPreviewsAndMiniPlayer() {
    this.hideMediaHoverPreviews();
    this.closeYoutubeMiniPlayer();
  }

  async handleSendPush() {
    const input = this.inputEl;
    const text = input?.value?.trim();
    if (!text || this.isSending) return;

    if (!this.tab || !this.tab.isConnected) {
      this.onShowToast?.('尚未連線至 BBS，無法送出推文');
      return;
    }

    this.isSending = true;
    this.updateInputUiState(true);
    this.stopPolling();

    // Wait for any in-flight background poll or history crawl to settle
    let settleWait = 0;
    while ((this.isPolling || this.isCrawlingHistory) && settleWait < 120) {
      await new Promise((r) => setTimeout(r, 50));
      settleWait++;
    }

    const tagText = this.activeType === '1' ? '推' : (this.activeType === '2' ? '噓' : '→');
    const myId = this.getUserId(this.tab) || '我';

    let optimisticPush = null;

    try {
      if (this.isPolling || this.isCrawlingHistory) {
        this.onShowToast?.('正在同步推文資料，請稍候再試');
        return;
      }

      const acquired = await this.withInputLease(this.tab, async (lease) => {
        // 0a. Check if terminal is stuck in an article reply or edit prompt
        const screenLines = this.getScreenLines(this.tab.buf);
        const bottom = (screenLines[screenLines.length - 1] || '') + '\n' + (screenLines[screenLines.length - 2] || '');
        if (/回應至\s*[(（]|請問要引用原文嗎|引用原文\s*[(（]|文章標題\s*[:：]|發表文章種類/.test(bottom)) {
          const session = await this.getConnectionSession(this.tab.id);
          if (session && this.sendToTab) {
            await this._send(this.tab, 'q\x1b', session, lease);
          }
          this.onShowToast?.('偵測到終端機處於文章回應或發文畫面，已自動為您取消以防誤發');
          return;
        }

        // 0b. BBS State Preflight check: Ensure terminal is inside the article before pushing
        const session = await this.getConnectionSession?.(this.tab.id);
        const inArticle = await this.ensureInTargetArticle(this.tab, session, this.sessionGeneration, lease);
        if (!inArticle) {
          this.onShowToast?.('目前終端機尚未處於文章閱讀狀態，請先進入文章再推文');
          return;
        }

        // 1. Send via smart push (supports new PTT 15-line x 64B comments and legacy segmented pushes)
        const isOp = this.checkIsOp();
        if (typeof this.pushHelper?.sendSmartPush === 'function') {
          const smartOutcome = await this.pushHelper.sendSmartPush(text, isOp ? '3' : this.activeType, {
            inputLease: lease,
            onProgress: (idx, total) => {
              if (this.sendBtn) {
                this.sendBtn.textContent = total > 1 ? `發送中 (${idx + 1}/${total})...` : '發送中...';
              }
            },
            onCooldown: async (sec, idx, total) => {
              let remaining = (sec || 5) + 0.5;
              while (remaining > 0 && this.isOpen && this.isSending) {
                if (this.sendBtn) {
                  this.sendBtn.textContent = `冷卻中 ${remaining.toFixed(1)}s (${idx + 1}/${total})`;
                }
                await new Promise((r) => setTimeout(r, 200));
                remaining -= 0.2;
              }
              return this.isOpen && this.isSending;
            },
          });

          if (smartOutcome.status === 'aborted' && smartOutcome.error) {
            this.onShowToast?.(smartOutcome.error);
          }

          if ((smartOutcome.confirmed || 0) > 0) {
            if (input) input.value = '';
            this.updateCharCount();
            const msg = smartOutcome.mode === 'new-multiline'
              ? '留言已順利送出！'
              : (smartOutcome.total > 1 ? `已順利完成連續推文（共 ${smartOutcome.confirmed} 段）！` : '推文已順利送出！');
            this.onShowToast?.(msg);
          }
        } else {
          const segments = this.pushHelper?.splitText ? this.pushHelper.splitText(text) : [text];
          let confirmedCount = 0;

          for (let i = 0; i < segments.length; i++) {
            if (!this.isOpen || !this.isSending) break;
            const seg = segments[i];
            const isFirst = (i === 0);
            const segType = isOp ? '3' : (isFirst ? this.activeType : '3');

            if (this.sendBtn) {
              this.sendBtn.textContent = segments.length > 1 ? `發送中 (${i + 1}/${segments.length})...` : '發送中...';
            }

            let outcome = { status: 'confirmed' };
            if (this.pushHelper) {
              outcome = await this.pushHelper.sendSegmentSequence(seg, segType, isFirst, null, lease);
            }

            if (outcome.status === 'cooldown') {
              const sec = outcome.seconds || 5;
              let remaining = sec + 0.5;
              while (remaining > 0 && this.isOpen && this.isSending) {
                if (this.sendBtn) {
                  this.sendBtn.textContent = `冷卻中 ${remaining.toFixed(1)}s (${i + 1}/${segments.length})`;
                }
                await new Promise((r) => setTimeout(r, 200));
                remaining -= 0.2;
              }
              i--; // Retry this segment!
              continue;
            }

            if (outcome.status === 'aborted') {
              this.onShowToast?.(outcome.error || '推文已中止');
              break;
            }

            confirmedCount++;

            // Small safe delay between segments (300ms) if no cooldown
            if (i < segments.length - 1 && this.isOpen && this.isSending) {
              await new Promise((r) => setTimeout(r, 300));
            }
          }

          if (confirmedCount > 0) {
            if (input) input.value = '';
            this.updateCharCount();
            this.onShowToast?.(segments.length > 1 ? `已順利完成連續推文（共 ${confirmedCount} 段）！` : '推文已順利送出！');
          }
        }
      }, { waitMs: 800 });

      if (acquired === false) {
        this.onShowToast?.('終端機正由其他操作使用中，請稍候再推文');
      }
    } catch (err) {
      this.onShowToast?.(`推文發送失敗：${err.message || err}`);
    } finally {
      this.isSending = false;
      this.updateInputUiState(false);
      this.inputEl?.focus();
      this.startPolling(this.tab);
      // Wait 0.5s for BBS disk/screen to settle, then force an immediate background refresh!
      await new Promise((r) => setTimeout(r, 500));
      await this.pollLatest();
    }
  }

  updateInputUiState(sending) {
    if (this.inputEl) this.inputEl.disabled = sending;
    if (this.sendBtn) {
      this.sendBtn.disabled = sending;
      this.sendBtn.textContent = sending ? '發送中...' : '送出 ⏎';
    }
  }

  waitForBufferUpdate(tab, timeoutMs = 300) {
    return new Promise((resolve) => {
      let resolved = false;
      const orig = tab?.buf?.onUpdate;
      let settleTimer = null;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          if (tab?.buf) tab.buf.onUpdate = orig;
          resolve();
        }
      }, timeoutMs);
      timer?.unref?.();

      if (tab?.buf) {
        tab.buf.onUpdate = () => {
          if (orig) orig();
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            if (tab?.buf) tab.buf.onUpdate = orig;
            settleTimer = setTimeout(resolve, 30);
            settleTimer?.unref?.();
          }
        };
      }
    });
  }

  getScreenLines(buf) {
    const lines = [];
    if (!buf || !buf.lines) return lines;
    for (let r = 0; r < buf.rows; r++) {
      let str = '';
      for (let c = 0; c < buf.cols; c++) {
        const cell = buf.lines[r]?.[c];
        if (!cell || cell.isTrailByte) continue;
        str += cell.ch || ' ';
      }
      lines.push(str.trimEnd());
    }
    return lines;
  }

  escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}
