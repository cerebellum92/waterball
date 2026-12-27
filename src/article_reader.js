import { imagePreview, isImageUrl, normalizeImageUrl, getProxiedImageUrl } from './image_preview.js';
import { blacklistManager } from './blacklist.js';
import { writeClipboardText, openExternalUrl } from './platform.js';
import { userTagsManager, TAG_COLORS } from './user_tags.js';
import { repairBrokenUrl, bbsColumns } from './url_repair.js';
import { extractAidsFromLine, boardFromHeaderLine, filenameToAid, validBoard } from './aid_helper.js';
import { fetchArticleSummary } from './ai_summary_client.js';
import { downloadGalleryItems } from './gallery_downloader.js';

const LITERAL_ANSI_RE = /(?:\x1b|\*|\^\[)\[([0-9;]*)m/g;

/**
 * Parses literal ANSI / PTT SGR color sequences (ESC `[...m`, `*[...m`, `^[[...m`)
 * into stripped plain text and contiguous `{ start, end, fg, bg }` spans.
 */
export function parseLiteralAnsiLine(str) {
  const input = String(str ?? '');
  if (!/(?:\x1b|\*|\^\[)\[[0-9;]*m/.test(input)) {
    return { plainText: input, spans: [] };
  }

  let fg = 7;
  let bg = 0;
  let bright = false;
  let invert = false;

  const getEff = () => {
    let effFg = invert ? bg : fg;
    let effBg = invert ? fg : bg;
    if (bright && effFg < 8) effFg += 8;
    return { effFg, effBg };
  };

  let plainText = '';
  const spans = [];
  let activeSpan = null;

  const flushActive = (pos) => {
    if (activeSpan && pos > activeSpan.start) {
      activeSpan.end = pos;
      spans.push(activeSpan);
    }
    activeSpan = null;
  };

  const appendText = (chunk) => {
    if (!chunk) return;
    const { effFg, effBg } = getEff();
    const startPos = plainText.length;
    plainText += chunk;
    if (effFg !== 7 || effBg !== 0) {
      if (activeSpan && activeSpan.fg === effFg && activeSpan.bg === effBg && activeSpan.end === startPos) {
        activeSpan.end = plainText.length;
      } else {
        flushActive(startPos);
        activeSpan = { start: startPos, end: plainText.length, fg: effFg, bg: effBg };
      }
    } else {
      flushActive(startPos);
    }
  };

  let lastIdx = 0;
  LITERAL_ANSI_RE.lastIndex = 0;
  let m;
  while ((m = LITERAL_ANSI_RE.exec(input)) !== null) {
    appendText(input.slice(lastIdx, m.index));
    lastIdx = m.index + m[0].length;
    const rawParams = m[1];
    const codes = rawParams === '' ? [0] : rawParams.split(';').map((s) => (s === '' ? 0 : Number.parseInt(s, 10)));
    for (const code of codes) {
      if (!Number.isFinite(code) || code === 0) {
        fg = 7; bg = 0; bright = false; invert = false;
      } else if (code === 1) {
        bright = true;
      } else if (code === 22) {
        bright = false;
      } else if (code === 7) {
        invert = true;
      } else if (code === 27) {
        invert = false;
      } else if (code >= 30 && code <= 37) {
        fg = code - 30;
      } else if (code === 39) {
        fg = 7;
      } else if (code >= 40 && code <= 47) {
        bg = code - 40;
      } else if (code === 49) {
        bg = 0;
      } else if (code >= 90 && code <= 97) {
        fg = (code - 90) + 8;
      } else if (code >= 100 && code <= 107) {
        bg = code - 100;
      }
    }
  }
  appendText(input.slice(lastIdx));
  flushActive(plainText.length);

  return { plainText, spans };
}

/**
 * Builds an exact fixed-width cell row (compatible with TermView.renderCellRowsToDataUrl)
 * from a block's text + ANSI spans when no cloned live TermBuf cellRow is available.
 */
export function buildCellRowFromBlock(block, cols = 80) {
  const safeCols = Math.max(1, Number(cols) || 80);
  const rawText = String(block?.text ?? '');
  const parsed = parseLiteralAnsiLine(rawText);
  const plainText = parsed.plainText;
  const spans = parsed.spans.length > 0
    ? parsed.spans
    : (Array.isArray(block?.ansiSpans) ? block.ansiSpans : []);

  const row = [];
  let col = 0;
  let charIdx = 0;
  let spanIdx = 0;

  const getStyleAt = (idx) => {
    while (spanIdx < spans.length && spans[spanIdx] && spans[spanIdx].end <= idx) {
      spanIdx++;
    }
    const sp = spans[spanIdx];
    if (sp && idx >= sp.start && idx < sp.end) {
      return {
        fg: typeof sp.fg === 'number' ? sp.fg : 7,
        bg: typeof sp.bg === 'number' ? sp.bg : 0,
      };
    }
    return { fg: 7, bg: 0 };
  };

  for (const ch of plainText) {
    if (col >= safeCols) break;
    const width = bbsColumns(ch) >= 2 ? 2 : 1;
    const { fg, bg } = getStyleAt(charIdx);
    if (width === 2 && col + 1 < safeCols) {
      row.push({ ch, isLeadByte: true, isTrailByte: false, fg, bg, underLine: false });
      row.push({ ch: '', isLeadByte: false, isTrailByte: true, fg, bg, underLine: false });
      col += 2;
    } else if (width === 1) {
      row.push({ ch, isLeadByte: false, isTrailByte: false, fg, bg, underLine: false });
      col += 1;
    } else {
      break;
    }
    charIdx++;
  }

  while (col < safeCols) {
    const { fg, bg } = getStyleAt(charIdx);
    row.push({ ch: ' ', isLeadByte: false, isTrailByte: false, fg, bg, underLine: false });
    col++;
    charIdx++;
  }
  return row;
}

/**
 * Classifies a single ArticleReader body block as 'blank', 'prose', 'tabular', or 'strong'
 * (ANSI art, box-drawing, dividers, or background-colored banners/tables).
 */
export function classifyFormattedLine(block) {
  const rawText = String(block?.text ?? '');
  const parsed = parseLiteralAnsiLine(rawText);
  const plainText = parsed.plainText;
  const spans = parsed.spans.length > 0
    ? parsed.spans
    : (Array.isArray(block?.ansiSpans) ? block.ansiSpans : []);

  let hasBgSpan = false;
  let bgSpanCols = 0;
  let maxBgEnd = 0;
  let colorSpanCount = 0;
  for (const sp of spans) {
    if (!sp) continue;
    const fg = typeof sp.fg === 'number' ? sp.fg : 7;
    const bg = typeof sp.bg === 'number' ? sp.bg : 0;
    if (fg !== 7 || bg !== 0) colorSpanCount++;
    if (bg >= 1) {
      hasBgSpan = true;
      bgSpanCols += Math.max(0, (sp.end || 0) - (sp.start || 0));
      if ((sp.end || 0) > maxBgEnd) maxBgEnd = sp.end;
    }
  }

  const cols = Math.min(80, Math.max(bbsColumns(plainText), maxBgEnd));
  if (!plainText.trim() && !hasBgSpan) {
    return { kind: 'blank', cols, boxBlockCount: 0, hasBgSpan: false, bgSpanCols: 0, colorSpanCount: 0, isShortColoredHeading: false };
  }
  if (/^\s*(?:--|※\s*(?:發信站|文章網址|編輯))/.test(plainText)) {
    return { kind: 'prose', cols, boxBlockCount: 0, hasBgSpan, bgSpanCols, colorSpanCount, isShortColoredHeading: false };
  }

  const boxBlockCount = (plainText.match(/[\u2500-\u257F\u2580-\u259F]/g) || []).length;
  const isDivider = /^[\s=\-~_*─═━┄┅┈┉+|:]+$/.test(plainText) && plainText.replace(/\s/g, '').length >= 10;
  const pipeCount = (plainText.match(/\S\s*[│┃|]\s*\S/g) || []).length;
  const multiSpaceGaps = (plainText.match(/\S {2,}(?=\S)/g) || []).length;
  const leadingSpaces = (plainText.match(/^ +/) || [''])[0].length;
  const trimmed = plainText.trim();
  const isShortColoredHeading = colorSpanCount >= 1
    && trimmed.length > 0
    && trimmed.length <= 32
    && !/[。！？，、]/.test(trimmed);

  if (boxBlockCount >= 2 || isDivider || pipeCount >= 2 || (hasBgSpan && (bgSpanCols >= 10 || colorSpanCount >= 2))) {
    return { kind: 'strong', cols, boxBlockCount, hasBgSpan, bgSpanCols, colorSpanCount, isShortColoredHeading };
  }
  if (
    (multiSpaceGaps >= 2 && cols >= 24)
    || (pipeCount >= 1 && multiSpaceGaps >= 1 && cols >= 20)
    || (colorSpanCount >= 3 && multiSpaceGaps >= 1 && cols >= 20)
    || (leadingSpaces >= 4 && !/^\s*[>:※]/.test(plainText) && (colorSpanCount >= 1 || /[★☆◆◇■□●○▲▼]/.test(plainText)))
  ) {
    return { kind: 'tabular', cols, boxBlockCount, hasBgSpan, bgSpanCols, colorSpanCount, isShortColoredHeading };
  }
  return { kind: 'prose', cols, boxBlockCount, hasBgSpan, bgSpanCols, colorSpanCount, isShortColoredHeading };
}

/**
 * Groups contiguous ANSI art / box-drawing / columnar table blocks into proportional
 * formatted runs (bridging a single blank line between sections like East/West standings).
 */
export function groupBodyBlocksIntoRuns(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  const meta = blocks.map((block) => ({ block, info: classifyFormattedLine(block) }));
  const runs = [];
  let i = 0;

  const isFormatted = (info) => info.kind === 'strong' || info.kind === 'tabular';
  const canStartOrBridgeHeading = (info) => info.isShortColoredHeading;

  while (i < meta.length) {
    const cur = meta[i];
    const startsWithHeading = canStartOrBridgeHeading(cur.info)
      && i + 1 < meta.length
      && (isFormatted(meta[i + 1].info) || (meta[i + 1].info.kind === 'blank' && i + 2 < meta.length && isFormatted(meta[i + 2].info)));
    if (!isFormatted(cur.info) && !startsWithHeading) {
      runs.push({ kind: 'line', block: cur.block });
      i++;
      continue;
    }

    const start = i;
    let formattedCount = 0;
    let totalBoxChars = 0;
    let bgLines = 0;
    let maxLineCols = 0;
    let hasSingleStrongQual = false;
    let j = i;

    while (j < meta.length) {
      const item = meta[j];
      if (isFormatted(item.info)) {
        formattedCount++;
        totalBoxChars += item.info.boxBlockCount;
        if (item.info.hasBgSpan) bgLines++;
        if (item.info.cols > maxLineCols) maxLineCols = item.info.cols;
        if (item.info.kind === 'strong' && (item.info.boxBlockCount >= 4 || item.info.bgSpanCols >= 16)) {
          hasSingleStrongQual = true;
        }
        j++;
        continue;
      }
      // Bridge short colored ANSI headings (e.g. "Starting Lineup") when adjacent to formatted lines
      if (
        canStartOrBridgeHeading(item.info)
        && (
          (j + 1 < meta.length && isFormatted(meta[j + 1].info))
          || (j + 2 < meta.length && meta[j + 1].info.kind === 'blank' && isFormatted(meta[j + 2].info))
        )
      ) {
        if (item.info.cols > maxLineCols) maxLineCols = item.info.cols;
        j++;
        continue;
      }
      // Bridge at most 1 blank line between two formatted lines (or leading heading -> formatted line)
      if (
        item.info.kind === 'blank'
        && j + 1 < meta.length
        && (isFormatted(meta[j + 1].info) || canStartOrBridgeHeading(meta[j + 1].info))
      ) {
        // Ensure a bridged blank -> heading really leads to a formatted block
        if (isFormatted(meta[j + 1].info) || (j + 2 < meta.length && isFormatted(meta[j + 2].info))) {
          j++;
          continue;
        }
      }
      break;
    }

    let end = j;
    while (end > start && meta[end - 1].info.kind === 'blank') end--;

    if (formattedCount >= 2 || hasSingleStrongQual) {
      const runBlocks = meta.slice(start, end).map((x) => x.block);
      const maxCols = Math.max(40, Math.min(84, maxLineCols));
      const label = (totalBoxChars >= 4 || bgLines >= 2) ? '🎨 ANSI 圖文' : '📊 表格原貌';
      runs.push({ kind: 'formatted', blocks: runBlocks, maxCols, label });
      i = end;
    } else {
      for (let k = start; k < end; k++) {
        runs.push({ kind: 'line', block: meta[k].block });
      }
      i = end;
    }
  }

  return runs;
}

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

  static parseNewInlineCommentLine(line, { allowOpWithoutId = false, allowNarrow = false, opAuthor = '' } = {}) {
    if (!line || typeof line !== 'string') return null;
    if (/確定\s*\[[yY]\/[nN]\]|確定要送出|瀏覽\s+第\s+\d+|目前顯示\s*[:：]/.test(line)) return null;

    const fullMeta = line.match(/(?:\s+(?:推|噓|→))?(?:\s+(\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]{7,}))?\s+(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s+\d{1,2}:\d{2})\s+#(~)?(\d+)\s*$/);
    const narrowMeta = (!fullMeta && allowNarrow) ? line.match(/\s+#(~)?(\d+)\s*$/) : null;
    const meta = fullMeta || narrowMeta;
    if (!meta) return null;

    const ip = fullMeta ? (fullMeta[1] || '') : '';
    const time = fullMeta ? (fullMeta[2] || '') : '';
    const isEdited = Boolean(fullMeta ? fullMeta[3] : narrowMeta[1]);
    const seq = parseInt(fullMeta ? fullMeta[4] : narrowMeta[2], 10);
    const bodyPart = line.slice(0, meta.index);

    const userMatch = bodyPart.match(/^\s*(?:([推噓→])\s+)?([a-zA-Z][a-zA-Z0-9_]{1,11})(!)?\s*[:：]\s*(.*)$/);
    if (userMatch) {
      const themeHint = userMatch[1] === '推' ? 'classic-p1' : (userMatch[1] === '→' ? 'classic-p2' : 'modern');
      return {
        user: userMatch[2],
        isDeleted: Boolean(userMatch[3]),
        content: userMatch[4].trimEnd(),
        ip,
        time,
        isEdited,
        seq,
        themeHint,
      };
    }

    if (fullMeta && allowOpWithoutId && opAuthor && !/^\s*※/.test(bodyPart) && bodyPart.trim().length > 0) {
      return {
        user: opAuthor,
        isDeleted: false,
        content: bodyPart.trimEnd(),
        ip,
        time,
        isEdited,
        seq,
        themeHint: 'classic-p1-op',
      };
    }

    return null;
  }

  static parseNewFormattedCommentHeader(line, { allowNarrow = false } = {}) {
    if (!line || typeof line !== 'string') return null;
    const m = line.match(/^\s{0,2}([a-zA-Z][a-zA-Z0-9_]{1,11})(!)?\s{2,}(?:(\d{1,3}(?:\.\d{1,3}){3})\s+)?(?:(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s+\d{1,2}:\d{2})\s+)?(?:\[(~)?(\d+)\]|#(~)?(\d+))\s*$/);
    if (!m) return null;
    if (!m[3] && !m[4] && !allowNarrow) return null;
    return {
      user: m[1],
      isDeleted: Boolean(m[2]),
      ip: m[3] || '',
      time: m[4] || '',
      isEdited: Boolean(m[5] || m[7]),
      seq: parseInt(m[6] || m[8], 10),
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

  static parseLines(lines, { columns = 80, lineColors = null, lineCells = null } = {}) {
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
    let activeInlineComment = null;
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
      const opAuthor = author ? (author.match(/^([a-zA-Z][a-zA-Z0-9_]{1,11})/)?.[1] || '') : '';
      const rawCommentHeader = this.parseNewRawCommentLine(line);
      const inlineCommentHeader = this.parseNewInlineCommentLine(line, {
        allowOpWithoutId: footerStart >= 0 || reachedPushes,
        allowNarrow: footerStart >= 0 || reachedPushes,
        opAuthor,
      });
      if (/^\s*([推噓→])\s+[a-zA-Z0-9_-]+\s*[:：]/.test(line) || rawCommentHeader || inlineCommentHeader) reachedPushes = true;
      if (!reachedPushes && /^\s*※\s*發信站\s*[:：]/.test(line)) footerStart = i;
      const explicitUrlMatch = !reachedPushes && line.match(/^\s*※\s*文章網址\s*[:：]\s*(https?:\/\/(?:www\.)?ptt\.cc\/bbs\/([a-zA-Z0-9_-]{1,32})\/(M\.\d{1,10}\.A(?:\.[0-9A-Fa-f]{3})?)\.html)\s*$/i);
      if (explicitUrlMatch && (!board || board === 'BBS' || board.trim().toLowerCase() === explicitUrlMatch[2].toLowerCase())) {
        articleUrlCandidates.push({ url: explicitUrlMatch[1], board: explicitUrlMatch[2], id: explicitUrlMatch[3], line: i });
      }

      // 1a. New PTT raw comment format header: |user|line1|IP MM/DD/YYYY HH:MM|[~]seq
      if (rawCommentHeader) {
        activeFormattedComment = null;
        activeInlineComment = null;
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

      // 1c. New PTT inline comment format (all 4 display themes with trailing #N / #~N)
      if (inlineCommentHeader) {
        activeFormattedComment = null;
        activeRawComment = null;
        inHeader = false;
        reachedPushes = true;
        pushStats.comment++;
        const commentObj = {
          sourceLine: i,
          repairColumns: 0,
          floor: inlineCommentHeader.seq,
          floorLabel: inlineCommentHeader.isEdited ? `~${inlineCommentHeader.seq}F` : `${inlineCommentHeader.seq}F`,
          commentFormat: 'new-inline',
          commentSeq: inlineCommentHeader.seq,
          isEdited: inlineCommentHeader.isEdited,
          isDeleted: inlineCommentHeader.isDeleted || this.isNewCommentDeletedText(inlineCommentHeader.content),
          tag: '留言',
          user: inlineCommentHeader.user,
          content: inlineCommentHeader.content,
          time: inlineCommentHeader.time,
          ip: inlineCommentHeader.ip,
          images: this.extractImageUrls(inlineCommentHeader.content),
          youtubes: this.extractYoutubeUrls(inlineCommentHeader.content),
          endLine: i,
        };
        pushList.push(commentObj);
        activeInlineComment = commentObj;
        continue;
      }

      // 1d. New PTT inline comment continuation lines (all 4 display themes)
      if (activeInlineComment) {
        if (!line.trim() || /^\s*※\s/.test(line)) {
          activeInlineComment = null;
        } else {
          let contText = null;
          const activeUserLower = activeInlineComment.user.toLowerCase();
          const arrowOnlyMatch = line.match(/^\s*→\s{2,}(.+)$/);
          const classicP1Cont = line.match(/^\s*→\s+([a-zA-Z][a-zA-Z0-9_]{1,11})\s*[:：]\s*(.*)$/);
          const classicP2Cont = line.match(/^\s{1,4}([a-zA-Z][a-zA-Z0-9_]{1,11})\s*[:：]\s*(.*)$/);
          const pureIndentCont = line.match(/^\s{2,}(\S.*)$/);

          if (arrowOnlyMatch && !classicP1Cont) {
            contText = arrowOnlyMatch[1].trimEnd();
          } else if (
            classicP1Cont
            && classicP1Cont[1].toLowerCase() === activeUserLower
            && !/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}\s*$/.test(line)
          ) {
            contText = classicP1Cont[2].trimEnd();
          } else if (
            classicP2Cont
            && classicP2Cont[1].toLowerCase() === activeUserLower
          ) {
            contText = classicP2Cont[2].trimEnd();
          } else if (
            pureIndentCont
            && !/^\s*[推噓→]\s+[a-zA-Z0-9_-]+\s*[:：]/.test(line)
            && !/^\s{1,4}[a-zA-Z][a-zA-Z0-9_]{1,11}\s*[:：]/.test(line)
          ) {
            contText = pureIndentCont[1].trimEnd();
          }

          if (contText !== null) {
            activeInlineComment.content = activeInlineComment.content
              ? `${activeInlineComment.content}\n${contText}`
              : contText;
            activeInlineComment.endLine = i;
            activeInlineComment.isDeleted = activeInlineComment.isDeleted
              || this.isNewCommentDeletedText(activeInlineComment.content);
            appendMediaFromLine(activeInlineComment, contText);
            continue;
          }
          activeInlineComment = null;
        }
      }

      // Detect Legacy PTT Push Comments (推 / 噓 / →)
      // Format: "推 user: comment message                 08/15 22:30"
      const pushMatch = line.match(/^\s*([推噓→])\s+([a-zA-Z0-9_-]+)\s*[:：]\s*(.*)$/);
      if (pushMatch) {
        activeFormattedComment = null;
        activeInlineComment = null;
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

      bodyBlocks.push({
        type: 'line',
        text: line,
        sourceLine: i,
        ansiSpans: Array.isArray(lineColors) ? (lineColors[i] || null) : null,
        cellRow: Array.isArray(lineCells) ? (lineCells[i] || null) : null,
        images: this.extractImageUrls(line),
        youtubes: this.extractYoutubeUrls(line),
      });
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
    this.onOpenPushHelper = null;
    this.onReplyMail = null;
    this.onClose = null;
    this.onShowGestureBadge = null;
    this.getSwipeMode = () => 'arrow';
    this.isArticleSaved = null;
    this.activeTab = null;
    this.openedFromList = false;
    this.isMail = false;
    this.isNavigatingArticle = false;
    this._crawlGen = 0;
    this.readerSwipeCtrl = null;
    this.lightboxSwipeCtrl = null;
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
          <button type="button" id="reader-terminal-btn" class="btn-reader-action btn-reader-terminal" title="切換回原始終端機畫面">🖥️ 終端</button>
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
      <div id="reader-mobile-dock" class="reader-mobile-dock" role="region" aria-label="好讀版操作列">
        <div class="reader-mobile-tools" role="region" aria-label="文章工具">
          <button type="button" id="reader-m-reply-btn" class="reader-mobile-pill reader-mobile-pill-reply hidden">↩️ 回信</button>
          <button type="button" id="reader-m-reply-article-btn" class="reader-mobile-pill reader-mobile-pill-reply hidden">↩️ 回文</button>
          <button type="button" id="reader-m-push-jump-btn" class="reader-mobile-pill">💬 留言</button>
          <button type="button" id="reader-m-push-write-btn" class="reader-mobile-pill">✏️ 推文</button>
          <button type="button" id="reader-m-summary-btn" class="reader-mobile-pill reader-mobile-pill-summary">✨ 懶人包</button>
          <button type="button" id="reader-m-bookmark-btn" class="reader-mobile-pill">🔖 收藏</button>
          <button type="button" id="reader-m-gallery-btn" class="reader-mobile-pill hidden">🖼️ 相簿 <span id="reader-m-gallery-count">0</span></button>
          <button type="button" id="reader-m-live-chat-btn" class="reader-mobile-pill">📺 實況</button>
          <button type="button" id="reader-m-copy-btn" class="reader-mobile-pill">📋 複製</button>
        </div>
        <div class="reader-mobile-nav" role="navigation" aria-label="文章導覽">
          <button type="button" id="reader-m-back-btn" class="reader-mobile-nav-btn">← 返回列表</button>
          <button type="button" id="reader-m-prev-btn" class="reader-mobile-nav-btn">‹ 上一篇</button>
          <button type="button" id="reader-m-next-btn" class="reader-mobile-nav-btn">下一篇 ›</button>
          <button type="button" id="reader-m-terminal-btn" class="reader-mobile-nav-btn">🖥️ 原畫面</button>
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
            <button type="button" class="lightbox-close" title="關閉 (ESC)" aria-label="關閉">&times;</button>
            <button type="button" id="lightbox-select-btn" class="lightbox-tool-btn" title="勾選此圖片以便批次存檔">☐ 勾選</button>
            <button type="button" id="lightbox-select-all-btn" class="lightbox-tool-btn hidden" title="全選或取消全選相簿圖片">全選</button>
            <button type="button" id="lightbox-save-one-btn" class="lightbox-tool-btn" title="下載目前顯示的原圖">💾 存這張</button>
            <button type="button" id="lightbox-save-selected-btn" class="lightbox-tool-btn lightbox-tool-btn-primary hidden" title="下載已勾選的圖片">📦 下載已選 (0)</button>
            <button type="button" id="lightbox-save-all-btn" class="lightbox-tool-btn hidden" title="將相簿所有可見圖片打包為 ZIP 下載">📦 全部存檔</button>
            <button type="button" id="lightbox-zoom-btn" class="lightbox-tool-btn" title="切換放大檢視">🔍 放大</button>
            <button type="button" id="lightbox-open-btn" class="lightbox-tool-btn" title="在瀏覽器開啟原圖">↗ 原圖</button>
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
    const closeBackToList = () => this.close({ returnToList: this.openedFromList && !this.isSnapshotMode });
    const switchToTerminal = () => this.close({ returnToList: false, switchToTerminal: true });
    const toggleBookmark = () => {
      if (this.currentArticle && this.onToggleBookmark) {
        this.onToggleBookmark(this.currentArticle);
        this.updateBookmarkButton();
      }
    };
    const scrollToPushes = () => {
      document.getElementById('reader-push-section')?.scrollIntoView({ behavior: 'smooth' });
    };

    document.getElementById('reader-close-btn')?.addEventListener('click', closeBackToList);
    document.getElementById('reader-m-back-btn')?.addEventListener('click', closeBackToList);
    document.getElementById('reader-terminal-btn')?.addEventListener('click', switchToTerminal);
    document.getElementById('reader-m-terminal-btn')?.addEventListener('click', switchToTerminal);
    document.getElementById('reader-m-prev-btn')?.addEventListener('click', () => { void this.navigateArticle('prev'); });
    document.getElementById('reader-m-next-btn')?.addEventListener('click', () => { void this.navigateArticle('next'); });
    document.getElementById('reader-font-dec')?.addEventListener('click', () => this.adjustFontSize(-2));
    document.getElementById('reader-font-inc')?.addEventListener('click', () => this.adjustFontSize(2));
    document.getElementById('reader-copy-btn')?.addEventListener('click', () => this.copyArticle());
    document.getElementById('reader-m-copy-btn')?.addEventListener('click', () => this.copyArticle());
    document.getElementById('reader-gallery-btn')?.addEventListener('click', () => this.openGallery(0));
    document.getElementById('reader-m-gallery-btn')?.addEventListener('click', () => this.openGallery(0));
    document.getElementById('reader-bookmark-btn')?.addEventListener('click', toggleBookmark);
    document.getElementById('reader-m-bookmark-btn')?.addEventListener('click', toggleBookmark);
    document.getElementById('reader-snapshot-jump-btn')?.addEventListener('click', () => {
      const meta = this.snapshotMeta || this.currentArticle;
      if (meta?.aid && meta?.board) {
        this.close({ returnToList: false });
        this.onJumpToAid?.(`${meta.aid} (${meta.board})`);
      }
    });
    document.getElementById('reader-live-chat-btn')?.addEventListener('click', () => {
      this.onOpenLiveChat?.(this.currentArticle);
    });
    document.getElementById('reader-m-live-chat-btn')?.addEventListener('click', () => {
      this.onOpenLiveChat?.(this.currentArticle);
    });
    document.getElementById('reader-summary-btn')?.addEventListener('click', () => this.toggleSummary());
    document.getElementById('reader-m-summary-btn')?.addEventListener('click', () => this.toggleSummary());
    document.getElementById('summary-close-btn')?.addEventListener('click', () => this.hideSummary());
    document.getElementById('summary-refresh-btn')?.addEventListener('click', () => this.loadSummary(true));
    document.getElementById('reader-m-push-write-btn')?.addEventListener('click', () => {
      this.onOpenPushHelper?.();
    });
    document.getElementById('reader-m-reply-btn')?.addEventListener('click', () => {
      this.onReplyMail?.(this.currentArticle, this.activeTab);
    });
    document.getElementById('reader-m-reply-article-btn')?.addEventListener('click', () => {
      this.onReplyArticle?.(this.currentArticle, this.activeTab);
    });

    // Jump to push section
    document.getElementById('reader-jump-push-btn')?.addEventListener('click', scrollToPushes);
    document.getElementById('reader-m-push-jump-btn')?.addEventListener('click', scrollToPushes);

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

    // Delegated click handler for image-host links so tapping displays inline (or opens lightbox) instead of leaving the app
    scrollContainer?.addEventListener('click', (e) => {
      const link = e?.target?.closest?.('a.reader-img-link, .reader-img-caption a, a.reader-link');
      if (!link || link.classList?.contains?.('reader-aid-link')) return;
      const rawUrl = link.dataset?.imgUrl || link.getAttribute?.('href') || link.href || '';
      if (
        link.classList?.contains?.('reader-img-link')
        || link.closest?.('.reader-img-caption')
        || isImageUrl(rawUrl)
      ) {
        this.handleReaderImageLinkClick(link, e);
      }
    });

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
        if (document.querySelector?.('#mail-composer-modal:not(.hidden), #article-composer-modal:not(.hidden)')) {
          return;
        }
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
      if (typeof document !== 'undefined' && document.body?.classList?.contains?.('is-mobile')) return;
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
    const count = this.collectVisibleGalleryImages().length;
    const btn = document.getElementById('reader-gallery-btn');
    const countEl = document.getElementById('reader-gallery-count');
    if (btn) {
      if (countEl) countEl.textContent = String(count);
      btn.classList.toggle('hidden', count === 0);
    }
    const mBtn = document.getElementById('reader-m-gallery-btn');
    const mCountEl = document.getElementById('reader-m-gallery-count');
    if (mBtn) {
      if (mCountEl) mCountEl.textContent = String(count);
      mBtn.classList.toggle('hidden', count === 0);
    }
  }

  updateBookmarkButton() {
    const saved = Boolean(this.currentArticle && this.isArticleSaved?.(this.currentArticle));
    const btn = document.getElementById('reader-bookmark-btn');
    if (btn) {
      btn.classList.toggle('active', saved);
      btn.textContent = saved ? '🔖 已收藏' : '🔖 收藏';
      btn.title = saved ? '點擊管理或移除收藏' : '收藏此文章並儲存本機離線快照';
    }
    const mBtn = document.getElementById('reader-m-bookmark-btn');
    if (mBtn) {
      mBtn.classList.toggle('active', saved);
      mBtn.textContent = saved ? '🔖 已收藏' : '🔖 收藏';
    }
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
      const mBtn = document.getElementById('reader-m-copy-btn');
      if (mBtn) {
        const origM = mBtn.textContent;
        mBtn.textContent = '✅ 已複製';
        setTimeout(() => { mBtn.textContent = origM; }, 1800);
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

  /**
   * Extracts contiguous ANSI fg/bg color spans per row aligned 1:1 with getScreenLines(buf).
   * Returns null per row when the row uses only default fg=7, bg=0.
   */
  getScreenLineColors(buf) {
    if (!buf?.lines) return [];
    const result = [];
    for (let r = 0; r < buf.rows; r++) {
      const row = buf.lines[r];
      if (!row) { result.push(null); continue; }
      const spans = [];
      let charIdx = 0;
      let active = null;
      for (let c = 0; c < buf.cols; c++) {
        const cell = row[c];
        if (!cell || cell.isTrailByte) continue;
        const rawFg = typeof cell.getFg === 'function' ? cell.getFg() : (typeof cell.fg === 'number' ? cell.fg : 7);
        const rawBg = typeof cell.getBg === 'function' ? cell.getBg() : (typeof cell.bg === 'number' ? cell.bg : 0);
        const fg = typeof rawFg === 'number' && rawFg >= 0 && rawFg <= 15 ? rawFg : 7;
        const bg = typeof rawBg === 'number' && rawBg >= 0 && rawBg <= 7 ? rawBg : 0;
        const isColored = fg !== 7 || bg !== 0;
        if (isColored) {
          if (active && active.fg === fg && active.bg === bg && active.end === charIdx) {
            active.end = charIdx + 1;
          } else {
            if (active) spans.push(active);
            active = { start: charIdx, end: charIdx + 1, fg, bg };
          }
        } else if (active) {
          spans.push(active);
          active = null;
        }
        charIdx++;
      }
      if (active) spans.push(active);
      result.push(spans.length > 0 ? spans : null);
    }
    return result;
  }

  /**
   * Clones exact TermBuf cells per row (preserving lead/trail bytes, split-color 雙色字,
   * and fg/bg/underline attributes) for pixel-perfect Canvas rendering in Article Reader.
   */
  getScreenLineCells(buf) {
    if (!buf?.lines) return [];
    const result = [];
    for (let r = 0; r < buf.rows; r++) {
      const row = buf.lines[r];
      if (!row) { result.push(null); continue; }
      const cloned = [];
      for (let c = 0; c < buf.cols; c++) {
        const cell = row[c];
        if (!cell) {
          cloned.push({ ch: ' ', isLeadByte: false, isTrailByte: false, fg: 7, bg: 0, underLine: false });
          continue;
        }
        const fg = typeof cell.getFg === 'function' ? cell.getFg() : (cell.fg ?? 7);
        const bg = typeof cell.getBg === 'function' ? cell.getBg() : (cell.bg ?? 0);
        cloned.push({
          ch: cell.ch || ' ',
          isLeadByte: Boolean(cell.isLeadByte),
          isTrailByte: Boolean(cell.isTrailByte),
          fg,
          bg,
          underLine: Boolean(cell.underLine),
        });
      }
      result.push(cloned);
    }
    return result;
  }

  isNonArticleListOrMenuScreen(lines, bbsState = '') {
    if (!Array.isArray(lines)) return false;
    const head = lines.slice(0, 5);
    const footer = lines.slice(20, 24);
    const hasAuthorOrTitleHeader = head.some((l) => /^\s*(?:作者(?:\s*[:：]\s*|\s+)|發信人(?:\s*[:：]\s*|\s+)|寄信人(?:\s*[:：]\s*|\s+)|標題(?:\s*[:：]\s*|\s+))/.test(l));
    const hasListFooter = footer.some((l) => /文章選讀|文章列表|\[→\]閱讀/.test(l));
    const hasReadingFooter = !hasListFooter && footer.some((l) => /瀏覽\s+第\s+\d+\/\d+\s+頁|目前顯示\s*[:：]|\(\s*\d+%\)|\(y\)回應|\(r\)回信|\(F\)轉寄|※\s*文章網址/.test(l));
    if (hasAuthorOrTitleHeader || hasReadingFooter) return false;
    if (['article-list', 'board-list', 'mail-list', 'main-menu', 'digest-list'].includes(bbsState)) return true;

    const row0 = String(lines[0] || '');
    const top = lines.slice(0, 4).join('\n');
    const bottom = lines.slice(-3).join('\n');
    if (
      /看板《[^》]+》|【看板\s*[:：]/.test(row0)
      && /編號\s+.*(?:日\s*期|作\s*者)|\[→\]閱讀|文章選讀/.test(`${top}\n${bottom}`)
    ) {
      return true;
    }
    if (/【\s*(?:主\s*功\s*能\s*表|我\s*的\s*最\s*愛|熱\s*門\s*看\s*板|分\s*類\s*看\s*板|私\s*人\s*信\s*件\s*區|精\s*華\s*公\s*[佈布]\s*欄)\s*】/.test(row0)) {
      return true;
    }
    return false;
  }

  isArticleScreen(lines) {
    if (this.isNonArticleListOrMenuScreen(lines)) return false;
    const headerCheck = lines.slice(0, 5).some((l) => /^\s*(?:作者(?:\s*[:：]\s*|\s+)|發信人(?:\s*[:：]\s*|\s+)|寄信人(?:\s*[:：]\s*|\s+)|標題(?:\s*[:：]\s*|\s+)|看板(?:\s*[:：]\s*|\s+))/.test(l) || boardFromHeaderLine(l) !== null);
    const footerCheck = lines.slice(20, 24).some((l) => /瀏覽\s+第\s+\d+\/\d+\s+頁|目前顯示\s*[:：]|\(\s*\d+%\)|\(y\)回應|\(r\)回信|\(F\)轉寄|※\s*文章網址/.test(l));
    return headerCheck || footerCheck;
  }

  isMailScreen(lines) {
    if (!Array.isArray(lines)) return false;
    const head = lines.slice(0, 5);
    const footer = lines.slice(20, 24);
    const hasSender = head.some((l) => /^\s*(?:發信人|寄信人)(?:\s*[:：]|\s+)/.test(l));
    const hasBoard = head.some((l) => /看板《|看板\s*[:：]|看板\s+\S+/.test(l) || boardFromHeaderLine(l) !== null);
    const hasAuthor = head.some((l) => /^\s*作者(?:\s*[:：]|\s+)\S+/.test(l));
    const hasPushHint = footer.some((l) => /\(X\)(?:推文|留言)/.test(l));
    const hasMailFooter = footer.some((l) => /\(r\)回信|\(R\)回信|鴻雁往返|信件/.test(l));
    const hasMailReplyOnlyFooter = !hasBoard && !hasPushHint && footer.some((l) => /\(y\)回應/.test(l));
    const hasPttReadingFooter = footer.some((l) => /瀏覽\s+第\s*\d+|目前顯示\s*[:：]/.test(l));
    return hasSender
      || (!hasBoard && hasMailFooter)
      || hasMailReplyOnlyFooter
      || (hasAuthor && !hasBoard && hasPttReadingFooter && !hasPushHint);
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
    const allColorsMap = new Map(); // lineIndex -> ansiSpans | null
    const allCellsMap = new Map(); // lineIndex -> cloned cellRow | null
    const fallbackLines = [];
    const fallbackColors = [];
    const fallbackCells = [];
    this._lastCrawledLineColors = null;
    this._lastCrawledLineCells = null;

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
      const screenColors = this.getScreenLineColors(tab.buf);
      const screenCells = this.getScreenLineCells(tab.buf);
      const contentRows = screen.slice(0, 23); // lines 0..22
      const contentColors = screenColors.slice(0, 23);
      const contentCells = screenCells.slice(0, 23);

      // Check footer for line range (e.g. "目前顯示: 第 01~23 行" or "第 21~43 行")
      let lineRangeFound = false;
      for (let r = 23; r >= 20; r--) {
        const line = screen[r] || '';
        const lineMatch = line.match(/目前顯示\s*[:：]?\s*第\s*0*(\d+)\s*[~～-]\s*0*(\d+)\s*行/);
        if (lineMatch) {
          const startNum = parseInt(lineMatch[1], 10);
          contentRows.forEach((txt, idx) => {
            allLinesMap.set(startNum + idx, txt);
            allColorsMap.set(startNum + idx, contentColors[idx] || null);
            allCellsMap.set(startNum + idx, contentCells[idx] || null);
          });
          lineRangeFound = true;
          break;
        }
      }

      if (!lineRangeFound) {
        // Fallback to overlap merging if line numbers not in footer
        if (fallbackLines.length === 0) {
          fallbackLines.push(...contentRows);
          fallbackColors.push(...contentColors);
          fallbackCells.push(...contentCells);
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
          fallbackColors.push(...contentColors.slice(overlap));
          fallbackCells.push(...contentCells.slice(overlap));
        }
      }

      let currentAccumulatedLines;
      let currentAccumulatedColors;
      let currentAccumulatedCells;
      if (allLinesMap.size > 0) {
        const keys = Array.from(allLinesMap.keys()).sort((a, b) => a - b);
        currentAccumulatedLines = keys.map((k) => allLinesMap.get(k));
        currentAccumulatedColors = keys.map((k) => allColorsMap.get(k) || null);
        currentAccumulatedCells = keys.map((k) => allCellsMap.get(k) || null);
      } else {
        currentAccumulatedLines = [...fallbackLines];
        currentAccumulatedColors = [...fallbackColors];
        currentAccumulatedCells = [...fallbackCells];
      }
      this._lastCrawledLineColors = currentAccumulatedColors;
      this._lastCrawledLineCells = currentAccumulatedCells;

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
        onPageLines(currentAccumulatedLines, {
          pageCount,
          isLastPage,
          lineColors: currentAccumulatedColors,
          lineCells: currentAccumulatedCells,
        });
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
      this._lastCrawledLineColors = sortedKeys.map((k) => allColorsMap.get(k) || null);
      this._lastCrawledLineCells = sortedKeys.map((k) => allCellsMap.get(k) || null);
      return sortedKeys.map((k) => allLinesMap.get(k));
    }

    this._lastCrawledLineColors = [...fallbackColors];
    this._lastCrawledLineCells = [...fallbackCells];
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
    const mSummaryBtn = document.getElementById('reader-m-summary-btn');
    if (mSummaryBtn) mSummaryBtn.classList.remove('loading');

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

  syncModeLabels() {
    const appMode = Boolean(this.isAppMode?.());
    const closeBtn = document.getElementById('reader-close-btn');
    if (closeBtn) {
      if (appMode) {
        closeBtn.textContent = this.isSnapshotMode ? '✕ 關閉' : (this.isMail ? '← 回信箱' : '← 返回');
        closeBtn.title = this.isSnapshotMode ? '關閉 (ESC)' : '返回 (ESC)';
      } else {
        closeBtn.textContent = '✕ 關閉好讀版';
        closeBtn.title = '關閉好讀版 (ESC)';
      }
    }
    const mobileDock = document.getElementById('reader-mobile-dock');
    if (mobileDock) {
      mobileDock.setAttribute?.('aria-label', appMode ? '文章操作列' : '好讀版操作列');
    }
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
    document.getElementById('reader-m-live-chat-btn')?.classList.add('hidden');
    document.getElementById('reader-m-push-write-btn')?.classList.add('hidden');
    document.getElementById('reader-m-reply-btn')?.classList.add('hidden');
    document.getElementById('reader-m-reply-article-btn')?.classList.add('hidden');
    document.getElementById('reader-terminal-btn')?.classList.add('hidden');
    document.getElementById('reader-m-terminal-btn')?.classList.add('hidden');
    document.getElementById('reader-summary-btn')?.classList.remove('site-cap-hidden');
    document.getElementById('reader-m-summary-btn')?.classList.remove('site-cap-hidden');
    this.isMail = false;
    const prevBtn = document.getElementById('reader-m-prev-btn');
    const nextBtn = document.getElementById('reader-m-next-btn');
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    const mBackBtn = document.getElementById('reader-m-back-btn');
    if (mBackBtn) mBackBtn.textContent = '✕ 關閉';
    this.syncModeLabels();

    this.renderArticle(article, { isStreaming: false, isLastPage: true });
    return true;
  }

  async open(tab, options = {}) {
    if (!tab || !tab.buf) return;

    const autoSummary = Boolean(options && typeof options === 'object' && options.autoSummary === true);
    const openedFromList = Boolean(options && typeof options === 'object' && options.openedFromList === true);
    const screenLines = this.getScreenLines(tab.buf);
    const isArticle = this.isArticleScreen(screenLines);
    const bbsState = tab.view?.getBbsState?.() || '';
    if (!isArticle && this.isNonArticleListOrMenuScreen(screenLines, bbsState)) {
      this.isOpen = false;
      this.modalEl?.classList?.add('hidden');
      this.onShowToast?.('⚠️ 目前終端機位於列表畫面，已返回列表');
      this.onClose?.({ returnToList: false, switchToTerminal: false, tab, openedFromList });
      return;
    }

    const crawlGen = (this._crawlGen = (this._crawlGen || 0) + 1);
    this.activeTab = tab;
    this.openedFromList = openedFromList;
    this.isNavigatingArticle = false;
    this.modalEl.classList.remove('hidden');
    this.isOpen = true;
    this.applyFontSize();
    this.clearPushSection();

    const isMail = Boolean(options && typeof options === 'object' && options.isMail === true) || this.isMailScreen(screenLines);
    this.isMail = isMail;
    tab._lastReaderIsMail = isMail;

    document.getElementById('reader-m-reply-btn')?.classList.toggle('hidden', !(isMail && tab.isConnected));
    document.getElementById('reader-m-reply-article-btn')?.classList.toggle('hidden', !(!isMail && tab.isConnected));
    document.getElementById('reader-m-live-chat-btn')?.classList.toggle('hidden', isMail);
    document.getElementById('reader-m-push-write-btn')?.classList.toggle('hidden', isMail);
    document.getElementById('reader-terminal-btn')?.classList.remove('hidden');
    document.getElementById('reader-m-terminal-btn')?.classList.remove('hidden');
    const aiSupported = this.isAiSummarySupported ? Boolean(this.isAiSummarySupported()) : true;
    document.getElementById('reader-summary-btn')?.classList.toggle('site-cap-hidden', !aiSupported);
    document.getElementById('reader-m-summary-btn')?.classList.toggle('site-cap-hidden', !aiSupported);
    const prevBtn = document.getElementById('reader-m-prev-btn');
    const nextBtn = document.getElementById('reader-m-next-btn');
    if (prevBtn) {
      prevBtn.disabled = !tab.isConnected;
      prevBtn.textContent = isMail ? '‹ 上一封' : '‹ 上一篇';
    }
    if (nextBtn) {
      nextBtn.disabled = !tab.isConnected;
      nextBtn.textContent = isMail ? '下一封 ›' : '下一篇 ›';
    }
    const mBackBtn = document.getElementById('reader-m-back-btn');
    if (mBackBtn) {
      mBackBtn.textContent = openedFromList ? (isMail ? '← 回信箱' : '← 返回列表') : '✕ 關閉';
    }
    this.syncModeLabels();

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

    if (isArticle && tab.isConnected) {
      this.isCrawling = true;
      // Check if current screen already contains article header (fast preview)
      const hasImmediateHeader = screenLines.slice(0, 5).some((l) =>
        /^\s*(?:作者(?:\s*[:：]\s*|\s+)|標題(?:\s*[:：]\s*|\s+)|看板(?:\s*[:：]\s*|\s+))/.test(l) || boardFromHeaderLine(l) !== null
      );
      if (hasImmediateHeader) {
        const initialArticle = ArticleParser.parseLines(screenLines, {
          lineColors: this.getScreenLineColors(tab.buf),
          lineCells: this.getScreenLineCells(tab.buf),
        });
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
          if (this.isOpen === false || this._crawlGen !== crawlGen) return;
          const article = ArticleParser.parseLines(currentLines, {
            lineColors: status.lineColors || null,
            lineCells: status.lineCells || null,
          });
          this.renderArticle(article, {
            isStreaming: !status.isLastPage,
            pageCount: status.pageCount,
            isLastPage: status.isLastPage,
          });
        }, {
          shouldContinue: () => this.isOpen !== false && this._crawlGen === crawlGen,
        });
      } catch (error) {
        if (this._crawlGen !== crawlGen) return;
        this.isCrawling = false;
        this._pendingAutoSummary = false;
        if (autoSummary) this.hideSummary();
        this.onShowToast?.(`文章讀取已停止：${error.message || error}`);
        this.renderArticle(ArticleParser.parseLines(this.getScreenLines(tab.buf), {
          lineColors: this.getScreenLineColors(tab.buf),
          lineCells: this.getScreenLineCells(tab.buf),
        }));
        return;
      } finally {
        if (this._crawlGen === crawlGen) this.isCrawling = false;
      }

      if (this.isOpen === false || this._crawlGen !== crawlGen) return;
      const article = ArticleParser.parseLines(fullLines, {
        lineColors: this._lastCrawledLineColors || null,
        lineCells: this._lastCrawledLineCells || null,
      });
      this.renderArticle(article, { isStreaming: false, isLastPage: true });
      if (this._pendingAutoSummary && this.isOpen && this._crawlGen === crawlGen) {
        this._pendingAutoSummary = false;
        void this.loadSummary(false);
      }
    } else {
      const article = ArticleParser.parseLines(screenLines, {
        lineColors: this.getScreenLineColors(tab.buf),
        lineCells: this.getScreenLineCells(tab.buf),
      });
      this.renderArticle(article);
      if (this._pendingAutoSummary && this.isOpen && this._crawlGen === crawlGen) {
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
      const bodyKey = (article.bodyBlocks || [])
        .map((b) => `${b.text || ''}#${b.ansiSpans ? b.ansiSpans.length : 0}`)
        .join('\n');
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

  appendMediaCards(block, targetContainer) {
    if (!block || !targetContainer) return;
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
  }

  renderBodyBlocks(blocks, targetContainer) {
    if (!blocks || !targetContainer) return;
    const runs = groupBodyBlocksIntoRuns(blocks);
    runs.forEach((run) => {
      if (run.kind === 'line') {
        const block = run.block;
        const p = document.createElement('div');
        p.className = 'reader-line';
        p.innerHTML = this.formatLineHtml(block.text, block.repairedCont, block.previousRepair, block.ansiSpans);
        targetContainer.appendChild(p);
        this.appendMediaCards(block, targetContainer);
        return;
      }

      const wrap = document.createElement('div');
      wrap.className = 'reader-ansi-block-wrap';
      if (wrap.style?.setProperty) {
        wrap.style.setProperty('--ansi-cols', String(run.maxCols));
      } else if (wrap.style) {
        wrap.style['--ansi-cols'] = String(run.maxCols);
      }

      const header = document.createElement('div');
      header.className = 'reader-ansi-block-header';

      const badge = document.createElement('span');
      badge.className = 'reader-ansi-block-badge';
      badge.textContent = run.label;

      const toggleZoom = (e) => {
        e?.stopPropagation?.();
        const isZoomed = wrap.classList.toggle('is-zoomed');
        zoomBtn.setAttribute?.('aria-pressed', isZoomed ? 'true' : 'false');
        zoomBtn.textContent = isZoomed ? '⊡ 符合寬度' : '🔍 放大';
      };

      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'reader-ansi-zoom-btn';
      zoomBtn.textContent = '🔍 放大';
      zoomBtn.setAttribute?.('aria-pressed', 'false');
      zoomBtn.addEventListener('click', toggleZoom);

      header.appendChild(badge);
      header.appendChild(zoomBtn);

      const scrollEl = document.createElement('div');
      scrollEl.className = 'reader-ansi-block-scroll';

      const targetCols = this.activeTab?.buf?.cols || 80;
      const cellRows = run.blocks.map((b) => b.cellRow || buildCellRowFromBlock(b, targetCols));
      const rendered = this.activeTab?.view?.renderCellRowsToDataUrl?.(cellRows, {
        cols: targetCols,
        logicalWidth: 640,
      }) || null;

      if (rendered?.dataUrl) {
        scrollEl.classList.add('has-canvas-img');
        const img = document.createElement('img');
        img.className = 'reader-ansi-canvas-img';
        img.src = rendered.dataUrl;
        img.alt = run.label;
        img.addEventListener('click', toggleZoom);
        scrollEl.appendChild(img);
      } else {
        const innerEl = document.createElement('div');
        innerEl.className = 'reader-ansi-block';

        for (const block of run.blocks) {
          const lineEl = document.createElement('div');
          lineEl.className = 'reader-ansi-line';
          lineEl.innerHTML = this.formatLineHtml(
            block.text,
            block.repairedCont,
            block.previousRepair,
            block.ansiSpans,
            { preserveBgPadding: true },
          );
          innerEl.appendChild(lineEl);
        }

        scrollEl.appendChild(innerEl);
      }
      wrap.appendChild(header);
      wrap.appendChild(scrollEl);
      targetContainer.appendChild(wrap);

      for (const block of run.blocks) {
        this.appendMediaCards(block, targetContainer);
      }
    });
  }

  createYoutubeCard(yt) {
    const card = document.createElement('div');
    card.className = 'reader-yt-card';
    card.innerHTML = `
      <div class="yt-thumb-wrapper" title="點擊直接播放影片">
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

  createPushInlineImage(imageUrl, rawLabel = '推文圖片') {
    const img = document.createElement('img');
    img.className = 'push-inline-img';
    img.referrerPolicy = 'no-referrer';
    if (img.dataset) img.dataset.previewUrl = imageUrl;
    img.src = imageUrl;
    img.alt = String(rawLabel || '推文圖片');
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
    return img;
  }

  handleReaderImageLinkClick(linkEl, e) {
    if (!linkEl) return null;
    const rawUrl = linkEl.dataset?.imgUrl || linkEl.getAttribute?.('href') || linkEl.href || '';
    const normalized = normalizeImageUrl(rawUrl);
    let imageUrl;
    try {
      const parsed = new URL(normalized);
      if (!['http:', 'https:'].includes(parsed.protocol)) return null;
      imageUrl = parsed.href;
    } catch {
      return null;
    }

    e?.preventDefault?.();
    e?.stopPropagation?.();
    this.hidePushHoverPreviewImmediate();

    const row = linkEl.closest?.('.push-item');
    if (row) {
      const mediaTarget = row.querySelector?.('.push-masked-body') || row;
      const existingList = Array.from(mediaTarget.querySelectorAll?.('.push-inline-img') || []);
      const existing = existingList.find(
        (el) => el.dataset?.previewUrl === imageUrl || el.src === imageUrl,
      );
      if (existing) {
        if (existing.classList?.contains?.('hidden')) {
          existing.classList.remove('hidden');
          return 'shown';
        }
        this.openLightbox(existing.src || imageUrl);
        return 'lightbox';
      }
      mediaTarget.appendChild(this.createPushInlineImage(imageUrl, linkEl.textContent || rawUrl));
      this.updateGalleryButton?.();
      return 'inserted';
    }

    this.openLightbox(imageUrl);
    return 'lightbox';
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
          mediaTarget.appendChild(this.createPushInlineImage(imageUrl, imgObj.raw));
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

  formatLineHtml(str, repairedCont = null, prevRepairedCont = null, ansiSpans = null, options = {}) {
    const preserveBgPadding = Boolean(options?.preserveBgPadding);
    if (!str && !(preserveBgPadding && Array.isArray(ansiSpans) && ansiSpans.some((s) => s?.bg >= 1))) {
      return '&nbsp;';
    }
    let text = String(str ?? '');
    let colorSpans = Array.isArray(ansiSpans) && ansiSpans.length > 0 ? ansiSpans : null;
    if (/(?:\x1b|\*|\^\[)\[[0-9;]*m/.test(text)) {
      const parsed = parseLiteralAnsiLine(text);
      text = parsed.plainText;
      if (parsed.spans.length > 0) colorSpans = parsed.spans;
      if (!text && !(preserveBgPadding && colorSpans?.some((s) => s?.bg >= 1))) return '&nbsp;';
    }
    if (preserveBgPadding && colorSpans) {
      let maxBgEnd = 0;
      for (const cs of colorSpans) {
        if (cs && cs.bg >= 1 && cs.end > maxBgEnd) maxBgEnd = cs.end;
      }
      const targetLen = Math.min(80, maxBgEnd);
      if (targetLen > text.length) {
        text = text.padEnd(targetLen, ' ');
      }
    }
    if (!text) return '&nbsp;';
    const spans = [];
    const urlRegex = /(https?:\/\/[^\s\x00-\x1f<>"'()]+|(?:www\.|reurl\.cc\/|tinyurl\.com\/|bit\.ly\/|ptt\.cc\/|imgur\.com\/|i\.imgur\.com\/)[^\s\x00-\x1f<>"'()]+)/gi;
    let match;
    while ((match = urlRegex.exec(text))) {
      let target = match[0];
      if (repairedCont && repairedCont.urlStartCol === match.index && repairedCont.urlPart1 === target) target = repairedCont.repairedUrl;
      if (!/^(?:https?):\/\//i.test(target)) target = 'https://' + target;
      spans.push({ start: match.index, end: match.index + match[0].length, target });
    }
    if (prevRepairedCont) {
      const { contStartCol: start, contToken: token, repairedUrl: target } = prevRepairedCont;
      if (text.slice(start, start + token.length) === token && !spans.some(span => span.start < start + token.length && span.end > start)) {
        spans.push({ start, end: start + token.length, target });
      }
    }
    // Extract AIDs (PTT Article IDs)
    const aidBoard = this.currentArticle && Object.hasOwn(this.currentArticle, 'aidBoard') ? this.currentArticle.aidBoard : this.currentArticle?.board;
    const aids = extractAidsFromLine(text, aidBoard);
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
    while ((match = floorRefRegex.exec(text))) {
      const start = match.index;
      const end = start + match[0].length;
      if (!spans.some(s => (start < s.end && end > s.start))) {
        spans.push({ start, end, isFloorRef: true, floor: match[1] });
      }
    }
    const formatPlainChunk = (chunk) => this.escapeHtml(chunk).replace(/\n/g, '<br>');
    const formatPlainRange = (rangeStart, rangeEnd) => {
      if (rangeEnd <= rangeStart) return '';
      if (!colorSpans) return formatPlainChunk(text.slice(rangeStart, rangeEnd));
      let out = '';
      let pos = rangeStart;
      for (const cs of colorSpans) {
        if (cs.end <= pos || cs.start >= rangeEnd) continue;
        const s = Math.max(cs.start, pos);
        const e = Math.min(cs.end, rangeEnd);
        if (s > pos) out += formatPlainChunk(text.slice(pos, s));
        const classes = [];
        if (typeof cs.fg === 'number' && cs.fg >= 0 && cs.fg <= 15 && cs.fg !== 7) classes.push(`ansi-fg-${cs.fg}`);
        if (typeof cs.bg === 'number' && cs.bg >= 1 && cs.bg <= 7) classes.push(`ansi-bg-${cs.bg}`);
        const escaped = formatPlainChunk(text.slice(s, e));
        out += classes.length > 0 ? `<span class="${classes.join(' ')}">${escaped}</span>` : escaped;
        pos = e;
      }
      if (pos < rangeEnd) out += formatPlainChunk(text.slice(pos, rangeEnd));
      return out;
    };
    let end = 0, html = '';
    for (const span of spans.sort((a, b) => a.start - b.start)) {
      html += formatPlainRange(end, span.start);
      if (span.isAid) {
        const title = `文章代碼 ${span.aid}${span.board ? ` (${span.board})` : ''} • 開啟 PTT 網頁版`;
        html += `<a href="${this.escapeHtml(span.target)}" data-aid="${this.escapeHtml(span.aid)}" data-board="${this.escapeHtml(span.board || '')}" class="reader-link reader-aid-link" target="_blank" rel="noreferrer" title="${this.escapeHtml(title)}">${this.escapeHtml(text.slice(span.start, span.end))}</a>`;
      } else if (span.isFloorRef) {
        html += `<span class="push-floor-ref" data-floor="${this.escapeHtml(span.floor)}">${this.escapeHtml(text.slice(span.start, span.end))}</span>`;
      } else if (isImageUrl(span.target)) {
        const normalizedImgUrl = normalizeImageUrl(span.target);
        html += `<a href="${this.escapeHtml(span.target)}" target="_blank" class="reader-link reader-img-link" data-img-url="${this.escapeHtml(normalizedImgUrl)}" rel="noreferrer">${this.escapeHtml(text.slice(span.start, span.end))}</a>`;
      } else {
        html += `<a href="${this.escapeHtml(span.target)}" target="_blank" class="reader-link" rel="noreferrer">${this.escapeHtml(text.slice(span.start, span.end))}</a>`;
      }
      end = span.end;
    }
    return html + formatPlainRange(end, text.length);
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
    const mSummaryBtn = document.getElementById('reader-m-summary-btn');
    if (mSummaryBtn) mSummaryBtn.classList.remove('loading');
    const refreshBtn = document.getElementById('summary-refresh-btn');
    if (refreshBtn) refreshBtn.disabled = false;
  }

  showPendingSummaryLoading(message = '正在讀取完整文章，完成後將自動生成 AI 懶人包...') {
    const card = document.getElementById('reader-ai-summary-card');
    const body = document.getElementById('summary-card-body');
    const badge = document.getElementById('summary-badge');
    const summaryBtn = document.getElementById('reader-summary-btn');
    const mSummaryBtn = document.getElementById('reader-m-summary-btn');
    const refreshBtn = document.getElementById('summary-refresh-btn');

    if (card) card.classList.remove('hidden');
    if (badge) badge.classList.add('hidden');
    if (summaryBtn) summaryBtn.classList.add('loading');
    if (mSummaryBtn) mSummaryBtn.classList.add('loading');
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
    const mSummaryBtn = document.getElementById('reader-m-summary-btn');
    const refreshBtn = document.getElementById('summary-refresh-btn');

    if (card) card.classList.remove('hidden');
    if (badge) badge.classList.add('hidden');
    if (summaryBtn) summaryBtn.classList.add('loading');
    if (mSummaryBtn) mSummaryBtn.classList.add('loading');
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
      if (mSummaryBtn) mSummaryBtn.classList.remove('loading');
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
          badge.textContent = this.isAppMode?.()
            ? '📱 即時分析 (PTT 網頁離線)'
            : '📱 好讀版即時分析 (PTT 網頁離線)';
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
      if (mSummaryBtn) mSummaryBtn.classList.remove('loading');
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

  async navigateArticle(direction) {
    const dir = direction === 'prev' ? 'prev' : 'next';
    if (
      !this.isOpen ||
      this.isSnapshotMode ||
      this.isNavigatingArticle ||
      !this.activeTab?.isConnected ||
      !this.sendToTab ||
      !this.getConnectionSession
    ) {
      return false;
    }

    const tab = this.activeTab;
    const prevOpenedFromList = this.openedFromList;
    const prevIsMail = this.isMail;
    const prevBtn = document.getElementById('reader-m-prev-btn');
    const nextBtn = document.getElementById('reader-m-next-btn');
    const titleEl = document.getElementById('reader-title');
    const unit = prevIsMail ? '封' : '篇';

    this.isNavigatingArticle = true;
    this._crawlGen = (this._crawlGen || 0) + 1;
    const navGen = this._crawlGen;
    this.isCrawling = false;
    if (prevBtn) prevBtn.disabled = true;
    if (nextBtn) nextBtn.disabled = true;
    if (titleEl) titleEl.textContent = `📖 正在切換至${dir === 'prev' ? `上一${unit}` : `下一${unit}`}...`;

    try {
      const session = await this.getConnectionSession(tab.id);
      const send = (data) => this.sendToTab(tab.id, data, session);
      const isListState = () => ['article-list', 'mail-list'].includes(tab.view?.getBbsState?.());

      // 1. Return to board article list or mail inbox (retry once if still inside article/mail)
      if (!isListState()) {
        const waitBack = this.waitForBufferUpdate(tab, 500);
        await send('\x1b[D');
        await waitBack;
      }
      if (!this.isOpen || this._crawlGen !== navGen) return false;
      if (!isListState()) {
        const waitBack2 = this.waitForBufferUpdate(tab, 500);
        await send('\x1b[D');
        await waitBack2;
      }
      if (!this.isOpen || this._crawlGen !== navGen) return false;
      if (!isListState()) {
        this.onShowToast?.(prevIsMail ? '無法返回信件列表，請切回終端機確認' : '無法返回文章列表，請切回終端機確認');
        return false;
      }

      // 2. Move up/down, skipping deleted articles (up to 4 attempts)
      const moveSeq = dir === 'prev' ? '\x1bOA' : '\x1bOB';
      const deletedRe = /(?:本文已被刪除|\(已被[^)]*刪除\)|-\s*$)/;
      let moved = false;

      for (let attempt = 0; attempt < 4; attempt++) {
        const prevRow = tab.buf.cur_y;
        const prevHash = this.getScreenLines(tab.buf).join('\n');
        const waitMove = this.waitForBufferUpdate(tab, 450);
        await send(moveSeq);
        await waitMove;
        if (!this.isOpen || this._crawlGen !== navGen) return false;

        const newRow = tab.buf.cur_y;
        const newHash = this.getScreenLines(tab.buf).join('\n');
        if (newRow === prevRow && newHash === prevHash) {
          if (!moved) {
            const waitReenter = this.waitForBufferUpdate(tab, 600);
            await send('\r');
            await waitReenter;
            this.onShowToast?.(dir === 'prev' ? `已經是第一${unit}了` : `已經是最後一${unit}了`);
            this.isNavigatingArticle = false;
            if (this.isArticleScreen(this.getScreenLines(tab.buf))) {
              await this.open(tab, { openedFromList: prevOpenedFromList, isMail: prevIsMail });
            }
            return false;
          }
          break;
        }
        moved = true;
        const rowText = tab.view?.getRowText?.(newRow) || this.getScreenLines(tab.buf)[newRow] || '';
        if (!deletedRe.test(rowText)) break;
      }

      // 3. Enter target article/mail
      const waitEnter = this.waitForBufferUpdate(tab, 600);
      await send('\r');
      await waitEnter;
      if (!this.isOpen || this._crawlGen !== navGen) return false;

      if (this.isArticleScreen(this.getScreenLines(tab.buf))) {
        this.isNavigatingArticle = false;
        await this.open(tab, { openedFromList: prevOpenedFromList, isMail: prevIsMail });
        return true;
      }

      this.isNavigatingArticle = false;
      this.onShowToast?.(this.isAppMode?.() ? '無法開啟此項目' : '此項目無法以好讀版開啟');
      this.close({ returnToList: false });
      return false;
    } catch (err) {
      this.onShowToast?.(`切換文章失敗：${err?.message || err}`);
      return false;
    } finally {
      this.isNavigatingArticle = false;
      if (prevBtn) prevBtn.disabled = !this.activeTab?.isConnected || this.isSnapshotMode;
      if (nextBtn) nextBtn.disabled = !this.activeTab?.isConnected || this.isSnapshotMode;
    }
  }

  close(options = {}) {
    const tab = this.activeTab;
    const openedFromList = this.openedFromList;
    const wasSnapshot = this.isSnapshotMode;
    const returnToList = typeof options?.returnToList === 'boolean' ? options.returnToList : false;

    this._crawlGen = (this._crawlGen || 0) + 1;
    this.hidePushHoverPreviewImmediate();
    this.modalEl.classList.add('hidden');
    this.closeLightbox();
    this.hideSummary();
    this.clearPushSection();
    this.isOpen = false;
    this.activeTab = null;
    this.openedFromList = false;
    this.isMail = false;
    this.isNavigatingArticle = false;
    document.getElementById('reader-m-reply-btn')?.classList.add('hidden');
    this.onClose?.({
      returnToList: returnToList && !wasSnapshot,
      switchToTerminal: Boolean(options?.switchToTerminal),
      tab,
      openedFromList,
    });
  }
}

export const articleReader = new ArticleReaderModal();
