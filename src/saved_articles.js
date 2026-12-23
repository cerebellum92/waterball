// Saved Articles (AID Bookmarks + Offline Snapshot Reader Storage)
import { platformStorage } from './platform.js';

export const SAVED_ARTICLES_KEY = 'waterball_saved_articles_v1';
export const MAX_SAVED_ARTICLES = 200;
export const MAX_SNAPSHOT_CHARS = 180000;
const MAX_NOTE_CHARS = 400;

function makeId() {
  return `saved_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeBoard(value) {
  const clean = String(value || '').trim();
  return clean && clean !== 'BBS' ? clean : '';
}

function normalizeAid(value) {
  const clean = String(value || '').trim();
  if (!clean) return '';
  return clean.startsWith('#') ? clean : `#${clean}`;
}

export function buildArticleSnapshotLines(article, maxChars = MAX_SNAPSHOT_CHARS) {
  if (!article || typeof article !== 'object') return [];
  const lines = [];
  const author = String(article.author || '').trim();
  const board = String(article.board || '').trim();
  const title = String(article.title || '').trim();
  const time = String(article.time || '').trim();

  if (author || board) {
    lines.push(board && board !== 'BBS' ? `作者  ${author || 'BBS 使用者'}  看板  ${board}` : `作者  ${author || 'BBS 使用者'}`);
  }
  if (title) lines.push(`標題  ${title}`);
  if (time) lines.push(`時間  ${time}`);
  if (lines.length > 0) lines.push('───────────────────────────────────────');

  let charCount = lines.reduce((sum, l) => sum + l.length + 1, 0);
  let truncated = false;

  const pushLine = (line) => {
    const text = String(line ?? '');
    if (charCount + text.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(text);
    charCount += text.length + 1;
    return true;
  };

  for (const block of article.bodyBlocks || []) {
    if (!pushLine(block?.text ?? '')) break;
  }

  if (!truncated && article.webUrl) {
    const hasUrlLine = lines.some((l) => /^\s*※\s*文章網址\s*[:：]/.test(l));
    if (!hasUrlLine) {
      pushLine(`※ 發信站: 批踢踢實業坊(ptt.cc)`);
      pushLine(`※ 文章網址: ${article.webUrl}`);
    }
  }

  if (!truncated) {
    for (const p of article.pushList || []) {
      const tag = p.tag === '推' || p.tag === '噓' || p.tag === '→' ? p.tag : '→';
      const user = String(p.user || '').trim();
      const content = String(p.content || '').replace(/\r?\n/g, ' ');
      const meta = [p.ip, p.time].filter(Boolean).join(' ');
      if (!user) continue;
      const line = meta ? `${tag} ${user}: ${content} ${meta}` : `${tag} ${user}: ${content}`;
      if (!pushLine(line)) break;
    }
  }

  if (truncated) {
    lines.push('──（離線快照已達容量上限，後方內容已略過）──');
  }

  return lines;
}

function normalizeSavedItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = String(raw.title || '').trim();
  const board = normalizeBoard(raw.board);
  const aid = normalizeAid(raw.aid);
  if (!title && !aid) return null;

  const snapshotLines = Array.isArray(raw.snapshotLines)
    ? raw.snapshotLines.filter((l) => typeof l === 'string')
    : [];
  let trimmedSnapshot = [];
  let totalChars = 0;
  for (const line of snapshotLines) {
    if (totalChars + line.length + 1 > MAX_SNAPSHOT_CHARS) {
      trimmedSnapshot.push('──（離線快照已達容量上限，後方內容已略過）──');
      break;
    }
    trimmedSnapshot.push(line);
    totalChars += line.length + 1;
  }

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeId(),
    board,
    aid,
    title: title || aid || '未命名文章',
    author: String(raw.author || '').trim(),
    time: String(raw.time || '').trim(),
    webUrl: typeof raw.webUrl === 'string' && /^https?:\/\//i.test(raw.webUrl.trim()) ? raw.webUrl.trim() : '',
    note: String(raw.note || '').trim().slice(0, MAX_NOTE_CHARS),
    savedAt: Number.isFinite(raw.savedAt) ? raw.savedAt : Date.now(),
    snapshotLines: trimmedSnapshot,
    hasSnapshot: trimmedSnapshot.length > 0,
  };
}

function buildItemKey(item) {
  const board = normalizeBoard(item.board).toLowerCase();
  const aid = normalizeAid(item.aid).toLowerCase();
  if (aid) return `aid:${board}:${aid}`;
  const title = String(item.title || '').trim().toLowerCase();
  const author = String(item.author || '').trim().toLowerCase();
  return `title:${board}:${author}:${title}`;
}

export class SavedArticlesManager {
  constructor({ storage = null, autoHydrate = true } = {}) {
    this.storage = storage;
    this.items = [];
    this.listeners = [];
    this.ready = Promise.resolve();

    if (autoHydrate) {
      if (!this.storage && typeof localStorage !== 'undefined') {
        try {
          const raw = localStorage.getItem(SAVED_ARTICLES_KEY);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              this.items = parsed.map(normalizeSavedItem).filter(Boolean).slice(0, MAX_SAVED_ARTICLES);
            }
          }
        } catch {}
      }
      this.ready = this.hydrate();
    }
  }

  async hydrate() {
    try {
      const data = this.storage
        ? await this.storage.get(SAVED_ARTICLES_KEY, null)
        : await platformStorage.get(SAVED_ARTICLES_KEY, null);
      if (Array.isArray(data)) {
        this.items = data.map(normalizeSavedItem).filter(Boolean).slice(0, MAX_SAVED_ARTICLES);
        this.notifyChange();
      }
    } catch {
      // Ignore storage unavailable errors (e.g. Node tests without localStorage)
    }
  }

  persist() {
    const snapshot = this.items.map((item) => ({ ...item, snapshotLines: [...(item.snapshotLines || [])] }));
    if (this.storage) {
      return Promise.resolve(this.storage.set(SAVED_ARTICLES_KEY, snapshot)).catch((err) => {
        console.warn('Failed to persist saved articles:', err);
      });
    }
    return platformStorage.set(SAVED_ARTICLES_KEY, snapshot).catch((err) => {
      console.warn('Failed to persist saved articles:', err);
    });
  }

  getAll() {
    return [...this.items].sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  }

  getBoards() {
    const set = new Set();
    for (const item of this.items) {
      if (item.board) set.add(item.board);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }

  findByArticle(article) {
    if (!article) return null;
    const key = buildItemKey(article);
    return this.items.find((item) => buildItemKey(item) === key) || null;
  }

  isSaved(article) {
    return Boolean(this.findByArticle(article));
  }

  saveArticle(article, { note = undefined, snapshotLines = null } = {}) {
    if (!article || (!article.title && !article.aid)) {
      throw new Error('找不到可收藏的文章資訊');
    }
    const lines = Array.isArray(snapshotLines)
      ? snapshotLines
      : buildArticleSnapshotLines(article);
    const existing = this.findByArticle(article);
    if (existing) {
      const updated = normalizeSavedItem({
        ...existing,
        title: article.title || existing.title,
        author: article.author || existing.author,
        board: article.board || existing.board,
        aid: article.aid || existing.aid,
        time: article.time || existing.time,
        webUrl: article.webUrl || existing.webUrl,
        note: note !== undefined ? note : existing.note,
        savedAt: Date.now(),
        snapshotLines: lines.length > 0 ? lines : existing.snapshotLines,
      });
      this.items = this.items.map((item) => (item.id === existing.id ? updated : item));
      void this.persist();
      this.notifyChange();
      return { item: updated, created: false };
    }

    if (this.items.length >= MAX_SAVED_ARTICLES) {
      throw new Error(`文章收藏夾已達上限（${MAX_SAVED_ARTICLES} 篇），請先刪除部分舊收藏`);
    }
    const createdItem = normalizeSavedItem({
      id: makeId(),
      board: article.board,
      aid: article.aid,
      title: article.title,
      author: article.author,
      time: article.time,
      webUrl: article.webUrl,
      note: note || '',
      savedAt: Date.now(),
      snapshotLines: lines,
    });
    if (!createdItem) throw new Error('文章資料格式錯誤');
    this.items = [createdItem, ...this.items];
    void this.persist();
    this.notifyChange();
    return { item: createdItem, created: true };
  }

  updateNote(id, note) {
    const target = this.items.find((item) => item.id === id);
    if (!target) return null;
    const updated = {
      ...target,
      note: String(note ?? '').trim().slice(0, MAX_NOTE_CHARS),
    };
    this.items = this.items.map((item) => (item.id === id ? updated : item));
    void this.persist();
    this.notifyChange();
    return updated;
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.id !== id);
    if (this.items.length === before) return false;
    void this.persist();
    this.notifyChange();
    return true;
  }

  exportAsJSON() {
    return JSON.stringify({
      version: '1.0',
      exportedAt: new Date().toISOString(),
      items: this.getAll(),
    }, null, 2);
  }

  importFromJSON(input, { replace = false } = {}) {
    try {
      const data = typeof input === 'string' ? JSON.parse(input) : input;
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { success: false, error: '匯入格式錯誤' };
      }
      if (!Array.isArray(data.items)) {
        return { success: false, error: '缺少 items 陣列欄位' };
      }
      const next = replace ? [] : [...this.items];
      const byKey = new Map(next.map((item) => [buildItemKey(item), item]));
      let added = 0;

      for (const raw of data.items) {
        const clean = normalizeSavedItem(raw);
        if (!clean) continue;
        const key = buildItemKey(clean);
        if (byKey.has(key)) continue;
        if (next.length >= MAX_SAVED_ARTICLES) {
          return { success: false, error: `合併後超過上限（${MAX_SAVED_ARTICLES} 篇）` };
        }
        next.push(clean);
        byKey.set(key, clean);
        added++;
      }

      this.items = next.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
      void this.persist();
      this.notifyChange();
      return { success: true, added, total: this.items.length };
    } catch (err) {
      return { success: false, error: err?.message || 'JSON 解析失敗' };
    }
  }

  onChange(callback) {
    if (typeof callback === 'function' && !this.listeners.includes(callback)) {
      this.listeners.push(callback);
    }
  }

  removeListener(callback) {
    this.listeners = this.listeners.filter((fn) => fn !== callback);
  }

  notifyChange() {
    for (const listener of [...this.listeners]) {
      try {
        listener(this);
      } catch (err) {
        console.error('SavedArticles listener error:', err);
      }
    }
  }
}

export const savedArticlesManager = new SavedArticlesManager();
