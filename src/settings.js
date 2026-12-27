// Settings Center, Bookmarks Manager & Keep-Alive Controller

export const DEFAULT_BOOKMARKS = [
  {
    id: 'ptt-ssh',
    name: '批踢踢實業坊 (PTT SSH)',
    address: 'bbs@ptt.cc:22',
    encoding: 'big5',
    description: '台灣最大 BBS 站台 (SSH Port 22)',
  },
  {
    id: 'ptt2-ssh',
    name: '批踢踢兔 (PTT2 SSH)',
    address: 'bbs@ptt2.cc:22',
    encoding: 'big5',
    description: '批踢踢個人板站台 (SSH Port 22)',
  },
  {
    id: 'ncku-pt',
    name: '成大物治˙黃金之島',
    address: 'nckugibbs.duckdns.org',
    encoding: 'big5',
    description: '成大物理治療系 BBS 站',
  },
  {
    id: 'bahamut',
    name: '巴哈姆特電玩資訊站',
    address: 'bbs.gamer.com.tw:23',
    encoding: 'big5',
    description: '台灣歷史悠久電玩 BBS 站台',
  },
];

export const getDefaultBookmarks = () => DEFAULT_BOOKMARKS.map(b => ({ ...b }));
export const getDefaultAddress = () => getDefaultBookmarks()[0].address;

export const DEFAULT_SETTINGS = {
  // Keep-alive
  antiIdleEnabled: true,
  antiIdleInterval: 60, // seconds
  autoReconnect: false,
  iosAutoReconnectOnResume: true,

  // Notifications
  notifyEnabled: true,
  notifySound: true,

  // Keyboard & Mouse
  smartDbcsBackspace: true,
  mouseBrowsingEnabled: true,
  floatingNavEnabled: true,
  wheelScrollPage: true,
  mouseSideButtonAction: 'page', // 'page' (PageUp/Down) | 'nav' (Left/Right) | 'none'
  touchSwipeDirection: 'arrow', // 'arrow' | 'natural'
  mobileAutoArticleReader: true,
  mobileAppMode: true,
  autoCopySelection: true,
  imageUploadEnabled: true,
  imageUploadProvider: 'imgur', // 'imgur' | 'catbox' | 'custom'
  imageUploadImgurClientId: '',
  imageUploadCustomEndpoint: '',

  // Display & Theme
  theme: 'pcman', // 'pcman' | 'welly' | 'high-contrast'
  cursorStyle: 'smart', // 'smart' | 'underline' | 'bar' | 'block' | 'hollow' | 'none'
  cursorBlinkRate: 500, // ms
  imagePreviewEnabled: true,
  toolbarScale: 'medium', // 'standard' | 'medium' | 'large'
  terminalFontScale: 0.92, // 0.84 | 0.92 | 0.98
  fontFamily: 'auto', // 'auto' | 'mingliu' | 'jhenghei' | 'monospace'
  customFont: '', // Custom font name
  rememberWindowState: true, // Auto-restore window size & position
  autoFitWindowAspect: false, // Auto-snap desktop window to 5:3 terminal aspect ratio on resize
  pinnedToolbarButtons: ['palette-btn', 'export-btn', 'add-bookmark-btn', 'settings-btn', 'shortcuts-btn'],
};

import { encryptSecret, decryptSecret } from './crypto.js';

class SettingsManager {
  constructor() {
    this.settings = this.loadSettings();
    this.bookmarks = this.loadBookmarks();
    this.keepAliveTimer = null;
    this.lastActivityTime = Date.now();
    this.onSettingsChange = null;
    this.onBookmarkSelect = null;

    // Auto-migrate legacy plaintext passwords to AES-256-GCM
    this.ready = this.migratePasswordsToEncrypted();
  }

  async migratePasswordsToEncrypted() {
    let changed = false;
    for (const bm of this.bookmarks) {
      if (bm.password && !bm.password.startsWith('enc:v1:')) {
        bm.password = await encryptSecret(bm.password);
        changed = true;
      }
    }
    if (changed) {
      await this.saveBookmarks(this.bookmarks);
    }
  }

  loadSettings() {
    try {
      const stored = localStorage.getItem('bbsterm_settings');
      if (stored) {
        return { ...DEFAULT_SETTINGS, ...JSON.parse(stored) };
      }
    } catch (e) {
      console.warn('Failed to load settings from localStorage:', e);
    }
    return { ...DEFAULT_SETTINGS };
  }

  saveSettings(newSettings) {
    this.settings = { ...this.settings, ...newSettings };
    try {
      localStorage.setItem('bbsterm_settings', JSON.stringify(this.settings));
    } catch (e) {
      console.warn('Failed to save settings to localStorage:', e);
    }
    this.onSettingsChange?.(this.settings);
  }

  loadBookmarks() {
    try {
      const stored = localStorage.getItem('bbsterm_bookmarks');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const filtered = parsed.filter((b) => b.id !== 'ptt-telnet' && b.address !== 'ptt.cc:23');
          if (filtered.length !== parsed.length) {
            this.saveBookmarks(filtered);
          }
          if (filtered.length > 0) {
            return filtered;
          }
        }
      }
    } catch (e) {
      console.warn('Failed to load bookmarks from localStorage:', e);
    }
    return [...DEFAULT_BOOKMARKS];
  }

  saveBookmarks(bookmarks) {
    this.bookmarks = bookmarks;
    try {
      localStorage.setItem('bbsterm_bookmarks', JSON.stringify(this.bookmarks));
    } catch (e) {
      console.warn('Failed to save bookmarks to localStorage:', e);
    }
  }

  async addBookmark(bookmark) {
    const newBm = {
      id: 'bm-' + Date.now(),
      ...bookmark,
    };
    if (newBm.password) {
      newBm.password = await encryptSecret(newBm.password);
    }
    this.bookmarks.push(newBm);
    await this.saveBookmarks(this.bookmarks);
    return newBm;
  }

  async updateBookmark(id, updated) {
    const idx = this.bookmarks.findIndex((b) => b.id === id);
    if (idx !== -1) {
      if ('password' in updated && updated.password && !updated.password.startsWith('enc:v1:')) {
        updated.password = await encryptSecret(updated.password);
      }
      this.bookmarks[idx] = { ...this.bookmarks[idx], ...updated };
      await this.saveBookmarks(this.bookmarks);
    }
  }

  deleteBookmark(id) {
    this.bookmarks = this.bookmarks.filter((b) => b.id !== id);
    return this.saveBookmarks(this.bookmarks);
  }

  resetDefaultBookmarks() {
    this.bookmarks = getDefaultBookmarks();
    this.saveBookmarks(this.bookmarks);
    return this.bookmarks;
  }

  /**
   * Securely decrypt bookmark credentials on demand for auto-login
   */
  async getDecryptedCredentials(bookmark) {
    if (!bookmark) return null;
    return {
      username: bookmark.username || '',
      password: bookmark.password ? await decryptSecret(bookmark.password) : '',
    };
  }

  recordActivity() {
    this.lastActivityTime = Date.now();
  }
}

export const settingsManager = new SettingsManager();
