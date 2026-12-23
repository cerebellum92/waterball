import { imagePreview, isImageUrl, normalizeImageUrl, getProxiedImageUrl } from './image_preview.js';
import { blacklistManager } from './blacklist.js';
import { writeClipboardText, openExternalUrl } from './platform.js';
import { userTagsManager, TAG_COLORS } from './user_tags.js';
import { repairBrokenUrl, bbsColumns } from './url_repair.js';
import { extractAidsFromLine, boardFromHeaderLine, filenameToAid, validBoard } from './aid_helper.js';
import { fetchArticleSummary } from './ai_summary_client.js';
import { downloadGalleryItems } from './gallery_downloader.js';

export class ArticleParser {
  static parseNewCommentMeta(metaStr) {
    const trimmed = String(metaStr || '').trim();
    if (!trimmed) return { ip: '', time: '', valid: true };
    const m = trimmed.match(/^(?:(\d{1,3}(?:\.\d{1,3}){3})\s+)?(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s+\d{1,2}:\d{2})$/);
    if (!m) return { ip: '', time: '', valid: false };
    return { ip: m[1] || '', time: m[2] || '', valid: true };
  }

  static parseNewRawCommentLine(line) {
    if (!line || typeof line !== 'string') return null;
    const m = line.match(/^\s*\|([a-zA-Z][a-zA-Z0-9_]{1,11})(!)?\|(.*)\|([^|]*)\|(~)?(\d+)\s*$/);
    if (!m) return null;
    const meta = this.parseNewCommentMeta(m[4]);
    if (!meta.valid) return null;
    return {
      user: m[1],
      isDeleted: Boolean(m[2]),
      content: m[3].trimEnd(),
      ip: meta.ip,
      time: meta.time,
      isEdited: Boolean(m[5]),
      seq: parseInt(m[6], 10),
    };
  }

  static isNewRawCommentHeader(line) {
    return Boolean(this.parseNewRawCommentLine(line));
  }

  static parseNewFormattedCommentHeader(line, { allowNarrow = false } = {}) {
    if (!line || typeof line !== 'string') return null;
    const m = line.match(/^\s{0,2}([a-zA-Z][a-zA-Z0-9_]{1,11})(!)?\s{2,}(?:(\d{1,3}(?:\.\d{1,3}){3})\s+)?(?:(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s+\d{1,2}:\d{2})\s+)?\[(~)?(\d+)\]\s*$/);
    if (!m) return null;
    if (!m[3] && !m[4] && !allowNarrow) return null;
    return {
      user: m[1],
      isDeleted: Boolean(m[2]),
      ip: m[3] || '',
      time: m[4] || '',
      isEdited: Boolean(m[5]),
      seq: parseInt(m[6], 10),
    };
  }

  static isNewCommentDeletedText(text) {
    const trimmed = String(text || '').trim();
    return trimmed === '留言已刪除' || /^留言已移除(?:\s*[（(].*[）)])?/.test(trimmed);
  }

  static parseFromBuf(buf) {
    const rawLines = [];
    for (let r = 0; r < buf.rows; r++) {
      let lineStr = '';
      for (let c = 0; c < buf.cols; c++) {
        const cell = buf.lines[r][c];
        if (!cell) continue;
        if (cell.isTrailByte) continue;
        lineStr += cell.ch || ' ';
      }
      rawLines.push(lineStr.trimEnd());
    }

    return this.parseLines(rawLines, { columns: buf.cols });
  }

  static parseLines(lines, { columns = 80 } = {}) {
    let author = '';
    let title = '';
    let time = '';
    let board = '';
    let articleId = '';
    let webUrl = '';
    const articleUrlCandidates = [];
    let footerStart = -1;
    let reachedPushes = false;

    const bodyBlocks = [];
    const pushList = [];
    let pushStats = { push: 0, boo: 0, arrow: 0, comment: 0 };

    let inHeader = true;
    let activeRawComment = null;
    let activeFormattedComment = null;
    let formattedBaseIndent = 0;

    const appendMediaFromLine = (target, textLine) => {
      if (!textLine) return;
      const seenImg = new Set(target.images.map((x) => x.url));
      for (const img of this.extractImageUrls(textLine)) {
        if (!seenImg.has(img.url)) {
          seenImg.add(img.url);
          target.images.push(img);
        }
      }
      const seenYt = new Set(target.youtubes.map((y) => y.videoId || y.watchUrl));
      for (const yt of this.extractYoutubeUrls(textLine)) {
        const key = yt.videoId || yt.watchUrl;
        if (!seenYt.has(key)) {
          seenYt.add(key);
          target.youtubes.push(yt);
        }
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Detect BBS Article Headers (作者 / 標題 / 時間 / 看板)
      if (inHeader) {
        if (i < 5) board = boardFromHeaderLine(line) || board;
        const authorMatch = line.match(/^\s*作者(?:\s*[:：]\s*|\s+)(.+)/);
        if (authorMatch) {
          const rawAuthor = authorMatch[1].trim();
          const boardSplit = rawAuthor.match(/^(.*?)\s+看板(?:\s*[:：]\s*|\s+《?)([a-zA-Z0-9_-]{1,32})/);
          if (boardSplit) {
            author = boardSplit[1].trim();
            if (!board || board === 'BBS') board = validBoard(boardSplit[2]) || board;
          } else {
            author = rawAuthor;
          }
          continue;
        }
        if (/^\s*標題(?:\s*[:：]\s*|\s+)(.+)/.test(line)) {
          title = line.match(/^\s*標題(?:\s*[:：]\s*|\s+)(.+)/)[1].trim();
          continue;
        }
        if (/^\s*時間(?:\s*[:：]\s*|\s+)(.+)/.test(line)) {
          time = line.match(/^\s*時間(?:\s*[:：]\s*|\s+)(.+)/)[1].trim();
          continue;
        }
        if (/^\s*看板\s*[:：]\s*(.+)/.test(line)) {
          board = line.match(/^\s*看板\s*[:：]\s*(.+)/)[1].trim();
          continue;
        }
        // If empty line or separator line after header, exit header mode
        if (line.trimStart().startsWith('───────────────────') || line.trimStart().startsWith('═══════════════════') || line.trim() === '') {
          inHeader = false;
          continue;
        }
      }

      // Ignore bottom navigation bar lines (e.g. "瀏覽 第 x/y 頁 ( 100%)  目前顯示: 第 01~24 行 (y)回應")
      if (/瀏覽\s+第\s+\d+\/\d+\s+頁/.test(line) || /目前顯示\s*[:：]/.test(line) || /【看板列表】/.test(line)) {
        continue;
      }

      // Only exact standalone footer lines before comments may identify this article.
      // Bare links and quoted/comment text are never navigation identities.
      const rawCommentHeader = this.parseNewRawCommentLine(line);
      if (/^\s*([推噓→])\s+[a-zA-Z0-9_-]+\s*[:：]/.test(line) || rawCommentHeader) reachedPushes = true;
      if (!reachedPushes && /^\s*※\s*發信站\s*[:：]/.test(line)) footerStart = i;
      const explicitUrlMatch = !reachedPushes && line.match(/^\s*※\s*文章網址\s*[:：]\s*(https?:\/\/(?:www\.)?ptt\.cc\/bbs\/([a-zA-Z0-9_-]{1,32})\/(M\.\d{1,10}\.A(?:\.[0-9A-Fa-f]{3})?)\.html)\s*$/i);
      if (explicitUrlMatch && (!board || board === 'BBS' || board.trim().toLowerCase() === explicitUrlMatch[2].toLowerCase())) {
        articleUrlCandidates.push({ url: explicitUrlMatch[1], board: explicitUrlMatch[2], id: explicitUrlMatch[3], line: i });
      }

      // 1a. New PTT raw comment format header: |user|line1|IP MM/DD/YYYY HH:MM|[~]seq
      if (rawCommentHeader) {
        activeFormattedComment = null;
        inHeader = false;
        reachedPushes = true;
        pushStats.comment++;
        const commentObj = {
          sourceLine: i,
          repairColumns: 0,
          floor: rawCommentHeader.seq,
          floorLabel: rawCommentHeader.isEdited ? `~${rawCommentHeader.seq}F` : `${rawCommentHeader.seq}F`,
          commentFormat: 'new-raw',
          commentSeq: rawCommentHeader.seq,
          isEdited: rawCommentHeader.isEdited,
          isDeleted: rawCommentHeader.isDeleted || this.isNewCommentDeletedText(rawCommentHeader.content),
          tag: '留言',
          user: rawCommentHeader.user,
          content: rawCommentHeader.content,
          time: rawCommentHeader.time,
          ip: rawCommentHeader.ip,
          images: this.extractImageUrls(rawCommentHeader.content),
          youtubes: this.extractYoutubeUrls(rawCommentHeader.content),
          endLine: i,
        };
        pushList.push(commentObj);
        activeRawComment = commentObj;
        continue;
      }

      // 1b. New PTT raw comment continuation line: "| line2"
      if (activeRawComment) {
        const rawContMatch = line.match(/^\s*\|(.*)$/);
        if (rawContMatch) {
          const contText = rawContMatch[1].startsWith(' ') ? rawContMatch[1].slice(1) : rawContMatch[1];
          const cleanCont = contText.trimEnd();
          activeRawComment.content += `\n${cleanCont}`;
          activeRawComment.endLine = i;
          activeRawComment.isDeleted = activeRawComment.isDeleted || this.isNewCommentDeletedText(activeRawComment.content);
          appendMediaFromLine(activeRawComment, cleanCont);
          continue;
        }
        activeRawComment = null;
      }

      // Detect Legacy PTT Push Comments (推 / 噓 / →)
      // Format: "推 user: comment message                 08/15 22:30"
      const pushMatch = line.match(/^\s*([推噓→])\s+([a-zA-Z0-9_-]+)\s*[:：]\s*(.*)$/);
      if (pushMatch) {
        activeFormattedComment = null;
        const tag = pushMatch[1];
        const user = pushMatch[2];
        let rest = pushMatch[3].trimEnd();

        // Guard: terminal prompt lines (such as "確定[y/N]:") are not actual in-article pushes
        if (/確定\s*\[[yY]\/[nN]\]|確定要儲存檔案嗎/.test(rest)) {
          continue;
        }

        // Extract trailing IP/Timestamp if present
        let pushTime = '';
        let pushIp = '';
        const timeMatch = rest.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})?\s*(\d{2}\/\d{2}\s+\d{2}:\d{2})$/);
        if (timeMatch) {
          pushIp = timeMatch[1] || '';
          pushTime = timeMatch[2] || '';
          rest = rest.substring(0, timeMatch.index).trimEnd();
        }

        if (tag === '推') pushStats.push++;
        else if (tag === '噓') pushStats.boo++;
        else pushStats.arrow++;

        // Check if push contains image links & YouTube links
        const pushImages = this.extractImageUrls(rest);
        const pushYoutubes = this.extractYoutubeUrls(rest);

        pushList.push({
          sourceLine: i,
          repairColumns: bbsColumns(line.trimEnd()) === columns
            ? columns - bbsColumns(line.slice(0, line.length - pushMatch[3].length))
              - (pushTime ? bbsColumns((pushIp ? pushIp + ' ' : '') + pushTime) + 1 : 0)
            : 0,
          floor: pushList.length + 1,
          tag,
          user,
          content: rest,
          time: pushTime,
          ip: pushIp,
          images: pushImages,
          youtubes: pushYoutubes,
        });
        continue;
      }

      // 2a. New PTT formatted comment header: "user   IP MM/DD/YYYY HH:MM [~N]"
      let hasIndentedNext = false;
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (!nextLine || !nextLine.trim()) continue;
        hasIndentedNext = /^\s+\S/.test(nextLine)
          && !/^\s*※\s/.test(nextLine)
          && !/^\s*[推噓→]\s+[a-zA-Z0-9_-]+\s*[:：]/.test(nextLine);
        break;
      }
      const formattedHeader = this.parseNewFormattedCommentHeader(line, {
        allowNarrow: footerStart >= 0 || reachedPushes || hasIndentedNext,
      });
      if (formattedHeader) {
        inHeader = false;
        reachedPushes = true;
        pushStats.comment++;
        const commentObj = {
          sourceLine: i,
          repairColumns: 0,
          floor: formattedHeader.seq,
          floorLabel: formattedHeader.isEdited ? `~${formattedHeader.seq}F` : `${formattedHeader.seq}F`,
          commentFormat: 'new-formatted',
          commentSeq: formattedHeader.seq,
          isEdited: formattedHeader.isEdited,
          isDeleted: formattedHeader.isDeleted,
          tag: '留言',
          user: formattedHeader.user,
          content: '',
          time: formattedHeader.time,
          ip: formattedHeader.ip,
          images: [],
          youtubes: [],
          endLine: i,
        };
        pushList.push(commentObj);
        activeFormattedComment = commentObj;
        formattedBaseIndent = 0;
        continue;
      }

      // 2b. Indented content lines belonging to the active formatted comment
      if (activeFormattedComment) {
        if (/^\s+\S/.test(line) && !/^\s*※\s/.test(line)) {
          const leadLen = line.match(/^(\s+)/)[1].length;
          if (formattedBaseIndent === 0) formattedBaseIndent = leadLen;
          const cleanLine = line.slice(Math.min(leadLen, formattedBaseIndent)).trimEnd();
          activeFormattedComment.content = activeFormattedComment.content
            ? `${activeFormattedComment.content}\n${cleanLine}`
            : cleanLine;
          activeFormattedComment.endLine = i;
          activeFormattedComment.isDeleted = activeFormattedComment.isDeleted
            || this.isNewCommentDeletedText(activeFormattedComment.content);
          appendMediaFromLine(activeFormattedComment, cleanLine);
          continue;
        }
        activeFormattedComment = null;
      }

      bodyBlocks.push({ type: 'line', text: line, sourceLine: i,
        images: this.extractImageUrls(line), youtubes: this.extractYoutubeUrls(line) });
    }

    const applyRepair = (first, second, repair) => {
      first.repairedCont = repair;
      first.repairNextLine = second.sourceLine;
      second.previousRepair = repair;
      second.repairPreviousLine = first.sourceLine;
      // Replace the incomplete candidate, including a partial Imgur/video ID.
      const replaced = first.content ?? first.text;
      const complete = replaced.slice(0, repair.urlStartCol) + repair.repairedRaw;
      first.images = this.extractImageUrls(complete);
      first.youtubes = this.extractYoutubeUrls(complete);
    };
    for (let n = 0; n < bodyBlocks.length - 1; n++) {
      const first = bodyBlocks[n], second = bodyBlocks[n + 1];
      if (second.sourceLine !== first.sourceLine + 1) continue;
      const repair = repairBrokenUrl(first.text, second.text, null, { columns });
      if (repair) applyRepair(first, second, repair);
    }
    for (let n = 0; n < pushList.length - 1; n++) {
      const first = pushList[n], second = pushList[n + 1];
      if (first.commentFormat || second.commentFormat) continue;
      if (second.sourceLine !== first.sourceLine + 1 || first.user.toLowerCase() !== second.user.toLowerCase()) continue;
      const repair = repairBrokenUrl(first.content, second.content, first.user, { columns: first.repairColumns });
      if (repair) applyRepair(first, second, repair);
    }

    const candidates = articleUrlCandidates.filter(c => c.line > footerStart);
    const identities = new Set(candidates.map(c => `${c.board.toLowerCase()}:${c.id.toUpperCase()}`));
    if (identities.size === 1 && (footerStart >= 0 || board)) {
      const candidate = candidates[0];
      webUrl = candidate.url;
      articleId = candidate.id;
      if (!board || board === 'BBS') board = candidate.board;
    }

    return {
      author: author || 'BBS 使用者',
      title: title || 'BBS 文章',
      time: time || '',
      board: board || 'BBS',
      aidBoard: board || null, // BBS is a display placeholder, never a navigation target.
      aid: articleId ? filenameToAid(articleId) : null,
      articleId: articleId || '',
      webUrl: webUrl || '',
      bodyBlocks,
      pushList,
      pushStats,
    };
  }

  static extractImageUrls(text) {
    if (!text) return [];
    const urlRegex = /https?:\/\/[^\s\x00-\x1f<>"'()]+|(?:www\.|reurl\.cc\/|tinyurl\.com\/|bit\.ly\/|imgur\.com\/|i\.imgur\.com\/)[^\s\x00-\x1f<>"'()]+/gi;
    const matches = text.match(urlRegex) || [];
    const images = [];

    matches.forEach((u) => {
      let cleanUrl = u.replace(/[.,;:!?]+$/, '');
      if (!/^(https?|telnet|ftp):\/\//i.test(cleanUrl)) {
        cleanUrl = 'https://' + cleanUrl;
      }
      if (isImageUrl(cleanUrl)) {
        images.push({
          raw: u,
          url: normalizeImageUrl(cleanUrl),
        });
      }
    });

    return images;
  }

  static extractYoutubeUrls(text) {
    if (!text) return [];
    const ytRegex = /(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^&\s]*&)?v=|shorts\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/gi;
    const matches = [];
    const seen = new Set();
    let m;
    while ((m = ytRegex.exec(text)) !== null) {
      const videoId = m[1];
      if (!seen.has(videoId)) {
        seen.add(videoId);
        matches.push({
          raw: m[0],
          videoId,
          embedUrl: `https://www.youtube.com/embed/${videoId}`,
          thumbnailUrl: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
          watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
        });
      }
    }
    return matches;
  }
}

export class ArticleReaderModal {
  constructor() {
    this.modalEl = null;
    this.lightboxEl = null;
    this.fontSize = 16;
    this.isOpen = false;
    this.currentArticle = null;
    this.imagePreview = imagePreview;
    this.currentHoverPushImg = null;
    this.onEditUserTag = null;
    this.onShowToast = null;
    this.onToggleBookmark = null;
    this.onJumpToAid = null;
    this.isArticleSaved = null;
    this.isSnapshotMode = false;
    this.snapshotMeta = null;
    this.selectedGalleryUrls?.clear?.();
    this.galleryItems = [];
    this.selectedGalleryUrls = new Set();
    this.isDownloadingGallery = false;
    this.galleryDownloader = downloadGalleryItems;
    this.lightboxIndex = -1;
    this.lightboxZoomed = false;
    this.currentFilter = 'all';
    this.pushSearchQuery = '';
    this.highlightedUser = null;
    let savedFontSize = 16;
    try {
      if (typeof localStorage !== 'undefined') {
        const parsed = Number.parseInt(localStorage.getItem('bbsterm_reader_font_size'), 10);
        if (Number.isFinite(parsed) && parsed >= 12 && parsed <= 26) {
          savedFontSize = parsed;
        }
      }
    } catch {}
    this.fontSize = savedFontSize;
    let savedMerge = false;
    try {
      savedMerge = typeof localStorage !== 'undefined' && localStorage.getItem('bbsterm_reader_merge_pushes') === 'true';
    } catch {}
    this.mergeConsecutive = savedMerge;
    this.createDom();

    blacklistManager.onChange(() => {
      if (this.isOpen && this.currentArticle) {
        const scroll = document.getElementById('reader-scroll-container');
        const top = scroll?.scrollTop || 0;
        this.renderArticle(this.currentArticle);
        if (scroll) scroll.scrollTop = top;
      }
    });
  }

  createDom() {
    // 1. Article Reader Modal Container
    const modal = document.createElement('div');
    modal.id = 'article-reader-modal';
    modal.className = 'article-reader-modal hidden';

    modal.innerHTML = `
      <div class="reader-header-bar">
        <div class="reader-nav-left">
          <button id="reader-close-btn" class="btn-reader-close" title="關閉好讀版 (ESC)">✕ 關閉好讀版</button>
          <span id="reader-board-badge" class="reader-board-badge">BBS</span>
        </div>
        <div class="reader-nav-right">
          <div class="font-size-controls">
            <button id="reader-font-dec" title="縮小字體">A-</button>
            <span id="reader-font-val">${this.fontSize}px</span>
            <button id="reader-font-inc" title="放大字體">A+</button>
          </div>
          <button type="button" id="reader-gallery-btn" class="btn-reader-action btn-reader-gallery hidden" title="開啟本篇與推文圖片相簿">🖼️ 相簿 <span id="reader-gallery-count">0</span></button>
          <button type="button" id="reader-bookmark-btn" class="btn-reader-action btn-reader-bookmark" title="收藏此文章並儲存本機離線快照">🔖 收藏</button>
          <button id="reader-live-chat-btn" class="btn-reader-action btn-reader-live-chat" title="切換為實況推文聊天室模式 (即時推文串流)">📺 實況聊天</button>
          <button id="reader-summary-btn" class="btn-reader-action btn-reader-summary" title="使用 AI 生成文章重點與推文懶人包">✨ AI 懶人包</button>
          <button id="reader-jump-push-btn" class="btn-reader-action" title="快速捲動至推文區">💬 跳至留言</button>
          <button id="reader-copy-btn" class="btn-reader-action" title="複製文章連結與內容">📋 複製內容</button>
        </div>
      </div>
      <div class="reader-body-scroll" id="reader-scroll-container">
        <div class="reader-container" id="reader-container">
          <div class="reader-meta-card">
            <h1 id="reader-title" class="reader-title">載入中...</h1>
            <div class="reader-meta-row">
              <div class="meta-item"><span class="meta-label">作者</span> <span id="reader-author" class="meta-val"></span></div>
              <div class="meta-item"><span class="meta-label">時間</span> <span id="reader-time" class="meta-val"></span></div>
            </div>
          </div>
          <div id="reader-snapshot-banner" class="reader-snapshot-banner hidden">
            <div class="reader-snapshot-info">
              <span id="reader-snapshot-text">📦 本機離線快照</span>
              <span id="reader-snapshot-note" class="reader-snapshot-note hidden"></span>
            </div>
            <button type="button" id="reader-snapshot-jump-btn" class="btn-reader-snapshot-jump hidden" title="透過文章代碼跳回 PTT 原文">🎯 跳回 PTT 原文</button>
          </div>
          <div id="reader-ai-summary-card" class="reader-ai-summary-card hidden">
            <div class="summary-card-header">
              <div class="summary-card-title">
                <span class="summary-sparkle">✨</span>
                <span class="summary-title-text">AI 重點懶人包</span>
                <span id="summary-badge" class="summary-badge hidden"></span>
              </div>
              <div class="summary-card-actions">
                <button type="button" id="summary-refresh-btn" class="summary-btn-action" title="強制重新請求 AI 分析">🔄 重新分析</button>
                <button type="button" id="summary-close-btn" class="summary-btn-close" title="收合懶人包">✕</button>
              </div>
            </div>
            <div id="summary-card-body" class="summary-card-body"></div>
          </div>
          <div id="reader-article-content" class="reader-article-content"></div>
          <div id="reader-push-section" class="reader-push-section">
            <div class="push-header">
              <div class="push-title">💬 留言推文區</div>
              <div id="push-stats" class="push-stats"></div>
            </div>
            <div class="push-toolbar">
              <div class="push-filter-tabs">
                <button class="push-filter-btn active" data-filter="all">全部 <span class="filter-count" id="count-all">0</span></button>
                <button class="push-filter-btn filter-up" data-filter="push">🟢 只看推 <span class="filter-count" id="count-push">0</span></button>
                <button class="push-filter-btn filter-down" data-filter="boo">🔴 只看噓 <span class="filter-count" id="count-boo">0</span></button>
                <button class="push-filter-btn filter-arrow" data-filter="arrow">⚪ 只看箭頭 <span class="filter-count" id="count-arrow">0</span></button>
                <button class="push-filter-btn filter-author" data-filter="author">✍️ 只看原PO <span class="filter-count" id="count-author">0</span></button>
              </div>
              <div class="push-tools-right">
                <button type="button" id="push-merge-toggle" class="push-tool-btn" title="合併同作者相鄰連續推文 (例 1F~3F)">🔗 連續推文合併</button>
                <div class="push-search-box">
                  <input type="text" id="push-search-input" placeholder="🔍 搜尋推文內容或鄉民 ID..." />
                </div>
              </div>
            </div>
            <div id="push-tracking-bar" class="push-tracking-bar hidden"></div>
            <div id="push-list" class="push-list"></div>
          </div>
        </div>
      </div>
      <button id="reader-scroll-top-btn" class="reader-floating-btn hidden" title="回到頂端">🔝</button>
    `;

    document.body.appendChild(modal);
    this.modalEl = modal;

    // 2. Lightbox Gallery Modal for zooming & browsing article/push images
    const lightbox = document.createElement('div');
    lightbox.id = 'reader-lightbox';
    lightbox.className = 'reader-lightbox hidden';
    lightbox.innerHTML = `
      <div class="lightbox-backdrop"></div>
      <div class="lightbox-content">
        <div class="lightbox-topbar">
          <div class="lightbox-meta">
            <span id="lightbox-counter" class="lightbox-counter">1 / 1</span>
            <span id="lightbox-source" class="lightbox-source hidden"></span>
          </div>
          <div class="lightbox-actions">
            <button type="button" id="lightbox-select-btn" class="lightbox-tool-btn" title="勾選此圖片以便批次存檔">☐ 勾選</button>
            <button type="button" id="lightbox-select-all-btn" class="lightbox-tool-btn hidden" title="全選或取消全選相簿圖片">全選</button>
            <button type="button" id="lightbox-save-one-btn" class="lightbox-tool-btn" title="下載目前顯示的原圖">💾 存這張</button>
            <button type="button" id="lightbox-save-selected-btn" class="lightbox-tool-btn lightbox-tool-btn-primary hidden" title="下載已勾選的圖片">📦 下載已選 (0)</button>
            <button type="button" id="lightbox-save-all-btn" class="lightbox-tool-btn hidden" title="將相簿所有可見圖片打包為 ZIP 下載">📦 全部存檔</button>
            <button type="button" id="lightbox-zoom-btn" class="lightbox-tool-btn" title="切換放大檢視">🔍 放大</button>
            <button type="button" id="lightbox-open-btn" class="lightbox-tool-btn" title="在瀏覽器開啟原圖">↗ 原圖</button>
            <button type="button" class="lightbox-close" title="關閉 (ESC)" aria-label="關閉">&times;</button>
          </div>
        </div>
        <div class="lightbox-stage">
          <button type="button" id="lightbox-prev-btn" class="lightbox-nav-btn lightbox-prev hidden" title="上一張 (←)" aria-label="上一張">‹</button>
          <div id="lightbox-img-wrap" class="lightbox-img-wrap">
            <img id="lightbox-img" src="" alt="Zoomed image" referrerpolicy="no-referrer" />
          </div>
          <button type="button" id="lightbox-next-btn" class="lightbox-nav-btn lightbox-next hidden" title="下一張 (→)" aria-label="下一張">›</button>
        </div>
        <div id="lightbox-caption" class="lightbox-caption"></div>
        <div id="lightbox-thumbs" class="lightbox-thumbs hidden" aria-label="相簿縮圖列"></div>
      </div>
    `;
    const lightboxImg = lightbox.querySelector('#lightbox-img');
    if (lightboxImg) {
      lightboxImg.onerror = () => {
        if (lightboxImg.dataset.originalSrc && !lightboxImg.dataset.proxyTried) {
          lightboxImg.dataset.proxyTried = 'true';
          lightboxImg.src = getProxiedImageUrl(lightboxImg.dataset.originalSrc);
        }
      };
      lightboxImg.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleLightboxZoom();
      });
    }
    document.body.appendChild(lightbox);
    this.lightboxEl = lightbox;

    // Wire Events
    document.getElementById('reader-close-btn')?.addEventListener('click', () => this.close());
    document.getElementById('reader-font-dec')?.addEventListener('click', () => this.adjustFontSize(-2));
    document.getElementById('reader-font-inc')?.addEventListener('click', () => this.adjustFontSize(2));
    document.getElementById('reader-copy-btn')?.addEventListener('click', () => this.copyArticle());
    document.getElementById('reader-gallery-btn')?.addEventListener('click', () => this.openGallery(0));
    document.getElementById('reader-bookmark-btn')?.addEventListener('click', () => {
      if (this.currentArticle && this.onToggleBookmark) {
        this.onToggleBookmark(this.currentArticle);
        this.updateBookmarkButton();
      }
    });
    document.getElementById('reader-snapshot-jump-btn')?.addEventListener('click', () => {
      const meta = this.snapshotMeta || this.currentArticle;
      if (meta?.aid && meta?.board) {
        this.close();
        this.onJumpToAid?.(`${meta.aid} (${meta.board})`);
      }
    });
    document.getElementById('reader-live-chat-btn')?.addEventListener('click', () => {
      this.onOpenLiveChat?.(this.currentArticle);
    });
    document.getElementById('reader-summary-btn')?.addEventListener('click', () => this.toggleSummary());
    document.getElementById('summary-close-btn')?.addEventListener('click', () => this.hideSummary());
    document.getElementById('summary-refresh-btn')?.addEventListener('click', () => this.loadSummary(true));

    // Jump to push section
    document.getElementById('reader-jump-push-btn')?.addEventListener('click', () => {
      document.getElementById('reader-push-section')?.scrollIntoView({ behavior: 'smooth' });
    });

    // Scroll to top
    const scrollTopBtn = document.getElementById('reader-scroll-top-btn');
    scrollTopBtn?.addEventListener('click', () => {
      document.getElementById('reader-scroll-container')?.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // Toggle scroll to top button and hide floating push hover preview while scrolling
    const scrollContainer = document.getElementById('reader-scroll-container');
    scrollContainer?.addEventListener('scroll', () => {
      this.hidePushHoverPreviewImmediate();
      if (scrollTopBtn) {
        scrollTopBtn.classList.toggle('hidden', scrollContainer.scrollTop < 250);
      }
    });

    // Delegated hover preview for push thumbnails (.push-inline-img); click still opens fullscreen lightbox
    const pushListEl = modal.querySelector('#push-list');
    this.bindPushHoverPreview(pushListEl);

    // Push filter tabs
    modal.querySelectorAll('.push-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        modal.querySelectorAll('.push-filter-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.currentFilter = btn.dataset.filter || 'all';
        this.renderPushList();
      });
    });

    // Push search input
    document.getElementById('push-search-input')?.addEventListener('input', (e) => {
      this.pushSearchQuery = e.target.value.trim();
      this.renderPushList();
    });

    // Push merge toggle button
    const mergeToggleBtn = document.getElementById('push-merge-toggle');
    if (mergeToggleBtn) {
      mergeToggleBtn.classList.toggle('active', Boolean(this.mergeConsecutive));
      mergeToggleBtn.addEventListener('click', () => {
        this.mergeConsecutive = !this.mergeConsecutive;
        mergeToggleBtn.classList.toggle('active', Boolean(this.mergeConsecutive));
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem('bbsterm_reader_merge_pushes', this.mergeConsecutive ? 'true' : 'false');
          }
        } catch {}
        this.renderPushList();
      });
    }

    this.lightboxEl.addEventListener('click', (e) => {
      if (e.target.classList.contains('lightbox-backdrop') || e.target.classList.contains('lightbox-close')) {
        this.closeLightbox();
      }
    });

    lightbox.querySelector('#lightbox-prev-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.navigateLightbox(-1);
    });
    lightbox.querySelector('#lightbox-next-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.navigateLightbox(1);
    });
    lightbox.querySelector('#lightbox-select-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleGallerySelection();
    });
    lightbox.querySelector('#lightbox-select-all-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleSelectAllGallery();
    });
    lightbox.querySelector('#lightbox-save-one-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.downloadGallerySelection('current');
    });
    lightbox.querySelector('#lightbox-save-selected-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.downloadGallerySelection('selected');
    });
    lightbox.querySelector('#lightbox-save-all-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.downloadGallerySelection('all');
    });
    lightbox.querySelector('#lightbox-zoom-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleLightboxZoom();
    });
    lightbox.querySelector('#lightbox-open-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const current = this.galleryItems?.[this.lightboxIndex];
      if (current?.url) {
        openExternalUrl(current.url).catch(console.error);
      }
    });

    // Keyboard navigation for lightbox gallery & closing reader
    window.addEventListener('keydown', (e) => {
      if (!this.isOpen) return;
      const lightboxOpen = Boolean(this.lightboxEl && !this.lightboxEl.classList.contains('hidden'));
      if (lightboxOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.closeLightbox();
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          e.stopPropagation();
          this.navigateLightbox(-1);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          this.navigateLightbox(1);
        }
        return;
      }
      if (e.key === 'Escape') {
        this.close();
      }
    });

    this.applyFontSize();
  }

  applyFontSize() {
    const fontVal = document.getElementById('reader-font-val');
    if (fontVal) fontVal.textContent = `${this.fontSize}px`;

    const container = document.getElementById('reader-container')
      || document.getElementById('reader-scroll-container')?.querySelector?.('.reader-container')
      || document.querySelector?.('.reader-container');
    if (container) {
      if (container.style?.setProperty) {
        container.style.setProperty('--reader-font-size', `${this.fontSize}px`);
      } else if (container.style) {
        container.style['--reader-font-size'] = `${this.fontSize}px`;
      }
    }

    const content = document.getElementById('reader-article-content');
    if (content) {
      content.style.fontSize = `${this.fontSize}px`;
    }

    const summaryCard = document.getElementById('reader-ai-summary-card');
    if (summaryCard) {
      if (summaryCard.style?.setProperty) {
        summaryCard.style.setProperty('--reader-font-size', `${this.fontSize}px`);
      } else if (summaryCard.style) {
        summaryCard.style['--reader-font-size'] = `${this.fontSize}px`;
      }
    }
  }

  adjustFontSize(delta) {
    this.fontSize = Math.max(12, Math.min(26, this.fontSize + delta));
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('bbsterm_reader_font_size', String(this.fontSize));
      }
    } catch {}
    this.applyFontSize();
  }

  getHoverPreview() {
    return this.imagePreview || imagePreview;
  }

  hidePushHoverPreviewImmediate() {
    this.currentHoverPushImg = null;
    this.getHoverPreview()?.hideImmediate?.();
  }

  bindPushHoverPreview(pushListEl) {
    if (!pushListEl || typeof pushListEl.addEventListener !== 'function') return;

    const findPushImg = (target) => {
      if (!target) return null;
      if (target.classList?.contains?.('push-inline-img')) return target;
      return target.closest?.('.push-inline-img') || null;
    };

    const getCoords = (e, el) => {
      if (typeof e?.clientX === 'number' && typeof e?.clientY === 'number') {
        return { x: e.clientX, y: e.clientY };
      }
      const rect = el?.getBoundingClientRect?.();
      if (rect) {
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      return { x: 200, y: 200 };
    };

    pushListEl.addEventListener('mouseover', (e) => {
      if (!this.isOpen) return;
      const img = findPushImg(e?.target);
      if (!img || img.classList?.contains?.('push-img-broken')) return;
      const previewUrl = img.dataset?.previewUrl || img.src;
      if (!previewUrl) return;
      if (this.currentHoverPushImg !== img) {
        this.currentHoverPushImg = img;
        const { x, y } = getCoords(e, img);
        const anchorRect = img.getBoundingClientRect?.() || null;
        this.getHoverPreview()?.show?.(previewUrl, x, y, { large: true, anchorRect });
      }
    });

    pushListEl.addEventListener('mouseout', (e) => {
      if (!this.currentHoverPushImg) return;
      const img = findPushImg(e?.target);
      if (img && img === this.currentHoverPushImg && !img.contains?.(e?.relatedTarget)) {
        this.currentHoverPushImg = null;
        this.getHoverPreview()?.hide?.();
      }
    });

    pushListEl.addEventListener('mouseleave', () => {
      if (this.currentHoverPushImg) {
        this.currentHoverPushImg = null;
        this.getHoverPreview()?.hide?.();
      }
    });
  }

  collectVisibleGalleryImages() {
    const article = this.currentArticle;
    if (!article) return [];

    const items = [];
    const seen = new Set();
    const addUrl = (imgObj, meta) => {
      if (!imgObj?.url) return;
      let validUrl;
      try {
        const parsed = new URL(imgObj.url);
        if (!['http:', 'https:'].includes(parsed.protocol)) return;
        validUrl = parsed.href;
      } catch { return; }
      if (seen.has(validUrl)) return;
      seen.add(validUrl);
      items.push({
        url: validUrl,
        raw: imgObj.raw || validUrl,
        ...meta,
      });
    };

    const mode = blacklistManager.getMode();
    const authorUser = article.author ? article.author.split('(')[0].trim() : '';
    const isAuthorBlacklisted = authorUser ? blacklistManager.isBlacklisted(authorUser) : false;
    const matchedTitleKw = blacklistManager.isKeywordBlacklisted(article.title);
    const isArticleBlacklisted = isAuthorBlacklisted || Boolean(matchedTitleKw);

    // Body images are excluded when article body is masked/hidden and not yet revealed.
    const bodyVisible = !isArticleBlacklisted || mode === 'dim' || Boolean(this.articleBodyRevealed);
    if (bodyVisible) {
      for (const block of article.bodyBlocks || []) {
        for (const imgObj of block.images || []) {
          addUrl(imgObj, { section: 'body', sourceLabel: '本文圖片', floor: null, user: authorUser });
        }
      }
    }

    // Push images follow current push filters and strict blacklist visibility rules.
    const list = this.getFilteredPushGroups(article);
    const blacklistByGroup = new Map(list.map((group) => [group, this.getPushGroupBlacklist(group)]));
    const visibleBySourceLine = new Map();
    for (const p of list) {
      for (const sub of (p.pushes || [p])) {
        visibleBySourceLine.set(sub.sourceLine, p);
      }
    }
    const repairVisible = (partnerLine) => {
      const partner = visibleBySourceLine.get(partnerLine);
      if (!partner) return false;
      const blocked = blacklistByGroup.get(partner)?.isPushBlacklisted;
      return !blocked || mode === 'dim' || (mode === 'mask' && this.isPushGroupRevealed(partner));
    };

    for (const group of list) {
      const bl = blacklistByGroup.get(group);
      const revealed = bl.isPushBlacklisted && mode === 'mask' ? this.isPushGroupRevealed(group) : false;
      if (bl.isPushBlacklisted && mode === 'hide') continue;
      if (bl.isPushBlacklisted && mode === 'mask' && !revealed) continue;

      const pushes = group.pushes || [group];
      for (const sub of pushes) {
        const forwardRepair = sub.repairedCont && repairVisible(sub.repairNextLine) ? sub.repairedCont : null;
        if (sub.repairedCont && !forwardRepair) continue;
        const floorText = sub.floor != null ? `第 ${sub.floor} 樓 · ` : '';
        const sourceLabel = `${floorText}${sub.user || group.user || ''}`.trim() || '推文圖片';
        for (const imgObj of sub.images || []) {
          addUrl(imgObj, { section: 'push', sourceLabel, floor: sub.floor ?? null, user: sub.user || group.user || '' });
        }
      }
    }

    return items;
  }

  getFilteredPushGroups(article = this.currentArticle) {
    if (!article) return [];
    const authorUser = article.author ? article.author.split('(')[0].trim().toLowerCase() : '';
    let rawList = article.pushList || [];
    if (this.currentFilter === 'push') rawList = rawList.filter((p) => p.tag === '推');
    else if (this.currentFilter === 'boo') rawList = rawList.filter((p) => p.tag === '噓');
    else if (this.currentFilter === 'arrow') rawList = rawList.filter((p) => p.tag === '→' || p.tag === '留言');
    else if (this.currentFilter === 'author') rawList = rawList.filter((p) => p.user.trim().toLowerCase() === authorUser);
    let list = this.mergeConsecutive
      ? this.groupConsecutivePushes(rawList)
      : rawList;
    if (this.pushSearchQuery) {
      const q = this.pushSearchQuery.toLowerCase();
      list = list.filter((p) =>
        p.user.toLowerCase().includes(q) ||
        p.content.toLowerCase().includes(q)
      );
    }
    return list;
  }

  updateGalleryButton() {
    const btn = document.getElementById('reader-gallery-btn');
    const countEl = document.getElementById('reader-gallery-count');
    if (!btn) return;
    const count = this.collectVisibleGalleryImages().length;
    if (countEl) countEl.textContent = String(count);
    btn.classList.toggle('hidden', count === 0);
  }

  updateBookmarkButton() {
    const btn = document.getElementById('reader-bookmark-btn');
    if (!btn) return;
    const saved = Boolean(this.currentArticle && this.isArticleSaved?.(this.currentArticle));
    btn.classList.toggle('active', saved);
    btn.textContent = saved ? '🔖 已收藏' : '🔖 收藏';
    btn.title = saved ? '點擊管理或移除收藏' : '收藏此文章並儲存本機離線快照';
  }

  openGallery(startIndex = 0) {
    const items = this.collectVisibleGalleryImages();
    if (items.length === 0) {
      this.onShowToast?.('目前沒有可顯示的圖片');
      return;
    }
    this.galleryItems = items;
    this.setLightboxIndex(startIndex);
    this.lightboxEl?.classList.remove('hidden');
  }

  openLightbox(url) {
    this.hidePushHoverPreviewImmediate();
    const items = this.collectVisibleGalleryImages();
    let idx = items.findIndex((item) => item.url === url);
    if (idx < 0 && url) {
      try {
        const norm = new URL(url).href;
        idx = items.findIndex((item) => item.url === norm);
      } catch {}
    }
    if (idx >= 0) {
      this.galleryItems = items;
      this.setLightboxIndex(idx);
    } else {
      this.galleryItems = [{ url, raw: url, sourceLabel: '', section: 'single' }];
      this.setLightboxIndex(0);
    }
    this.lightboxEl?.classList.remove('hidden');
  }

  navigateLightbox(delta) {
    const total = this.galleryItems?.length || 0;
    if (total <= 1) return;
    const next = (this.lightboxIndex + delta + total) % total;
    this.setLightboxIndex(next);
  }

  setLightboxIndex(index) {
    const items = this.galleryItems || [];
    if (items.length === 0) return;
    const clamped = Math.max(0, Math.min(items.length - 1, index));
    this.lightboxIndex = clamped;
    const item = items[clamped];

    this.lightboxZoomed = false;
    const wrap = document.getElementById('lightbox-img-wrap');
    wrap?.classList.remove('is-zoomed');
    const zoomBtn = document.getElementById('lightbox-zoom-btn');
    if (zoomBtn) zoomBtn.textContent = '🔍 放大';

    const img = document.getElementById('lightbox-img');
    if (img) {
      img.classList.remove('is-zoomed');
      img.dataset.originalSrc = item.url;
      img.dataset.proxyTried = '';
      img.referrerPolicy = 'no-referrer';
      img.src = item.url;
    }

    const caption = document.getElementById('lightbox-caption');
    if (caption) caption.textContent = item.raw || item.url;

    const counter = document.getElementById('lightbox-counter');
    if (counter) counter.textContent = `${clamped + 1} / ${items.length}`;

    const source = document.getElementById('lightbox-source');
    if (source) {
      if (item.sourceLabel) {
        source.textContent = item.sourceLabel;
        source.classList.remove('hidden');
      } else {
        source.textContent = '';
        source.classList.add('hidden');
      }
    }

    const prevBtn = document.getElementById('lightbox-prev-btn');
    const nextBtn = document.getElementById('lightbox-next-btn');
    const hasMany = items.length > 1;
    prevBtn?.classList.toggle('hidden', !hasMany);
    nextBtn?.classList.toggle('hidden', !hasMany);

    this.renderLightboxThumbs();
    this.updateGallerySelectionUi();
  }

  toggleGallerySelection(url = null) {
    this.selectedGalleryUrls ||= new Set();
    const targetUrl = url || this.galleryItems?.[this.lightboxIndex]?.url;
    if (!targetUrl) return false;
    let selected;
    if (this.selectedGalleryUrls.has(targetUrl)) {
      this.selectedGalleryUrls.delete(targetUrl);
      selected = false;
    } else {
      this.selectedGalleryUrls.add(targetUrl);
      selected = true;
    }
    this.updateGallerySelectionUi();
    return selected;
  }

  toggleSelectAllGallery() {
    this.selectedGalleryUrls ||= new Set();
    const items = this.galleryItems || [];
    if (items.length === 0) return false;
    const allSelected = items.every((item) => this.selectedGalleryUrls.has(item.url));
    if (allSelected) {
      this.selectedGalleryUrls.clear();
    } else {
      for (const item of items) this.selectedGalleryUrls.add(item.url);
    }
    this.updateGallerySelectionUi();
    return !allSelected;
  }

  updateGallerySelectionUi() {
    const selected = this.selectedGalleryUrls || new Set();
    const items = this.galleryItems || [];
    const currentUrl = items[this.lightboxIndex]?.url || '';
    const hasMany = items.length > 1;

    // Only count selections that still exist in the current visible gallery
    const visibleUrls = new Set(items.map((item) => item.url));
    let selectedCount = 0;
    for (const u of selected) {
      if (visibleUrls.has(u)) selectedCount++;
    }
    const allSelected = hasMany && selectedCount === items.length;

    const selectBtn = document.getElementById('lightbox-select-btn');
    if (selectBtn) {
      const isCurSelected = Boolean(currentUrl && selected.has(currentUrl));
      selectBtn.textContent = isCurSelected ? '☑ 已勾選' : '☐ 勾選';
      selectBtn.classList.toggle('is-active', isCurSelected);
      selectBtn.disabled = Boolean(this.isDownloadingGallery);
    }

    const selectAllBtn = document.getElementById('lightbox-select-all-btn');
    if (selectAllBtn) {
      selectAllBtn.classList.toggle('hidden', !hasMany);
      selectAllBtn.textContent = allSelected ? '取消全選' : '全選';
      selectAllBtn.disabled = Boolean(this.isDownloadingGallery);
    }

    const saveOneBtn = document.getElementById('lightbox-save-one-btn');
    if (saveOneBtn && !this.isDownloadingGallery) {
      saveOneBtn.textContent = '💾 存這張';
      saveOneBtn.disabled = !currentUrl;
    } else if (saveOneBtn) {
      saveOneBtn.disabled = true;
    }

    const saveSelectedBtn = document.getElementById('lightbox-save-selected-btn');
    if (saveSelectedBtn) {
      saveSelectedBtn.classList.toggle('hidden', selectedCount === 0);
      if (!this.isDownloadingGallery) {
        saveSelectedBtn.textContent = selectedCount === 1
          ? '💾 下載已選 (1)'
          : `📦 下載已選 (${selectedCount})`;
      }
      saveSelectedBtn.disabled = Boolean(this.isDownloadingGallery) || selectedCount === 0;
    }

    const saveAllBtn = document.getElementById('lightbox-save-all-btn');
    if (saveAllBtn) {
      saveAllBtn.classList.toggle('hidden', !hasMany);
      if (!this.isDownloadingGallery) {
        saveAllBtn.textContent = `📦 全部存檔 (${items.length})`;
      }
      saveAllBtn.disabled = Boolean(this.isDownloadingGallery);
    }

    const thumbsEl = document.getElementById('lightbox-thumbs');
    if (thumbsEl && Array.isArray(thumbsEl.children)) {
      thumbsEl.children.forEach((btn, idx) => {
        const item = items[idx];
        const isSel = Boolean(item && selected.has(item.url));
        btn.classList?.toggle?.('is-selected', isSel);
        const check = btn.querySelector?.('.lightbox-thumb-check');
        if (check?.setAttribute) check.setAttribute('aria-checked', isSel ? 'true' : 'false');
      });
    }
  }

  async downloadGallerySelection(scope = 'current') {
    if (this.isDownloadingGallery) return null;

    // Re-filter against currently visible (non-masked / non-hidden) images so
    // blacklisted images can never be downloaded even if previously selected.
    const visible = this.collectVisibleGalleryImages();
    const visibleUrlSet = new Set(visible.map((item) => item.url));
    let targets = [];
    if (scope === 'current') {
      const current = this.galleryItems?.[this.lightboxIndex];
      if (current && (visibleUrlSet.has(current.url) || current.section === 'single')) {
        targets = [current];
      }
    } else if (scope === 'selected') {
      const selected = this.selectedGalleryUrls || new Set();
      targets = visible.filter((item) => selected.has(item.url));
    } else if (scope === 'all') {
      targets = visible;
    }

    if (targets.length === 0) {
      this.onShowToast?.(scope === 'selected' ? '請先勾選要下載的圖片' : '目前沒有可下載的圖片');
      return null;
    }

    const activeBtnId = scope === 'selected'
      ? 'lightbox-save-selected-btn'
      : scope === 'all'
        ? 'lightbox-save-all-btn'
        : 'lightbox-save-one-btn';
    const activeBtn = document.getElementById(activeBtnId);

    this.isDownloadingGallery = true;
    this.updateGallerySelectionUi();
    if (activeBtn) {
      activeBtn.textContent = targets.length > 1 ? `下載中 0 / ${targets.length}...` : '下載中...';
    }

    try {
      const downloader = this.galleryDownloader || downloadGalleryItems;
      const result = await downloader(targets, {
        article: this.currentArticle,
        onProgress: ({ done, total }) => {
          if (activeBtn && total > 1) {
            activeBtn.textContent = `下載中 ${done} / ${total}...`;
          }
        },
      });
      const skipNote = result.failed > 0 ? `（略過 ${result.failed} 張失效圖片）` : '';
      if (result.mode === 'zip') {
        this.onShowToast?.(`✅ 已打包下載 ${result.saved} 張圖片：${result.filename}${skipNote}`);
      } else {
        this.onShowToast?.(`✅ 已下載圖片：${result.filename}${skipNote}`);
      }
      return result;
    } catch (err) {
      this.onShowToast?.(`⚠️ 下載失敗：${err?.message || err}`);
      return null;
    } finally {
      this.isDownloadingGallery = false;
      this.updateGallerySelectionUi();
    }
  }

  renderLightboxThumbs() {
    const thumbsEl = document.getElementById('lightbox-thumbs');
    if (!thumbsEl) return;
    const items = this.galleryItems || [];
    if (items.length <= 1) {
      thumbsEl.classList.add('hidden');
      thumbsEl.innerHTML = '';
      return;
    }
    thumbsEl.classList.remove('hidden');
    if (typeof document.createElement !== 'function') return;

    const selected = this.selectedGalleryUrls || new Set();
    const nodes = items.map((item, idx) => {
      const isSelected = selected.has(item.url);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `lightbox-thumb${idx === this.lightboxIndex ? ' active' : ''}${isSelected ? ' is-selected' : ''}`;
      btn.title = `${idx + 1}. ${item.sourceLabel || item.raw || item.url}`;
      const thumbImg = document.createElement('img');
      thumbImg.src = item.url;
      thumbImg.alt = item.sourceLabel || `圖片 ${idx + 1}`;
      thumbImg.loading = 'lazy';
      thumbImg.referrerPolicy = 'no-referrer';
      thumbImg.onerror = () => {
        if (!thumbImg.dataset.proxyTried) {
          thumbImg.dataset.proxyTried = 'true';
          thumbImg.src = getProxiedImageUrl(item.url);
        }
      };
      const check = document.createElement('span');
      check.className = 'lightbox-thumb-check';
      check.textContent = '✓';
      check.title = '勾選／取消勾選此圖片';
      check.setAttribute?.('role', 'checkbox');
      check.setAttribute?.('aria-checked', isSelected ? 'true' : 'false');
      check.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleGallerySelection(item.url);
      });
      btn.appendChild(thumbImg);
      btn.appendChild(check);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setLightboxIndex(idx);
      });
      return btn;
    });
    if (thumbsEl.replaceChildren) thumbsEl.replaceChildren(...nodes);
    else {
      thumbsEl.innerHTML = '';
      nodes.forEach((n) => thumbsEl.appendChild(n));
    }
    const activeThumb = nodes[this.lightboxIndex];
    activeThumb?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  }

  toggleLightboxZoom() {
    this.lightboxZoomed = !this.lightboxZoomed;
    const wrap = document.getElementById('lightbox-img-wrap');
    const img = document.getElementById('lightbox-img');
    const zoomBtn = document.getElementById('lightbox-zoom-btn');
    wrap?.classList.toggle('is-zoomed', this.lightboxZoomed);
    img?.classList.toggle('is-zoomed', this.lightboxZoomed);
    if (zoomBtn) zoomBtn.textContent = this.lightboxZoomed ? '🔎 還原' : '🔍 放大';
  }

  closeLightbox() {
    this.lightboxEl?.classList.add('hidden');
    this.lightboxZoomed = false;
    this.lightboxIndex = -1;
    this.galleryItems = [];
    this.selectedGalleryUrls?.clear?.();
    document.getElementById('lightbox-img-wrap')?.classList.remove('is-zoomed');
    const img = document.getElementById('lightbox-img');
    if (img) {
      img.classList.remove('is-zoomed');
      img.src = '';
      img.dataset.originalSrc = '';
      img.dataset.proxyTried = '';
    }
  }

  copyArticle() {
    const title = document.getElementById('reader-title')?.textContent || '';
    const author = document.getElementById('reader-author')?.textContent || '';
    const content = document.getElementById('reader-article-content')?.innerText || '';
    const textToCopy = `【${title}】\n作者: ${author}\n\n${content}`;
    writeClipboardText(textToCopy).then(() => {
      const btn = document.getElementById('reader-copy-btn');
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = '✅ 已複製！';
        setTimeout(() => { btn.textContent = orig; }, 1800);
      }
    });
  }

  getScreenLines(buf) {
    const rawLines = [];
    for (let r = 0; r < buf.rows; r++) {
      let lineStr = '';
      for (let c = 0; c < buf.cols; c++) {
        const cell = buf.lines[r][c];
        if (!cell || cell.isTrailByte) continue;
        lineStr += cell.ch || ' ';
      }
      rawLines.push(lineStr.trimEnd());
    }
    return rawLines;
  }

  isArticleScreen(lines) {
    const headerCheck = lines.slice(0, 5).some((l) => /^\s*(?:作者(?:\s*[:：]\s*|\s+)|標題(?:\s*[:：]\s*|\s+)|看板(?:\s*[:：]\s*|\s+))/.test(l) || boardFromHeaderLine(l) !== null);
    const footerCheck = lines.slice(20, 24).some((l) => /瀏覽\s+第\s+\d+\/\d+\s+頁|目前顯示\s*[:：]|\(\s*\d+%\)|\(y\)回應|\(F\)轉寄|※\s*文章網址/.test(l));
    return headerCheck || footerCheck;
  }

  waitForBufferUpdate(tab, timeoutMs = 400) {
    return new Promise((resolve) => {
      let resolved = false;
      const orig = tab.buf.onUpdate;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          tab.buf.onUpdate = orig;
          resolve();
        }
      }, timeoutMs);

      tab.buf.onUpdate = () => {
        if (orig) orig();
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          tab.buf.onUpdate = orig;
          setTimeout(resolve, 40); // small delay to let full ANSI burst settle
        }
      };
    });
  }

  async crawlFullArticle(tab, onProgress, onPageLines, options = {}) {
    if (!this.sendToTab || !this.getConnectionSession) throw new Error('文章傳輸介面尚未初始化');
    const shouldContinue = typeof options?.shouldContinue === 'function'
      ? options.shouldContinue
      : () => this.isOpen !== false;
    const session = await this.getConnectionSession(tab.id);
    const send = data => this.sendToTab(tab.id, data, session);
    const allLinesMap = new Map(); // lineIndex -> text
    const fallbackLines = [];

    // Rewind to top: Send Home key ('\x1b[1~')
    const updatePromise = this.waitForBufferUpdate(tab, 400);
    await send('\x1b[1~');
    await updatePromise;

    let pageCount = 0;
    let consecutiveUnchanged = 0;
    let lastScreenHash = '';

    while (pageCount < 100) {
      if (!shouldContinue()) break;
      pageCount++;
      const screen = this.getScreenLines(tab.buf);
      const contentRows = screen.slice(0, 23); // lines 0..22

      // Check footer for line range (e.g. "目前顯示: 第 01~23 行" or "第 21~43 行")
      let lineRangeFound = false;
      for (let r = 23; r >= 20; r--) {
        const line = screen[r] || '';
        const lineMatch = line.match(/目前顯示\s*[:：]?\s*第\s*0*(\d+)\s*[~～-]\s*0*(\d+)\s*行/);
        if (lineMatch) {
          const startNum = parseInt(lineMatch[1], 10);
          contentRows.forEach((txt, idx) => {
            allLinesMap.set(startNum + idx, txt);
          });
          lineRangeFound = true;
          break;
        }
      }

      if (!lineRangeFound) {
        // Fallback to overlap merging if line numbers not in footer
        if (fallbackLines.length === 0) {
          fallbackLines.push(...contentRows);
        } else {
          let overlap = 0;
          for (let check = Math.min(fallbackLines.length, 14); check >= 2; check--) {
            const tail = fallbackLines.slice(fallbackLines.length - check).join('\n');
            const head = contentRows.slice(0, check).join('\n');
            if (tail === head) {
              overlap = check;
              break;
            }
          }
          fallbackLines.push(...contentRows.slice(overlap));
        }
      }

      const currentAccumulatedLines = allLinesMap.size > 0
        ? Array.from(allLinesMap.keys()).sort((a, b) => a - b).map(k => allLinesMap.get(k))
        : [...fallbackLines];

      const totalLinesCount = currentAccumulatedLines.length;
      onProgress?.(pageCount, totalLinesCount);

      // Check end of article condition
      const footer = screen[23] || screen[22] || '';
      const pageMatch = footer.match(/瀏覽\s+第\s+(\d+)\/(\d+)\s+頁/);
      let isLastPage = false;
      if (pageMatch) {
        const currP = parseInt(pageMatch[1], 10);
        const totalP = parseInt(pageMatch[2], 10);
        if (currP >= totalP) isLastPage = true;
      }
      if (footer.includes('100%') || isLastPage) {
        isLastPage = true;
      }

      const currentHash = contentRows.join('\n');
      if (currentHash === lastScreenHash) {
        consecutiveUnchanged++;
        if (consecutiveUnchanged >= 2) {
          isLastPage = true;
        }
      } else {
        consecutiveUnchanged = 0;
      }
      lastScreenHash = currentHash;

      // Progressive update callback for streaming UI rendering
      if (onPageLines) {
        onPageLines(currentAccumulatedLines, { pageCount, isLastPage });
      }

      if (isLastPage) {
        break;
      }

      // Send Space / PageDown and wait for buffer update event from BBS
      const waitNext = this.waitForBufferUpdate(tab, 350);
      await send(' ');
      await waitNext;
    }

    if (allLinesMap.size > 0) {
      const sortedKeys = Array.from(allLinesMap.keys()).sort((a, b) => a - b);
      return sortedKeys.map((k) => allLinesMap.get(k));
    }

    return fallbackLines;
  }

  clearPushSection() {
    this._pendingAutoSummary = false;
    this.hideSummary();
    this.summaryLoadedFor = null;
    const body = document.getElementById('summary-card-body');
    if (body) body.innerHTML = '';
    const badge = document.getElementById('summary-badge');
    if (badge) {
      badge.className = 'summary-badge hidden';
      badge.textContent = '';
    }
    const summaryBtn = document.getElementById('reader-summary-btn');
    if (summaryBtn) summaryBtn.classList.remove('loading');

    this.currentArticle = null;
    this.revealedPushes = new Set();
    this.articleBodyRevealed = false;
    this.highlightedUser = null;
    this.pushSearchQuery = '';
    this.currentFilter = 'all';
    this._renderedBodyKey = null;
    this._renderedPushCount = -1;
    this._renderedPushKeys = [];
    this._renderedPushListEl = null;
    this._renderedPushEmpty = false;
    this.isCrawling = false;
    this.isSnapshotMode = false;
    this.snapshotMeta = null;
    this.selectedGalleryUrls?.clear?.();

    const snapshotBanner = document.getElementById('reader-snapshot-banner');
    snapshotBanner?.classList.add('hidden');
    document.getElementById('reader-live-chat-btn')?.classList.remove('hidden');
    this.updateGalleryButton();
    this.updateBookmarkButton();

    const searchInput = document.getElementById('push-search-input');
    if (searchInput) searchInput.value = '';

    const modal = this.modalEl;
    if (modal && modal.querySelectorAll) {
      modal.querySelectorAll('.push-filter-btn').forEach((b) => {
        if (b.dataset?.filter === 'all') b.classList.add('active');
        else b.classList.remove('active');
      });
    }

    const pushListEl = document.getElementById('push-list');
    if (pushListEl) pushListEl.innerHTML = '';

    const pushStatsEl = document.getElementById('push-stats');
    if (pushStatsEl) pushStatsEl.innerHTML = '';

    const trackingBar = document.getElementById('push-tracking-bar');
    if (trackingBar) {
      trackingBar.classList.add('hidden');
      trackingBar.innerHTML = '';
    }

    const countAll = document.getElementById('count-all');
    const countPush = document.getElementById('count-push');
    const countBoo = document.getElementById('count-boo');
    const countArrow = document.getElementById('count-arrow');
    const countAuthor = document.getElementById('count-author');
    if (countAll) countAll.textContent = '0';
    if (countPush) countPush.textContent = '0';
    if (countBoo) countBoo.textContent = '0';
    if (countArrow) countArrow.textContent = '0';
    if (countAuthor) countAuthor.textContent = '0';
  }

  openSnapshot(savedItem) {
    if (!savedItem || !Array.isArray(savedItem.snapshotLines) || savedItem.snapshotLines.length === 0) {
      this.onShowToast?.('此收藏項目沒有本機離線快照');
      return false;
    }
    this.modalEl?.classList.remove('hidden');
    this.isOpen = true;
    this.applyFontSize();
    this.clearPushSection();
    this.isSnapshotMode = true;
    this.snapshotMeta = savedItem;

    const scrollContainer = document.getElementById('reader-scroll-container');
    if (scrollContainer) scrollContainer.scrollTop = 0;

    const parsed = ArticleParser.parseLines(savedItem.snapshotLines);
    const article = {
      ...parsed,
      title: savedItem.title || parsed.title,
      author: savedItem.author || parsed.author,
      board: savedItem.board || parsed.board,
      aidBoard: savedItem.board || parsed.aidBoard,
      aid: savedItem.aid || parsed.aid,
      webUrl: savedItem.webUrl || parsed.webUrl,
    };

    const banner = document.getElementById('reader-snapshot-banner');
    const bannerText = document.getElementById('reader-snapshot-text');
    const bannerNote = document.getElementById('reader-snapshot-note');
    const jumpBtn = document.getElementById('reader-snapshot-jump-btn');
    if (banner) banner.classList.remove('hidden');
    if (bannerText) {
      const savedDate = savedItem.savedAt
        ? new Date(savedItem.savedAt).toLocaleString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '';
      bannerText.textContent = `📦 本機離線快照${savedDate ? `（收藏於 ${savedDate}）` : ''}`;
    }
    if (bannerNote) {
      if (savedItem.note) {
        bannerNote.textContent = `備註：${savedItem.note}`;
        bannerNote.classList.remove('hidden');
      } else {
        bannerNote.textContent = '';
        bannerNote.classList.add('hidden');
      }
    }
    jumpBtn?.classList.toggle('hidden', !(savedItem.aid && savedItem.board));
    document.getElementById('reader-live-chat-btn')?.classList.add('hidden');

    this.renderArticle(article, { isStreaming: false, isLastPage: true });
    return true;
  }

  async open(tab, options = {}) {
    if (!tab || !tab.buf) return;

    const autoSummary = Boolean(options && typeof options === 'object' && options.autoSummary === true);
    this.modalEl.classList.remove('hidden');
    this.isOpen = true;
    this.applyFontSize();
    this.clearPushSection();

    if (autoSummary) {
      this._pendingAutoSummary = true;
      this.showPendingSummaryLoading();
    }

    const titleEl = document.getElementById('reader-title');
    const contentEl = document.getElementById('reader-article-content');
    const authorEl = document.getElementById('reader-author');
    const timeEl = document.getElementById('reader-time');
    const boardEl = document.getElementById('reader-board-badge');
    const scrollContainer = document.getElementById('reader-scroll-container');
    if (scrollContainer) scrollContainer.scrollTop = 0;

    const screenLines = this.getScreenLines(tab.buf);
    const isArticle = this.isArticleScreen(screenLines);

    if (isArticle && tab.isConnected) {
      this.isCrawling = true;
      // Check if current screen already contains article header (fast preview)
      const hasImmediateHeader = screenLines.slice(0, 5).some((l) =>
        /^\s*(?:作者(?:\s*[:：]\s*|\s+)|標題(?:\s*[:：]\s*|\s+)|看板(?:\s*[:：]\s*|\s+))/.test(l) || boardFromHeaderLine(l) !== null
      );
      if (hasImmediateHeader) {
        const initialArticle = ArticleParser.parseLines(screenLines);
        this.renderArticle(initialArticle, { isStreaming: true, pageCount: 1, isLastPage: false });
      } else {
        if (titleEl) titleEl.textContent = '📖 正在載入文章...';
        if (authorEl) authorEl.textContent = '讀取中...';
        if (timeEl) timeEl.textContent = '';
        if (boardEl) boardEl.textContent = 'BBS';
      }

      let fullLines;
      try {
        fullLines = await this.crawlFullArticle(tab, null, (currentLines, status) => {
          if (this.isOpen === false) return;
          const article = ArticleParser.parseLines(currentLines);
          this.renderArticle(article, {
            isStreaming: !status.isLastPage,
            pageCount: status.pageCount,
            isLastPage: status.isLastPage,
          });
        });
      } catch (error) {
        this.isCrawling = false;
        this._pendingAutoSummary = false;
        if (autoSummary) this.hideSummary();
        this.onShowToast?.(`文章讀取已停止：${error.message || error}`);
        this.renderArticle(ArticleParser.parseLines(this.getScreenLines(tab.buf)));
        return;
      } finally {
        this.isCrawling = false;
      }

      if (this.isOpen === false) return;
      const article = ArticleParser.parseLines(fullLines);
      this.renderArticle(article, { isStreaming: false, isLastPage: true });
      if (this._pendingAutoSummary && this.isOpen) {
        this._pendingAutoSummary = false;
        void this.loadSummary(false);
      }
    } else {
      const article = ArticleParser.parseLines(screenLines);
      this.renderArticle(article);
      if (this._pendingAutoSummary && this.isOpen) {
        this._pendingAutoSummary = false;
        void this.loadSummary(false);
      }
    }
  }

  renderArticle(article, options = {}) {
    const { isStreaming = false, pageCount = 1, isLastPage = false } = options;
    if (this.currentArticle !== article) {
      if (!isStreaming || !this.currentArticle) {
        this.revealedPushes = new Set();
        this.articleBodyRevealed = false;
      }
    }
    this.currentArticle = article;
    this.revealedPushes ||= new Set();
    // Populate metadata
    const titleEl = document.getElementById('reader-title');
    const authorEl = document.getElementById('reader-author');
    const timeEl = document.getElementById('reader-time');
    const boardEl = document.getElementById('reader-board-badge');

    const matchedTitleKw = blacklistManager.isKeywordBlacklisted(article.title);
    if (titleEl) {
      if (matchedTitleKw && blacklistManager.getMode() !== 'dim') {
        const reveal = document.createElement('button');
        reveal.type = 'button';
        reveal.textContent = '🛡️ 標題符合黑名單規則，點擊查看';
        reveal.addEventListener('click', () => { titleEl.textContent = article.title; });
        titleEl.replaceChildren(reveal);
      } else if (matchedTitleKw) {
        titleEl.innerHTML = `${this.escapeHtml(article.title)} <span class="reader-title-badge blacklisted" title="標題包含黑名單關鍵字「${this.escapeHtml(matchedTitleKw)}」">🚫 關鍵字: ${this.escapeHtml(matchedTitleKw)}</span>`;
      } else {
        titleEl.textContent = article.title;
      }
    }

    const authorUser = article.author ? article.author.split('(')[0].trim() : '';
    const isAuthorBlacklisted = authorUser ? blacklistManager.isBlacklisted(authorUser) : false;
    const authorTag = userTagsManager.getTag(authorUser);
    const authorTagHtml = authorTag && authorTag.tag ? (() => {
      const col = TAG_COLORS[authorTag.color] || TAG_COLORS.blue;
      const noteTitle = authorTag.note ? ` title="備註: ${authorTag.note.replace(/"/g, '&quot;')}"` : '';
      return ` <span class="user-tag-badge" data-user="${this.escapeHtml(authorUser)}" style="color: ${col.text}; background: ${col.bg}; border-color: ${col.border}; cursor: pointer;"${noteTitle}>🏷️ ${this.escapeHtml(authorTag.tag)}</span>`;
    })() : '';

    const hasAuthorRule = blacklistManager.hasUserRule(authorUser);
    const authorBlacklistBtn = authorUser ? ` <button type="button" class="btn-author-blacklist${hasAuthorRule ? ' active' : ''}" data-user="${this.escapeHtml(authorUser)}" title="${hasAuthorRule ? '已在黑名單中 (點擊移出)' : '將作者加入黑名單'}">${hasAuthorRule ? '🚫 已黑名單' : '🚫 封鎖作者'}</button>` : '';

    if (authorEl) {
      authorEl.innerHTML = (isAuthorBlacklisted
        ? `${this.escapeHtml(article.author)} <span class="reader-author-badge blacklisted" title="此作者已被列入黑名單">🚫 黑名單作者</span>`
        : this.escapeHtml(article.author)) + authorTagHtml + authorBlacklistBtn;

      authorEl.querySelector('.btn-author-blacklist')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const u = e.currentTarget.dataset.user;
        if (u) {
          try {
            const added = blacklistManager.toggle(u);
            this.onShowToast?.(added ? `🚫 已將作者 ${u} 加入黑名單` : `✅ 已將作者 ${u} 移出黑名單`);
          } catch (error) { this.onShowToast?.(`黑名單未變更：${error.message}`); }
        }
      });

      authorEl.querySelectorAll('.user-tag-badge').forEach((badge) => {
        badge.addEventListener('click', (e) => {
          e.stopPropagation();
          const u = badge.dataset.user;
          if (u) this.onEditUserTag?.(u);
        });
      });
    }
    if (timeEl) timeEl.textContent = article.time;
    if (boardEl) boardEl.textContent = article.board;

    const mode = blacklistManager.getMode();
    const isArticleBlacklisted = isAuthorBlacklisted || Boolean(matchedTitleKw);
    const articleReason = isAuthorBlacklisted ? `作者 ${authorUser} 已列入黑名單` : `標題包含黑名單關鍵字「${matchedTitleKw}」`;

    // Render Body Blocks (only when body actually changes to preserve scroll & image stability)
    const contentEl = document.getElementById('reader-article-content');
    if (contentEl) {
      const bodyKey = (article.bodyBlocks || []).map((b) => b.text || '').join('\n');
      if (this._renderedBodyKey !== bodyKey) {
        this._renderedBodyKey = bodyKey;
        contentEl.innerHTML = '';
        contentEl.classList.remove('blacklisted-article-dim');
        this.applyFontSize();

        if (isArticleBlacklisted && (mode === 'mask' || mode === 'hide')) {
          const maskBanner = document.createElement('div');
          maskBanner.className = 'article-masked-banner';
          maskBanner.innerHTML = `
            <span>🛡️ 此文章符合您的黑名單規則（${this.escapeHtml(articleReason)}）</span>
            <button type="button" class="btn-reveal-article">點擊顯示內文</button>
          `;
          contentEl.appendChild(maskBanner);

          const bodyContainer = document.createElement('div');
          bodyContainer.className = `article-masked-body${this.articleBodyRevealed ? '' : ' hidden'}`;
          contentEl.appendChild(bodyContainer);

          maskBanner.querySelector('.btn-reveal-article')?.addEventListener('click', (e) => {
            const isHidden = bodyContainer.classList.toggle('hidden');
            this.articleBodyRevealed = !isHidden;
            e.target.textContent = isHidden ? '點擊顯示內文' : '隱藏內文';
            this.updateGalleryButton();
          });

          const revealButton = maskBanner.querySelector('.btn-reveal-article');
          if (revealButton && this.articleBodyRevealed) revealButton.textContent = '隱藏內文';
          this.renderBodyBlocks(article.bodyBlocks, bodyContainer);
        } else {
          if (isArticleBlacklisted && mode === 'dim') {
            contentEl.classList.add('blacklisted-article-dim');
          } else {
            contentEl.classList.remove('blacklisted-article-dim');
          }
          this.renderBodyBlocks(article.bodyBlocks, contentEl);
        }
      }
    }

    // Update Push Stats Header
    this.updateGalleryButton();
    this.updateBookmarkButton();
    const pushStatsEl = document.getElementById('push-stats');
    if (pushStatsEl) {
      const { push, boo, arrow } = article.pushStats;
      const comment = article.pushStats.comment || 0;
      const totalPushes = push + boo + arrow + comment;
      const statusNotice = isStreaming
        ? ` <span class="push-loading-status" title="背景正持續翻頁取得推文">⏳ 讀取後續推文中 (第 ${pageCount} 頁，已載入 ${totalPushes} 則)...</span>`
        : ` <span class="push-total">共 ${totalPushes} 則留言</span>`;
      const commentBadge = comment > 0 ? ` <span class="push-badge comment">💬 留言 ${comment}</span>` : '';
      pushStatsEl.innerHTML = `
        <span class="push-badge push">推 ${push}</span>
        <span class="push-badge boo">噓 ${boo}</span>
        <span class="push-badge arrow">→ ${arrow}</span>${commentBadge}
        ${statusNotice}
      `;
    }

    // Update Filter Tab Badge Counts
    const countAll = document.getElementById('count-all');
    const countPush = document.getElementById('count-push');
    const countBoo = document.getElementById('count-boo');
    const countArrow = document.getElementById('count-arrow');
    const countAuthor = document.getElementById('count-author');

    const totalPushes = article.pushList ? article.pushList.length : 0;
    const authorPushes = article.pushList
      ? article.pushList.filter((p) => p.user.trim().toLowerCase() === authorUser.toLowerCase()).length
      : 0;

    if (countAll) countAll.textContent = String(totalPushes);
    if (countPush) countPush.textContent = String(article.pushStats.push);
    if (countBoo) countBoo.textContent = String(article.pushStats.boo);
    if (countArrow) countArrow.textContent = String((article.pushStats.arrow || 0) + (article.pushStats.comment || 0));
    if (countAuthor) countAuthor.textContent = String(authorPushes);

    // Render Push List with Filters & Floor Numbers (update when push count changes or finished)
    if (this._renderedPushCount !== totalPushes || isLastPage || !isStreaming) {
      this._renderedPushCount = totalPushes;
      this.renderPushList();
    }
  }

  renderBodyBlocks(blocks, targetContainer) {
    if (!blocks || !targetContainer) return;
    blocks.forEach((block) => {
      const p = document.createElement('div');
      p.className = 'reader-line';

      p.innerHTML = this.formatLineHtml(block.text, block.repairedCont, block.previousRepair);
      targetContainer.appendChild(p);

      if (block.images && block.images.length > 0) {
        block.images.forEach((imgObj) => {
          let imageUrl;
          try {
            const parsed = new URL(imgObj.url);
            if (!['https:', 'http:'].includes(parsed.protocol)) return;
            imageUrl = parsed.href;
          } catch { return; }
          const imgContainer = document.createElement('div');
          imgContainer.className = 'reader-image-card';

          const img = document.createElement('img');
          img.className = 'reader-inline-image';
          img.referrerPolicy = 'no-referrer';
          img.src = imageUrl;
          img.alt = imgObj.raw;
          img.loading = 'lazy';
          img.title = '點擊檢視放大原圖';

          img.onerror = () => {
            if (!img.dataset.proxyTried) {
              img.dataset.proxyTried = 'true';
              img.src = getProxiedImageUrl(imageUrl);
            } else {
              img.classList.add('reader-img-broken');
              img.title = '圖片載入失敗，點擊下方連結開啟原圖';
            }
          };

          img.onclick = () => this.openLightbox(img.src || imageUrl);

          const imgCap = document.createElement('div');
          imgCap.className = 'reader-img-caption';
          const link = document.createElement('a');
          link.href = imageUrl;
          link.target = '_blank';
          link.rel = 'noreferrer noopener';
          link.textContent = imgObj.raw;
          imgCap.append('🔗 ', link);

          imgContainer.appendChild(img);
          imgContainer.appendChild(imgCap);
          targetContainer.appendChild(imgContainer);
        });
      }

      if (block.youtubes && block.youtubes.length > 0) {
        block.youtubes.forEach((yt) => {
          targetContainer.appendChild(this.createYoutubeCard(yt));
        });
      }
    });
  }

  createYoutubeCard(yt) {
    const card = document.createElement('div');
    card.className = 'reader-yt-card';
    card.innerHTML = `
      <div class="yt-thumb-wrapper" title="點擊在好讀模式中直接播放影片">
        <img class="yt-thumb" src="${yt.thumbnailUrl}" alt="YouTube Preview" loading="lazy" referrerpolicy="no-referrer" />
        <div class="yt-play-btn">▶</div>
      </div>
      <div class="yt-info-bar">
        <span class="yt-icon">▶ YouTube 影片</span>
        <a href="${yt.watchUrl}" target="_blank" rel="noreferrer" class="yt-link" title="在新分頁開啟 YouTube">${yt.raw}</a>
      </div>
    `;

    const thumbWrapper = card.querySelector('.yt-thumb-wrapper');
    thumbWrapper?.addEventListener('click', () => {
      const iframe = document.createElement('iframe');
      iframe.className = 'yt-embed-iframe';
      iframe.src = `${yt.embedUrl}?autoplay=1`;
      iframe.title = 'YouTube video player';
      iframe.frameBorder = '0';
      iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
      iframe.allowFullscreen = true;
      card.replaceChildren(iframe);
    });

    return card;
  }

  pushJoiner(previous, next) {
    return previous.repairedCont || !(/[a-zA-Z0-9]$/.test(previous.content) && /^[a-zA-Z0-9]/.test(next.content)) ? '' : ' ';
  }

  // Reveal ownership belongs to original article pushes, never render wrappers.
  isPushGroupRevealed(group) {
    return (group.pushes || [group]).every(push => this.revealedPushes?.has(push));
  }

  getPushGroupBlacklist(group) {
    const isUserBlacklisted = blacklistManager.isBlacklisted(group.user);
    const pushes = group.pushes || [group];
    let matchedKeyword = blacklistManager.isKeywordBlacklisted(group.content);
    if (!matchedKeyword) {
      for (const push of pushes) {
        if (push.content === group.content) continue;
        matchedKeyword = blacklistManager.isKeywordBlacklisted(push.content);
        if (matchedKeyword) break;
      }
    }
    return { isUserBlacklisted, matchedKeyword, isPushBlacklisted: isUserBlacklisted || Boolean(matchedKeyword) };
  }

  groupConsecutivePushes(pushList) {
    if (!Array.isArray(pushList) || pushList.length === 0) return [];
    const groups = [];
    let currentGroup = null;

    for (let i = 0; i < pushList.length; i++) {
      const p = pushList[i];
      if (!currentGroup) {
        currentGroup = {
          floor: p.floor,
          floorEnd: p.floor,
          floorLabel: p.floorLabel,
          commentFormat: p.commentFormat,
          commentSeq: p.commentSeq,
          isEdited: p.isEdited,
          isDeleted: p.isDeleted,
          user: p.user,
          tag: p.tag,
          time: p.time,
          ip: p.ip,
          sourceLine: p.sourceLine,
          sourceLines: [p.sourceLine],
          pushes: [p],
          content: p.content,
        };
        groups.push(currentGroup);
        continue;
      }

      const prevPush = currentGroup.pushes[currentGroup.pushes.length - 1];
      const isConsecutiveLine = p.sourceLine === prevPush.sourceLine + 1;
      const isSameUser = p.user.trim().toLowerCase() === currentGroup.user.trim().toLowerCase();

      // Tag compatibility rule:
      // Primary tag '推' can merge with '推' or '→'
      // Primary tag '噓' can merge with '噓' or '→'
      // Primary tag '→' can merge with '→'
      // New PTT multi-line comments already merge natively under one commentSeq, so keep each comment separate.
      const isTagCompatible = (
        !currentGroup.commentFormat &&
        !p.commentFormat && (
          (currentGroup.tag === '推' && (p.tag === '推' || p.tag === '→')) ||
          (currentGroup.tag === '噓' && (p.tag === '噓' || p.tag === '→')) ||
          (currentGroup.tag === '→' && p.tag === '→')
        )
      );

      if (isConsecutiveLine && isSameUser && isTagCompatible) {
        currentGroup.pushes.push(p);
        currentGroup.floorEnd = p.floor;
        if (p.time) currentGroup.time = p.time;
        if (p.ip) currentGroup.ip = p.ip;
        currentGroup.sourceLines.push(p.sourceLine);
        const glue = this.pushJoiner(prevPush, p);
        currentGroup.content += glue + p.content;
      } else {
        currentGroup = {
          floor: p.floor,
          floorEnd: p.floor,
          floorLabel: p.floorLabel,
          commentFormat: p.commentFormat,
          commentSeq: p.commentSeq,
          isEdited: p.isEdited,
          isDeleted: p.isDeleted,
          user: p.user,
          tag: p.tag,
          time: p.time,
          ip: p.ip,
          sourceLine: p.sourceLine,
          sourceLines: [p.sourceLine],
          pushes: [p],
          content: p.content,
        };
        groups.push(currentGroup);
      }
    }

    return groups.map(g => ({
      ...g,
      floorLabel: g.floorLabel || (g.floor === g.floorEnd ? `${g.floor}F` : `${g.floor}~${g.floorEnd}F`),
    }));
  }

  isElementInsidePushList(pushListEl, node) {
    if (!pushListEl || !node) return false;
    if (typeof pushListEl.contains === 'function') {
      return pushListEl.contains(node);
    }
    const visit = (el) => {
      if (!el?.children) return false;
      for (const child of el.children) {
        if (child === node || visit(child)) return true;
      }
      return false;
    };
    return visit(pushListEl);
  }

  removePushChildrenFrom(pushListEl, startIndex) {
    if (typeof pushListEl.removeChild === 'function') {
      while (pushListEl.children.length > startIndex) {
        const last = pushListEl.children[pushListEl.children.length - 1];
        if (!last) break;
        pushListEl.removeChild(last);
      }
      return;
    }
    if (Array.isArray(pushListEl.children)) {
      pushListEl.children.length = startIndex;
    }
  }

  getPushGroupRenderKey(p, meta) {
    const floorLabel = p.floorLabel || (Number.isInteger(p.floor) ? `${p.isEdited ? '~' : ''}${p.floor}F` : '1F');
    const subs = (p.pushes || [p]).map((sub) => ({
      content: sub.content || '',
      forwardRepair: sub.repairedCont && meta.repairVisible(sub.repairNextLine) ? sub.repairedCont : null,
      previousRepair: sub.previousRepair && meta.repairVisible(sub.repairPreviousLine) ? sub.previousRepair : null,
      images: (sub.images || []).map((img) => img.url),
      youtubes: (sub.youtubes || []).map((yt) => yt.videoId || yt.url),
    }));
    return JSON.stringify([
      floorLabel,
      p.tag || '',
      Boolean(p.isEdited),
      Boolean(p.isDeleted),
      p.user || '',
      p.ip || '',
      p.time || '',
      meta.mode,
      meta.blacklistInfo.isUserBlacklisted,
      meta.blacklistInfo.matchedKeyword || '',
      meta.blacklistInfo.isPushBlacklisted,
      meta.revealed,
      meta.hasUserRule,
      meta.pushTag ? [meta.pushTag.tag || '', meta.pushTag.color || '', meta.pushTag.note || ''] : null,
      meta.isAuthor,
      meta.isUserHighlighted,
      meta.isUserDimmed,
      subs,
    ]);
  }

  buildPushRowElement(p, meta) {
    const {
      mode,
      blacklistInfo: { isUserBlacklisted, matchedKeyword, isPushBlacklisted },
      revealed,
      pushTag,
      isAuthor,
      hasUserRule,
      isUserHighlighted,
      isUserDimmed,
      repairVisible,
    } = meta;
    const reason = isUserBlacklisted ? `帳號 ${p.user}` : `關鍵字「${matchedKeyword}」`;

    const pushes = p.pushes || [p];
    let pushContentHtml = '';
    for (let idx = 0; idx < pushes.length; idx++) {
      const sub = pushes[idx];
      const forwardRepair = sub.repairedCont && repairVisible(sub.repairNextLine) ? sub.repairedCont : null;
      const previousRepair = sub.previousRepair && repairVisible(sub.repairPreviousLine) ? sub.previousRepair : null;
      const subHtml = this.formatLineHtml(sub.content, forwardRepair, previousRepair);
      if (idx > 0) {
        const prevSub = pushes[idx - 1];
        const glue = this.pushJoiner(prevSub, sub);
        pushContentHtml += glue;
      }
      pushContentHtml += subHtml;
    }

    const pushTagHtml = pushTag && pushTag.tag ? (() => {
      const col = TAG_COLORS[pushTag.color] || TAG_COLORS.blue;
      const noteTitle = pushTag.note ? ` title="備註: ${pushTag.note.replace(/"/g, '&quot;')}"` : '';
      return ` <span class="user-tag-badge mini" data-user="${this.escapeHtml(p.user)}" style="color: ${col.text}; background: ${col.bg}; border-color: ${col.border}; cursor: pointer;"${noteTitle}>🏷️ ${this.escapeHtml(pushTag.tag)}</span>`;
    })() : '';

    const authorBadgeHtml = isAuthor ? ' <span class="push-author-badge" title="此推文由文章原作者發表 (點擊追蹤)">✍️ 原PO</span>' : '';
    const quickBlacklistBtn = ` <button type="button" class="push-quick-blacklist-btn${hasUserRule ? ' active' : ''}" data-user="${this.escapeHtml(p.user)}" title="${hasUserRule ? '已在黑名單中 (點擊移出)' : '將此用戶加入黑名單'}">${hasUserRule ? '🚫 已黑' : '🚫'}</button>`;

    const row = document.createElement('div');
    row.className = `push-item push-type-${p.tag === '推' ? 'up' : p.tag === '噓' ? 'down' : 'neutral'}${p.isDeleted ? ' push-item-deleted' : ''}${isPushBlacklisted ? ' blacklisted-push' : ''}${isAuthor ? ' is-author-push' : ''}${isUserHighlighted ? ' is-user-highlighted' : ''}${isUserDimmed ? ' is-user-dimmed' : ''}`;

    const floorLabel = p.floorLabel || (Number.isInteger(p.floor) ? `${p.isEdited ? '~' : ''}${p.floor}F` : '1F');

    if (isPushBlacklisted && mode === 'mask') {
      const revealPushes = p.pushes || [p];
      row.innerHTML = `
        <div class="push-masked-banner">
          <span class="push-floor">${this.escapeHtml(floorLabel)}</span>
          <span class="push-mask-label">🛡️ 依黑名單規則隱藏 (${this.escapeHtml(reason)})</span>
          <button type="button" class="push-mask-reveal-btn">${revealed ? '收起' : '點擊查看'}</button>
        </div>
        <div class="push-masked-body${revealed ? '' : ' hidden'}">
          <div class="push-row-main">
            <span class="push-floor">${this.escapeHtml(floorLabel)}</span>
            <span class="push-tag">${this.escapeHtml(p.tag)}</span>
            <span class="push-user"><span class="push-user-name" title="點擊高亮追蹤此鄉民留言">${this.escapeHtml(p.user)}</span>${authorBadgeHtml}${pushTagHtml}${quickBlacklistBtn}</span>
            <span class="push-content">${pushContentHtml}</span>
            <span class="push-time">${this.escapeHtml(p.ip ? p.ip + ' ' : '')}${this.escapeHtml(p.time)}</span>
          </div>
        </div>
      `;
      row.querySelector('.push-mask-reveal-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const body = row.querySelector('.push-masked-body');
        if (body) {
          const isHidden = body.classList.toggle('hidden');
          this.revealedPushes ||= new Set();
          for (const original of revealPushes) {
            if (isHidden) this.revealedPushes.delete(original);
            else this.revealedPushes.add(original);
          }
          e.target.textContent = isHidden ? '點擊查看' : '收起';
        }
      });
    } else {
      row.innerHTML = `
        <div class="push-row-main">
          <span class="push-floor">${this.escapeHtml(floorLabel)}</span>
          <span class="push-tag">${this.escapeHtml(p.tag)}</span>
          <span class="push-user"><span class="push-user-name" title="點擊高亮追蹤此鄉民留言">${this.escapeHtml(p.user)}</span>${authorBadgeHtml}${pushTagHtml}${quickBlacklistBtn}${isPushBlacklisted ? ` <span class="push-blacklist-badge" title="${this.escapeHtml(reason)}">🚫</span>` : ''}</span>
          <span class="push-content">${pushContentHtml}</span>
          <span class="push-time">${this.escapeHtml(p.ip ? p.ip + ' ' : '')}${this.escapeHtml(p.time)}</span>
        </div>
      `;
    }

    // User click tracking
    const toggleUserHighlight = (e) => {
      e.stopPropagation();
      const u = p.user.trim().toLowerCase();
      this.highlightedUser = (this.highlightedUser === u) ? null : u;
      this.renderPushList();
    };
    row.querySelector('.push-user-name')?.addEventListener('click', toggleUserHighlight);
    row.querySelector('.push-author-badge')?.addEventListener('click', toggleUserHighlight);

    row.querySelector('.push-quick-blacklist-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const u = e.currentTarget.dataset.user;
      if (u) {
        try {
          const added = blacklistManager.toggle(u);
          this.onShowToast?.(added ? `🚫 已將 ${u} 加入黑名單` : `✅ 已將 ${u} 移出黑名單`);
        } catch (error) { this.onShowToast?.(`黑名單未變更：${error.message}`); }
      }
    });

    row.querySelector('.user-tag-badge')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onEditUserTag?.(p.user);
    });

    // Media belongs to the masked body and is created only after explicit reveal.
    const mediaTarget = isPushBlacklisted && mode === 'mask'
      ? row.querySelector('.push-masked-body') : row;
    const renderMedia = () => {
      if (!mediaTarget || mediaTarget.dataset.mediaLoaded === 'true') return;
      mediaTarget.dataset.mediaLoaded = 'true';
      const seenUrls = new Set();
      for (const sub of pushes) {
        const forwardRepair = sub.repairedCont && repairVisible(sub.repairNextLine) ? sub.repairedCont : null;
        for (const imgObj of (sub.repairedCont && !forwardRepair ? [] : sub.images) || []) {
          let imageUrl;
          try {
            const url = new URL(imgObj.url);
            if (!['http:', 'https:'].includes(url.protocol)) continue;
            imageUrl = url.href;
          } catch { continue; }
          if (seenUrls.has(imageUrl)) continue;
          seenUrls.add(imageUrl);
          const img = document.createElement('img');
          img.className = 'push-inline-img';
          img.referrerPolicy = 'no-referrer';
          if (img.dataset) img.dataset.previewUrl = imageUrl;
          img.src = imageUrl;
          img.alt = String(imgObj.raw || '推文圖片');
          img.loading = 'lazy';
          img.title = '滑鼠移過放大預覽 · 點擊全螢幕檢視';
          img.onerror = () => {
            if (!img.dataset.proxyTried) {
              img.dataset.proxyTried = 'true';
              img.src = getProxiedImageUrl(imageUrl);
            } else {
              img.classList.add('push-img-broken');
              img.title = '圖片載入失敗';
            }
          };
          img.addEventListener('click', () => this.openLightbox(img.src || imageUrl));
          mediaTarget.appendChild(img);
        }
        for (const yt of (sub.repairedCont && !forwardRepair ? [] : sub.youtubes) || []) {
          const ytKey = yt.videoId || yt.url;
          if (seenUrls.has(ytKey)) continue;
          seenUrls.add(ytKey);
          mediaTarget.appendChild(this.createYoutubeCard(yt));
        }
      }
    };
    if (isPushBlacklisted && mode === 'mask') {
      if (revealed) renderMedia();
      row.querySelector('.push-mask-reveal-btn')?.addEventListener('click', () => {
        if (pushes.some(s => s.repairedCont || s.previousRepair)) { this.renderPushList(); return; }
        if (!mediaTarget?.classList.contains('hidden')) renderMedia();
        this.updateGalleryButton();
      });
    } else renderMedia();

    return row;
  }

  renderPushList() {
    const pushListEl = document.getElementById('push-list');
    if (!pushListEl || !this.currentArticle) return;

    const authorUser = this.currentArticle.author ? this.currentArticle.author.split('(')[0].trim().toLowerCase() : '';
    let rawList = this.currentArticle.pushList || [];
    // Apply type filters to original pushes. Preserve sourceLine gaps when grouping.
    if (this.currentFilter === 'push') rawList = rawList.filter(p => p.tag === '推');
    else if (this.currentFilter === 'boo') rawList = rawList.filter(p => p.tag === '噓');
    else if (this.currentFilter === 'arrow') rawList = rawList.filter(p => p.tag === '→' || p.tag === '留言');
    else if (this.currentFilter === 'author') rawList = rawList.filter(p => p.user.trim().toLowerCase() === authorUser);
    let list = this.mergeConsecutive
      ? this.groupConsecutivePushes(rawList)
      : rawList.map(p => (p.pushes ? p : { ...p, pushes: [p], floorLabel: p.floorLabel || `${p.isEdited ? '~' : ''}${Number.isInteger(p.floor) ? p.floor : 1}F` }));

    // 2. Filter by Search Query
    if (this.pushSearchQuery) {
      const q = this.pushSearchQuery.toLowerCase();
      list = list.filter((p) =>
        p.user.toLowerCase().includes(q) ||
        p.content.toLowerCase().includes(q)
      );
    }

    const mode = blacklistManager.getMode();
    const blacklistByGroup = new Map(list.map(group => [group, this.getPushGroupBlacklist(group)]));
    if (mode === 'hide') list = list.filter(group => !blacklistByGroup.get(group).isPushBlacklisted);
    this.updateGalleryButton();

    // 3. User Tracking Bar
    const trackingBar = document.getElementById('push-tracking-bar');
    if (trackingBar) {
      if (this.highlightedUser) {
        const userPushesCount = list.reduce((count, p) => count + (p.user.trim().toLowerCase() === this.highlightedUser ? (p.pushes || [p]).length : 0), 0);
        trackingBar.innerHTML = `
          <span>🎯 正在高亮追蹤鄉民：<strong class="tracking-user-name">${this.escapeHtml(this.highlightedUser)}</strong>（目前篩選結果共 ${userPushesCount} 則推文）</span>
          <button type="button" class="push-tracking-clear-btn" title="取消追蹤">✕ 取消追蹤</button>
        `;
        trackingBar.classList.remove('hidden');
        trackingBar.querySelector('.push-tracking-clear-btn')?.addEventListener('click', () => {
          this.highlightedUser = null;
          this.renderPushList();
        });
      } else {
        trackingBar.classList.add('hidden');
        trackingBar.innerHTML = '';
      }
    }

    if (list.length === 0) {
      this.hidePushHoverPreviewImmediate();
      if (!(this._renderedPushEmpty && pushListEl === this._renderedPushListEl && pushListEl.children.length === 0)) {
        pushListEl.innerHTML = '<div class="push-empty">沒有符合篩選條件的推文</div>';
      }
      this._renderedPushListEl = pushListEl;
      this._renderedPushKeys = [];
      this._renderedPushEmpty = true;
      return;
    }

    const visibleBySourceLine = new Map();
    list.forEach(p => {
      for (const sub of (p.pushes || [p])) {
        visibleBySourceLine.set(sub.sourceLine, p);
      }
    });

    const repairVisible = partnerLine => {
      const partner = visibleBySourceLine.get(partnerLine);
      if (!partner) return false;
      const blocked = blacklistByGroup.get(partner).isPushBlacklisted;
      return !blocked || mode === 'dim' || (mode === 'mask' && this.isPushGroupRevealed(partner));
    };

    const metas = list.map((p) => {
      const blacklistInfo = blacklistByGroup.get(p);
      const revealed = blacklistInfo.isPushBlacklisted && mode === 'mask' ? this.isPushGroupRevealed(p) : false;
      const isUserHighlighted = Boolean(this.highlightedUser && p.user.trim().toLowerCase() === this.highlightedUser);
      return {
        mode,
        blacklistInfo,
        revealed,
        pushTag: userTagsManager.getTag(p.user),
        isAuthor: Boolean(authorUser && p.user.trim().toLowerCase() === authorUser),
        hasUserRule: blacklistManager.hasUserRule(p.user),
        isUserHighlighted,
        isUserDimmed: Boolean(this.highlightedUser && !isUserHighlighted),
        repairVisible,
      };
    });
    const nextKeys = list.map((p, idx) => this.getPushGroupRenderKey(p, metas[idx]));

    const canReuse =
      pushListEl === this._renderedPushListEl &&
      !this._renderedPushEmpty &&
      Array.isArray(this._renderedPushKeys) &&
      this._renderedPushKeys.length > 0 &&
      pushListEl.children.length === this._renderedPushKeys.length;

    let commonPrefix = 0;
    if (canReuse) {
      const maxPrefix = Math.min(this._renderedPushKeys.length, nextKeys.length);
      while (commonPrefix < maxPrefix && this._renderedPushKeys[commonPrefix] === nextKeys[commonPrefix]) {
        commonPrefix++;
      }
      if (commonPrefix === this._renderedPushKeys.length && commonPrefix === nextKeys.length) {
        return;
      }
    }

    if (canReuse && commonPrefix > 0) {
      if (commonPrefix < this._renderedPushKeys.length) {
        this.removePushChildrenFrom(pushListEl, commonPrefix);
      }
      if (this.currentHoverPushImg && !this.isElementInsidePushList(pushListEl, this.currentHoverPushImg)) {
        this.hidePushHoverPreviewImmediate();
      }
    } else {
      commonPrefix = 0;
      this.hidePushHoverPreviewImmediate();
      pushListEl.innerHTML = '';
    }

    this._renderedPushListEl = pushListEl;
    this._renderedPushKeys = nextKeys;
    this._renderedPushEmpty = false;

    for (let i = commonPrefix; i < list.length; i++) {
      pushListEl.appendChild(this.buildPushRowElement(list[i], metas[i]));
    }
  }

  escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  refresh() {
    if (this.isOpen && this.currentArticle) {
      this.renderArticle(this.currentArticle);
    }
  }

  formatLineHtml(str, repairedCont = null, prevRepairedCont = null) {
    if (!str) return '&nbsp;';
    const spans = [];
    const urlRegex = /(https?:\/\/[^\s\x00-\x1f<>"'()]+|(?:www\.|reurl\.cc\/|tinyurl\.com\/|bit\.ly\/|ptt\.cc\/)[^\s\x00-\x1f<>"'()]+)/gi;
    let match;
    while ((match = urlRegex.exec(str))) {
      let target = match[0];
      if (repairedCont && repairedCont.urlStartCol === match.index && repairedCont.urlPart1 === target) target = repairedCont.repairedUrl;
      if (!/^(?:https?):\/\//i.test(target)) target = 'https://' + target;
      spans.push({ start: match.index, end: match.index + match[0].length, target });
    }
    if (prevRepairedCont) {
      const { contStartCol: start, contToken: token, repairedUrl: target } = prevRepairedCont;
      if (str.slice(start, start + token.length) === token && !spans.some(span => span.start < start + token.length && span.end > start)) {
        spans.push({ start, end: start + token.length, target });
      }
    }
    // Extract AIDs (PTT Article IDs)
    const aidBoard = this.currentArticle && Object.hasOwn(this.currentArticle, 'aidBoard') ? this.currentArticle.aidBoard : this.currentArticle?.board;
    const aids = extractAidsFromLine(str, aidBoard);
    for (const aid of aids) {
      const start = aid.startCol;
      const end = aid.endCol + 1;
      const overlaps = spans.some(s => (start < s.end && end > s.start));
      if (!overlaps && aid.url) {
        spans.push({
          start,
          end,
          target: aid.url,
          isAid: true,
          aid: aid.aid,
          board: aid.board,
        });
      }
    }
    // Highlight floor references (e.g. >>12) outside URLs and AIDs
    const floorRefRegex = />>(\d{1,5})\b/g;
    while ((match = floorRefRegex.exec(str))) {
      const start = match.index;
      const end = start + match[0].length;
      if (!spans.some(s => (start < s.end && end > s.start))) {
        spans.push({ start, end, isFloorRef: true, floor: match[1] });
      }
    }
    const formatPlainChunk = (chunk) => this.escapeHtml(chunk).replace(/\n/g, '<br>');
    let end = 0, html = '';
    for (const span of spans.sort((a, b) => a.start - b.start)) {
      html += formatPlainChunk(str.slice(end, span.start));
      if (span.isAid) {
        const title = `文章代碼 ${span.aid}${span.board ? ` (${span.board})` : ''} • 開啟 PTT 網頁版`;
        html += `<a href="${this.escapeHtml(span.target)}" data-aid="${this.escapeHtml(span.aid)}" data-board="${this.escapeHtml(span.board || '')}" class="reader-link reader-aid-link" target="_blank" rel="noreferrer" title="${this.escapeHtml(title)}">${this.escapeHtml(str.slice(span.start, span.end))}</a>`;
      } else if (span.isFloorRef) {
        html += `<span class="push-floor-ref" data-floor="${this.escapeHtml(span.floor)}">${this.escapeHtml(str.slice(span.start, span.end))}</span>`;
      } else {
        html += `<a href="${this.escapeHtml(span.target)}" target="_blank" class="reader-link" rel="noreferrer">${this.escapeHtml(str.slice(span.start, span.end))}</a>`;
      }
      end = span.end;
    }
    return html + formatPlainChunk(str.slice(end));
  }

  getArticleIdentity(article) {
    if (!article) return '';
    return article.webUrl || (article.board && article.aid ? `${article.board}:${article.aid}` : '') || (article.board && article.articleId ? `${article.board}:${article.articleId}` : '') || `${article.board || ''}:${article.title || ''}:${article.author || ''}`;
  }

  toggleSummary() {
    const card = document.getElementById('reader-ai-summary-card');
    if (!card) return;
    if (card.classList.contains('hidden')) {
      card.classList.remove('hidden');
      const currentId = this.getArticleIdentity(this.currentArticle);
      if (!this.summaryLoadedFor || this.summaryLoadedFor !== currentId) {
        this.loadSummary(false);
      }
    } else {
      card.classList.add('hidden');
    }
  }

  hideSummary() {
    this._pendingAutoSummary = false;
    const card = document.getElementById('reader-ai-summary-card');
    if (card) card.classList.add('hidden');
    const summaryBtn = document.getElementById('reader-summary-btn');
    if (summaryBtn) summaryBtn.classList.remove('loading');
    const refreshBtn = document.getElementById('summary-refresh-btn');
    if (refreshBtn) refreshBtn.disabled = false;
  }

  showPendingSummaryLoading(message = '正在讀取完整文章，完成後將自動生成 AI 懶人包...') {
    const card = document.getElementById('reader-ai-summary-card');
    const body = document.getElementById('summary-card-body');
    const badge = document.getElementById('summary-badge');
    const summaryBtn = document.getElementById('reader-summary-btn');
    const refreshBtn = document.getElementById('summary-refresh-btn');

    if (card) card.classList.remove('hidden');
    if (badge) badge.classList.add('hidden');
    if (summaryBtn) summaryBtn.classList.add('loading');
    if (refreshBtn) refreshBtn.disabled = true;
    if (body) {
      body.innerHTML = `
        <div class="summary-loading">
          <div class="reader-spinner"></div>
          <div class="summary-loading-text">${this.escapeHtml(message)}</div>
        </div>
      `;
    }
  }

  async loadSummary(forceRefresh = false) {
    if (!this.currentArticle) return;
    const requestedIdentity = this.getArticleIdentity(this.currentArticle);
    const requestToken = this.summaryRequestToken = Symbol('summary');
    const card = document.getElementById('reader-ai-summary-card');
    const body = document.getElementById('summary-card-body');
    const badge = document.getElementById('summary-badge');
    const summaryBtn = document.getElementById('reader-summary-btn');
    const refreshBtn = document.getElementById('summary-refresh-btn');

    if (card) card.classList.remove('hidden');
    if (badge) badge.classList.add('hidden');
    if (summaryBtn) summaryBtn.classList.add('loading');
    if (refreshBtn) refreshBtn.disabled = true;

    if (body) {
      body.innerHTML = `
        <div class="summary-loading">
          <div class="reader-spinner"></div>
          <div class="summary-loading-text">Gemini 正在速讀文章與鄉民推文，請稍候...</div>
        </div>
      `;
    }

    try {
      // If webUrl is not yet known because we are streaming early pages, wait up to 3s for crawler to encounter the footer
      let targetArticle = this.currentArticle;
      if (!targetArticle.webUrl && !targetArticle.aid && this.isCrawling) {
        for (let check = 0; check < 15; check++) {
          await new Promise((r) => setTimeout(r, 200));
          if (!this.isOpen || this.summaryRequestToken !== requestToken) return;
          if (this.currentArticle && this.getArticleIdentity(this.currentArticle) !== requestedIdentity) return;
          targetArticle = this.currentArticle || targetArticle;
          if (targetArticle.webUrl || targetArticle.aid || !this.isCrawling) break;
        }
      }

      const res = await fetchArticleSummary(targetArticle, { forceRefresh });
      if (!this.isOpen || this.summaryRequestToken !== requestToken) return;
      if (this.currentArticle && this.getArticleIdentity(this.currentArticle) !== requestedIdentity) return;
      if (summaryBtn) summaryBtn.classList.remove('loading');
      if (refreshBtn) refreshBtn.disabled = false;

      if (!res || !res.success || !res.data) {
        if (body) {
          body.innerHTML = `
            <div class="summary-error">
              <span class="summary-error-icon">⚠️</span>
              <span class="summary-error-text">${this.escapeHtml(res?.message || 'AI 摘要生成失敗，請稍後再試')}</span>
              <button type="button" class="btn-summary-retry" id="summary-retry-btn">重試</button>
            </div>
          `;
          document.getElementById('summary-retry-btn')?.addEventListener('click', () => this.loadSummary(true));
        }
        return;
      }

      this.summaryLoadedFor = requestedIdentity;
      const { quickSummary, keyPoints, sentiment, sarcasmAnalysis, pushCount, sampledCount, truncated } = res.data;

      if (badge) {
        badge.classList.remove('hidden');
        if (res.cached) {
          const timeAgo = res.cachedAt ? Math.max(1, Math.round((Date.now() - res.cachedAt) / 60000)) : 1;
          badge.className = 'summary-badge cached';
          if (res.throttled) {
            badge.textContent = `⚡ 5 分鐘內已檢查 (共 ${pushCount} 則推文)`;
          } else {
            badge.textContent = `⚡ ${timeAgo} 分鐘前快取 (共 ${pushCount} 則推文)`;
          }
        } else if (res.verified === false || res.data?.source === 'client_fallback' || res.source === 'client_fallback') {
          badge.className = 'summary-badge fallback';
          badge.textContent = `📱 好讀版即時分析 (PTT 網頁離線)`;
        } else {
          badge.className = 'summary-badge fresh';
          badge.textContent = `✨ 即時分析 (共 ${pushCount} 則推文)`;
        }
      }

      const keyPointsHtml = Array.isArray(keyPoints) && keyPoints.length > 0
        ? `<ul class="summary-points-list">${keyPoints.map((p) => `<li>${this.escapeHtml(p)}</li>`).join('')}</ul>`
        : `<p class="summary-empty-text">（無額外重點條列）</p>`;

      if (body) {
        body.innerHTML = `
          <div class="summary-section summary-disclaimer">AI 對風向與反串的解讀僅供參考。<button type="button" class="btn-summary-retry" id="summary-view-original-btn">回看原文與推文</button> ${truncated ? `文章或推文已截取／抽樣（${Number(sampledCount) || 0}／${Number(pushCount) || 0} 則推文）。` : ''}</div>
          <div class="summary-section summary-section-quick">
            <div class="summary-section-label">📌 30秒速讀</div>
            <div class="summary-section-content">${this.escapeHtml(quickSummary)}</div>
          </div>
          <div class="summary-section summary-section-points">
            <div class="summary-section-label">💡 重點整理</div>
            <div class="summary-section-content">${keyPointsHtml}</div>
          </div>
          <div class="summary-section summary-section-sentiment">
            <div class="summary-section-label">📊 鄉民風向與爭議</div>
            <div class="summary-section-content">${this.escapeHtml(sentiment)}</div>
          </div>
          ${sarcasmAnalysis?.isSarcastic && sarcasmAnalysis?.explanation ? `
          <div class="summary-section summary-section-sarcasm">
            <div class="summary-section-label">🎭 鄉民反串與諷刺辨識</div>
            <div class="summary-section-content">${this.escapeHtml(sarcasmAnalysis.explanation)}</div>
          </div>
          ` : ''}
        `;
        document.getElementById('summary-view-original-btn')?.addEventListener('click', () => {
          this.hideSummary();
          document.getElementById('reader-scroll-container')?.scrollTo({ top: 0, behavior: 'smooth' });
          summaryBtn?.focus();
        });
      }
    } catch (error) {
      if (!this.isOpen || this.summaryRequestToken !== requestToken) return;
      if (this.currentArticle && this.getArticleIdentity(this.currentArticle) !== requestedIdentity) return;
      if (summaryBtn) summaryBtn.classList.remove('loading');
      if (refreshBtn) refreshBtn.disabled = false;
      if (body) {
        body.innerHTML = `
          <div class="summary-error">
            <span class="summary-error-icon">⚠️</span>
            <span class="summary-error-text">${this.escapeHtml(error.message || 'AI 摘要分析發生異常')}</span>
            <button type="button" class="btn-summary-retry" id="summary-retry-btn">重試</button>
          </div>
        `;
        document.getElementById('summary-retry-btn')?.addEventListener('click', () => this.loadSummary(true));
      }
    }
  }

  close() {
    this.hidePushHoverPreviewImmediate();
    this.modalEl.classList.add('hidden');
    this.closeLightbox();
    this.hideSummary();
    this.clearPushSection();
    this.isOpen = false;
  }
}

export const articleReader = new ArticleReaderModal();
