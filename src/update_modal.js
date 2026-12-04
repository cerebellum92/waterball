import { openExternalUrl } from './platform.js';

export function formatReleaseNotesHtml(rawText, releaseUrl = '') {
  if (!rawText || typeof rawText !== 'string') {
    return '<p class="update-notes-empty">包含效能提升與已知問題修復。</p>';
  }

  // 1. Strip installation / download instructions boilerplate if present
  let cleanText = rawText;
  const cutOffPatterns = [
    /\n#{1,4}\s*📦\s*(?:各作業系統下載|下載與安裝說明|下載說明|Installation|Downloads)/i,
    /\n---\s*\n\s*#{1,4}\s*📦/i,
    /\n---\s*\n\s*#{1,4}\s*Downloads/i,
  ];
  for (const pattern of cutOffPatterns) {
    const idx = cleanText.search(pattern);
    if (idx !== -1) {
      cleanText = cleanText.slice(0, idx).trim();
      break;
    }
  }

  const escapeHtml = (str) =>
    str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const formatInline = (str, { allowBold = true } = {}) => {
    let formatted = escapeHtml(str);
    if (allowBold) {
      formatted = formatted.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    }
    return formatted.replace(/`([^`]+)`/g, '<code>$1</code>');
  };

  const lines = cleanText.split('\n');
  const htmlParts = [];
  let inList = false;

  const closeListIfNeeded = () => {
    if (inList) {
      htmlParts.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Subheadings (#### or ###)
    if (line.startsWith('#### ') || line.startsWith('### ')) {
      closeListIfNeeded();
      const headingText = formatInline(line.replace(/^#{3,4}\s+/, '').replace(/\*\*/g, '').trim(), { allowBold: false });
      htmlParts.push(`<div class="update-notes-subheading">${headingText}</div>`);
      continue;
    }
    // Main headings (## or #)
    if (line.startsWith('## ') || line.startsWith('# ')) {
      closeListIfNeeded();
      const headingText = formatInline(line.replace(/^#{1,2}\s+/, '').replace(/\*\*/g, '').trim(), { allowBold: false });
      htmlParts.push(`<div class="update-notes-heading">${headingText}</div>`);
      continue;
    }

    // Horizontal rule
    if (line === '---' || line === '***') {
      closeListIfNeeded();
      continue;
    }

    // Bullet points (- or * or numbered 1.)
    if (line.startsWith('- ') || line.startsWith('* ') || /^\d+\.\s+/.test(line)) {
      if (!inList) {
        htmlParts.push('<ul class="update-notes-list">');
        inList = true;
      }
      const content = formatInline(line.replace(/^[-*]\s+|\d+\.\s+/, ''));
      htmlParts.push(`<li>${content}</li>`);
      continue;
    }

    // Regular paragraph
    closeListIfNeeded();
    const pContent = formatInline(line);
    htmlParts.push(`<p class="update-notes-p">${pContent}</p>`);
  }

  closeListIfNeeded();

  if (releaseUrl) {
    htmlParts.push(
      `<div class="update-notes-more"><a href="${escapeHtml(releaseUrl)}" class="update-more-link" target="_blank" rel="noopener noreferrer">👉 前往 GitHub 查看完整更新日誌 ↗</a></div>`
    );
  }

  return htmlParts.join('') || '<p class="update-notes-empty">包含效能提升與已知問題修復。</p>';
}

function formatByteSize(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024 * 1024) {
    return `${Math.max(1, Math.round(value / 1024))} KB`;
  }
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export class UpdateModal {
  constructor() {
    this.modalEl = document.getElementById('update-modal');
    this.closeBtn = document.getElementById('update-modal-close-btn');
    this.dismissBtn = document.getElementById('update-modal-dismiss-btn');
    this.manualBtn = document.getElementById('update-modal-manual-btn');
    this.downloadBtn = document.getElementById('update-modal-download-btn');
    this.currentVerEl = document.getElementById('update-modal-current-ver');
    this.latestVerEl = document.getElementById('update-modal-latest-ver');
    this.dateEl = document.getElementById('update-modal-date');
    this.notesEl = document.getElementById('update-modal-notes');
    this.skipCb = document.getElementById('update-modal-skip-cb');
    this.progressWrap = document.getElementById('update-modal-progress-wrap');
    this.progressText = document.getElementById('update-modal-progress-text');
    this.progressPct = document.getElementById('update-modal-progress-pct');
    this.progressFill = document.getElementById('update-modal-progress-fill');
    this.errorEl = document.getElementById('update-modal-error');
    this.currentRelease = null;
    this.isInstalling = false;

    this.init();
  }

  init() {
    this.closeBtn?.addEventListener('click', () => this.close());
    this.dismissBtn?.addEventListener('click', () => this.close());
    this.modalEl?.addEventListener('click', (e) => {
      if (e.target === this.modalEl) this.close();
    });
    this.manualBtn?.addEventListener('click', () => {
      if (this.isInstalling) return;
      if (this.currentRelease?.releaseUrl) {
        openExternalUrl(this.currentRelease.releaseUrl).catch(console.error);
      }
      this.close();
    });
    this.downloadBtn?.addEventListener('click', () => {
      if (this.isInstalling) return;
      if (this.currentRelease?.canAutoInstall && typeof this.currentRelease.install === 'function') {
        void this.startAutoInstall();
        return;
      }
      if (this.currentRelease?.releaseUrl) {
        openExternalUrl(this.currentRelease.releaseUrl).catch(console.error);
      }
      this.close();
    });
    this.notesEl?.addEventListener('click', (e) => {
      const a = e.target.closest?.('a');
      if (a && a.href) {
        e.preventDefault();
        openExternalUrl(a.href).catch(console.error);
      }
    });
    this.skipCb?.addEventListener('change', () => {
      if (this.currentRelease?.latestVersion) {
        try {
          if (this.skipCb.checked) {
            localStorage.setItem('waterball_skipped_update_version', this.currentRelease.latestVersion);
          } else {
            localStorage.removeItem('waterball_skipped_update_version');
          }
        } catch {}
      }
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.modalEl?.classList.contains('hidden')) {
        this.close();
      }
    });
  }

  setInstallingState(installing) {
    this.isInstalling = Boolean(installing);
    if (this.downloadBtn) this.downloadBtn.disabled = this.isInstalling;
    if (this.dismissBtn) this.dismissBtn.disabled = this.isInstalling;
    if (this.closeBtn) this.closeBtn.disabled = this.isInstalling;
    if (this.skipCb) this.skipCb.disabled = this.isInstalling;
    if (this.manualBtn) this.manualBtn.disabled = this.isInstalling;
  }

  resetInstallUi(release) {
    this.setInstallingState(false);
    this.progressWrap?.classList.add('hidden');
    this.progressFill?.classList.remove('indeterminate');
    if (this.progressFill?.style) this.progressFill.style.width = '0%';
    if (this.progressText) this.progressText.textContent = '準備下載更新...';
    if (this.progressPct) this.progressPct.textContent = '0%';
    if (this.errorEl) {
      this.errorEl.textContent = '';
      this.errorEl.classList.add('hidden');
    }
    this.manualBtn?.classList.add('hidden');
    if (this.downloadBtn) {
      const autoInstallable = Boolean(release?.canAutoInstall && typeof release?.install === 'function');
      this.downloadBtn.textContent = autoInstallable ? '立即更新並重啟' : '立即前往下載 ↗';
    }
  }

  updateProgressUi({ stage = 'downloading', downloaded = 0, total = 0, percent = 0 } = {}) {
    this.progressWrap?.classList.remove('hidden');
    if (stage === 'installing') {
      if (this.progressText) this.progressText.textContent = '下載完成，正在驗證簽章並安裝...';
      if (this.progressPct) this.progressPct.textContent = '100%';
      this.progressFill?.classList.remove('indeterminate');
      if (this.progressFill?.style) this.progressFill.style.width = '100%';
      return;
    }
    if (stage === 'relaunching') {
      if (this.progressText) this.progressText.textContent = '安裝完成，正在重新啟動 Waterball...';
      if (this.progressPct) this.progressPct.textContent = '100%';
      this.progressFill?.classList.remove('indeterminate');
      if (this.progressFill?.style) this.progressFill.style.width = '100%';
      return;
    }

    if (total > 0) {
      const safePct = Math.max(0, Math.min(100, Number(percent) || 0));
      if (this.progressText) {
        this.progressText.textContent = `正在下載更新 (${formatByteSize(downloaded)} / ${formatByteSize(total)})...`;
      }
      if (this.progressPct) this.progressPct.textContent = `${safePct}%`;
      this.progressFill?.classList.remove('indeterminate');
      if (this.progressFill?.style) this.progressFill.style.width = `${safePct}%`;
    } else {
      if (this.progressText) {
        this.progressText.textContent = downloaded > 0
          ? `正在下載更新 (${formatByteSize(downloaded)})...`
          : '正在下載更新...';
      }
      if (this.progressPct) this.progressPct.textContent = '下載中';
      this.progressFill?.classList.add('indeterminate');
      if (this.progressFill?.style) this.progressFill.style.width = '';
    }
  }

  async startAutoInstall() {
    if (this.isInstalling || typeof this.currentRelease?.install !== 'function') return;
    if (this.errorEl) {
      this.errorEl.textContent = '';
      this.errorEl.classList.add('hidden');
    }
    this.manualBtn?.classList.add('hidden');
    this.progressWrap?.classList.remove('hidden');
    this.progressFill?.classList.remove('indeterminate');
    if (this.progressFill?.style) this.progressFill.style.width = '0%';
    if (this.progressText) this.progressText.textContent = '準備下載更新...';
    if (this.progressPct) this.progressPct.textContent = '0%';
    this.setInstallingState(true);
    if (this.downloadBtn) this.downloadBtn.textContent = '更新中...';

    try {
      await this.currentRelease.install((progress) => {
        this.updateProgressUi(progress);
      });
    } catch (err) {
      console.error('[Updater] Auto-install failed:', err);
      this.setInstallingState(false);
      this.progressWrap?.classList.add('hidden');
      this.progressFill?.classList.remove('indeterminate');
      const rawMsg = err?.message || String(err || '未知錯誤');
      const permissionHint = /permission|denied|readonly|read-only|EACCES|EPERM/i.test(rawMsg)
        ? '（若沒有 /Applications 寫入權限，請改用手動下載安裝）'
        : '';
      if (this.errorEl) {
        this.errorEl.textContent = `❌ 自動更新失敗：${rawMsg}${permissionHint}`;
        this.errorEl.classList.remove('hidden');
      }
      if (this.downloadBtn) this.downloadBtn.textContent = '重試自動更新';
      this.manualBtn?.classList.remove('hidden');
    }
  }

  show(release, { force = false } = {}) {
    if (!release || !release.hasUpdate) return;
    try {
      const skippedVersion = localStorage.getItem('waterball_skipped_update_version');
      if (!force && skippedVersion === release.latestVersion) {
        return; // User chose to skip this specific version in background prompts
      }
    } catch {}

    this.currentRelease = release;
    if (this.currentVerEl) this.currentVerEl.textContent = release.currentVersion || '';
    if (this.latestVerEl) this.latestVerEl.textContent = release.latestVersion || '';
    if (this.dateEl) this.dateEl.textContent = release.publishedAt ? `發布日期：${release.publishedAt}` : '';
    if (this.notesEl) {
      this.notesEl.innerHTML = formatReleaseNotesHtml(release.releaseNotes, release.releaseUrl);
    }
    try {
      const skippedVersion = localStorage.getItem('waterball_skipped_update_version');
      if (this.skipCb) this.skipCb.checked = (skippedVersion === release.latestVersion);
    } catch {}

    this.resetInstallUi(release);
    this.modalEl?.classList.remove('hidden');
  }

  close() {
    if (this.isInstalling) return;
    this.modalEl?.classList.add('hidden');
  }
}
