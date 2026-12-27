// Complete BBS Terminal Buffer & Grid State Machine
import { repairBrokenUrl, bbsColumns } from './url_repair.js';
import { extractAidsFromLine, detectCurrentBoard } from './aid_helper.js';

// Standard 16 ANSI colors
const BASE_16_COLORS = [
  '#000000', // 0: black
  '#bb0000', // 1: red
  '#00bb00', // 2: green
  '#bbbb00', // 3: yellow / brown
  '#0000bb', // 4: blue
  '#bb00bb', // 5: magenta
  '#00bbbb', // 6: cyan
  '#bbbbbb', // 7: white / light gray
  // Bright (8-15) - with bold / bright attribute (code 1)
  '#555555', // 8: bright black / dark gray
  '#ff5555', // 9: bright red
  '#55ff55', // 10: bright green
  '#ffff55', // 11: bright yellow
  '#5555ff', // 12: bright blue
  '#ff55ff', // 13: bright magenta
  '#55ffff', // 14: bright cyan
  '#ffffff', // 15: bright white
];

// Generate full standard Xterm 256-color palette
export const TERM_COLORS = [...BASE_16_COLORS];
const CUBE_STEPS = [0, 95, 135, 175, 215, 255];
for (let r = 0; r < 6; r++) {
  for (let g = 0; g < 6; g++) {
    for (let b = 0; b < 6; b++) {
      TERM_COLORS.push(`rgb(${CUBE_STEPS[r]}, ${CUBE_STEPS[g]}, ${CUBE_STEPS[b]})`);
    }
  }
}
for (let i = 0; i < 24; i++) {
  const v = 8 + i * 10;
  TERM_COLORS.push(`rgb(${v}, ${v}, ${v})`);
}

export class TermChar {
  constructor(ch = ' ') {
    this.ch = ch;
    this.fg = 7;
    this.bg = 0;
    this.bright = false;
    this.blink = false;
    this.invert = false;
    this.underLine = false;
    this.hyperlink = null;
    this.isLeadByte = false;
    this.isTrailByte = false;
  }

  reset() {
    this.ch = ' ';
    this.fg = 7;
    this.bg = 0;
    this.bright = false;
    this.blink = false;
    this.invert = false;
    this.underLine = false;
    this.hyperlink = null;
    this.isLeadByte = false;
    this.isTrailByte = false;
  }

  copyFrom(other) {
    this.ch = other.ch;
    this.fg = other.fg;
    this.bg = other.bg;
    this.bright = other.bright;
    this.blink = other.blink;
    this.invert = other.invert;
    this.underLine = other.underLine;
    this.hyperlink = other.hyperlink ?? null;
    this.isLeadByte = other.isLeadByte;
    this.isTrailByte = other.isTrailByte;
  }

  copyAttr(other) {
    this.fg = other.fg;
    this.bg = other.bg;
    this.bright = other.bright;
    this.blink = other.blink;
    this.invert = other.invert;
    this.underLine = other.underLine;
    this.hyperlink = other.hyperlink ?? null;
  }

  getFg() {
    if (this.invert) {
      if (typeof this.bg === 'string') return this.bg;
      return (this.bright && typeof this.bg === 'number' && this.bg < 8) ? this.bg + 8 : this.bg;
    }
    if (typeof this.fg === 'string') return this.fg;
    return (this.bright && typeof this.fg === 'number' && this.fg < 8) ? this.fg + 8 : this.fg;
  }

  getBg() {
    if (this.invert) {
      return this.fg;
    }
    return this.bg;
  }
}

export class TermBuf {
  constructor(cols = 80, rows = 24) {
    this.cols = cols;
    this.rows = rows;
    this.cur_x = 0;
    this.cur_y = 0;
    this.cur_x_sav = -1;
    this.cur_y_sav = -1;
    this.cur_attr_sav = null;

    this.scrollTop = 0;
    this.scrollBottom = rows - 1;

    this.curAttr = new TermChar(' ');
    this.newChar = new TermChar(' ');
    this.sgr66LeadAttr = null;
    this.outputBatchDepth = 0;
    this.syncOutputEndGeneration = 0;
    this.syncOutputOrphanEndGeneration = 0;

    this.lines = [];
    for (let r = 0; r < rows; r++) {
      let row = [];
      for (let c = 0; c < cols; c++) {
        row.push(new TermChar(' '));
      }
      this.lines.push(row);
    }

    this.cursorVisible = true;
    this.onUpdate = null;
    this.onBell = null;
    this.timerUpdate = null;
    this.delayedUpdate = false;
    this.synchronizedOutputActive = false;
    this.synchronizedOutputFallback = false;
    this.synchronizedOutputTimer = null;
    this.synchronizedOutputMaxWait = 80;

    // Dirty Rows tracking for high-efficiency differential rendering
    this.dirtyRows = new Uint8Array(rows);
    this.dirtyRows.fill(1); // Initially all rows are dirty for first render
  }

  markRowDirty(r) {
    if (r >= 0 && r < this.rows) {
      this.dirtyRows[r] = 1;
    }
  }

  markRowsDirty(start, end) {
    const s = Math.max(0, Math.min(this.rows - 1, start));
    const e = Math.max(0, Math.min(this.rows - 1, end));
    const min = Math.min(s, e);
    const max = Math.max(s, e);
    for (let r = min; r <= max; r++) {
      this.dirtyRows[r] = 1;
    }
  }

  markAllDirty() {
    this.dirtyRows.fill(1);
  }

  clearDirty() {
    this.dirtyRows.fill(0);
  }

  beginSynchronizedOutput() {
    this.synchronizedOutputActive = true;
  }

  endSynchronizedOutput() {
    if (!this.synchronizedOutputActive) {
      this.syncOutputOrphanEndGeneration++;
      return;
    }
    this.synchronizedOutputActive = false;
    this.syncOutputEndGeneration++;
    this.markAllDirty();
    this.queueUpdate();
  }

  queueUpdate() {
    if (this.onUpdate) this.onUpdate();
  }

  beginOutputBatch() {
    this.outputBatchDepth++;
  }

  endOutputBatch() {
    if (this.outputBatchDepth === 0) return;
    this.outputBatchDepth--;
  }

  getRowText(line) {
    return line.map((cell) => cell?.isTrailByte ? '' : cell?.ch || ' ').join('');
  }

  isFullWidth(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);

    // ASCII (0x00..0x7F) is single-width (1 cell)
    if (code <= 0x7F) return false;

    // Halfwidth Katakana / Halfwidth Hangul / Halfwidth punctuation (0xFF61..0xFFDF) are 1 cell
    if (code >= 0xFF61 && code <= 0xFFDF) return false;

    // Halfwidth forms (0xFFE8..0xFFEE) are 1 cell
    if (code >= 0xFFE8 && code <= 0xFFEE) return false;

    // All other characters (CJK, Big5 double-byte symbols, UAO accented characters, etc.) are 2 cells in BBS terminal grid
    return true;
  }

  clearCellAt(line, col) {
    if (col < 0 || col >= this.cols) return;
    const cell = line[col];
    if (cell.isTrailByte && col > 0) {
      line[col - 1].copyFrom(this.newChar);
    }
    if (cell.isLeadByte && col + 1 < this.cols) {
      line[col + 1].copyFrom(this.newChar);
    }
    cell.copyFrom(this.newChar);
  }

  normalizeDbcsRow(line) {
    for (let col = 0; col < this.cols; col++) {
      const cell = line[col];
      if (cell.isLeadByte) {
        if (col + 1 >= this.cols || !line[col + 1].isTrailByte) {
          cell.copyFrom(this.newChar);
        }
      } else if (cell.isTrailByte) {
        if (col === 0 || !line[col - 1].isLeadByte) {
          cell.copyFrom(this.newChar);
        }
      }
    }
  }

  setHyperlink(url) {
    this.curAttr.hyperlink = url || null;
  }

  puts(str) {
    if (!str) return;
    const cols = this.cols;
    const rows = this.rows;
    const lines = this.lines;

    for (let i = 0; i < str.length; i++) {
      const code = str.codePointAt(i);
      let ch = str.charAt(i);
      if (code > 0xFFFF) {
        ch = str.slice(i, i + 2);
        i++;
      }

      switch (ch) {
        case '\x07': // Bell
          if (typeof this.onBell === 'function') {
            try {
              this.onBell();
            } catch (e) {
              console.warn('onBell error:', e);
            }
          }
          continue;
        case '\b':
          this.sgr66LeadAttr = null;
          this.back();
          continue;
        case '\r':
          this.sgr66LeadAttr = null;
          this.carriageReturn();
          continue;
        case '\n':
        case '\f':
        case '\v':
          this.sgr66LeadAttr = null;
          this.lineFeed();
          continue;
        case '\0':
          continue;
        case '\t':
          this.sgr66LeadAttr = null;
          this.tab();
          continue;
      }

      // Combining Diacritical Marks: attach to preceding character without advancing cursor
      const isCombining = (code >= 0x0300 && code <= 0x036F) ||
                          (code >= 0x1AB0 && code <= 0x1AFF) ||
                          (code >= 0x1DC0 && code <= 0x1DFF) ||
                          (code >= 0x20D0 && code <= 0x20FF) ||
                          (code >= 0xFE20 && code <= 0xFE2F);
      if (isCombining) {
        if (this.cur_x > 0 && this.cur_y < rows) {
          const line = lines[this.cur_y];
          const prevX = this.cur_x - 1;
          const targetX = (line[prevX].isTrailByte && prevX > 0) ? prevX - 1 : prevX;
          line[targetX].ch += ch;
          this.markRowDirty(this.cur_y);
        }
        continue;
      }

      const leadAttr = this.sgr66LeadAttr;
      this.sgr66LeadAttr = null;

      if (this.cur_x >= cols) {
        continue;
      }

      const full = this.isFullWidth(ch);

      // Prevent DBCS wrap overflow beyond col 80
      if (full && this.cur_x >= cols - 1) {
        continue;
      }

      if (this.cur_y >= rows || this.cur_x >= cols) continue;

      const line = lines[this.cur_y];
      const curX = this.cur_x;

      // Sever any existing DBCS pair at curX before overwriting
      if (line[curX].isTrailByte && curX > 0) {
        const prev = line[curX - 1];
        prev.isLeadByte = false;
        prev.isTrailByte = false;
        prev.ch = ' ';
      }
      if (line[curX].isLeadByte && curX + 1 < cols) {
        const next = line[curX + 1];
        next.isLeadByte = false;
        next.isTrailByte = false;
        next.ch = ' ';
      }

      const cell = line[curX];
      cell.ch = ch;
      cell.copyAttr(full && leadAttr ? leadAttr : this.curAttr);
      this.markRowDirty(this.cur_y);

      if (full) {
        cell.isLeadByte = true;
        cell.isTrailByte = false;
        this.cur_x++;
        if (this.cur_x < cols) {
          const nextCell = line[this.cur_x];
          // If nextCell is already part of another DBCS pair, clean up its partner
          if (nextCell.isLeadByte && this.cur_x + 1 < cols) {
            const nextNext = line[this.cur_x + 1];
            nextNext.isLeadByte = false;
            nextNext.isTrailByte = false;
            nextNext.ch = ' ';
          }
          nextCell.ch = '';
          nextCell.copyAttr(this.curAttr);
          nextCell.isLeadByte = false;
          nextCell.isTrailByte = true;
        }
      } else {
        cell.isLeadByte = false;
        cell.isTrailByte = false;
      }
      this.cur_x++;
    }

    this.queueUpdate();
  }

  putDBCS(ch, leadAttr, trailAttr) {
    this.sgr66LeadAttr = null;
    if (this.cur_x >= this.cols - 1) {
      return;
    }
    if (this.cur_y >= this.rows) return;

    const row = this.lines[this.cur_y];
    const col = this.cur_x;
    this.clearCellAt(row, col);
    this.clearCellAt(row, col + 1);

    row[col].ch = ch;
    row[col].copyAttr(leadAttr);
    row[col].isLeadByte = true;
    row[col].isTrailByte = false;
    row[col + 1].ch = '';
    row[col + 1].copyAttr(trailAttr);
    row[col + 1].isLeadByte = false;
    row[col + 1].isTrailByte = true;
    this.cur_x += 2;
    this.markRowDirty(this.cur_y);
    this.queueUpdate();
  }

  back() {
    if (this.cur_x > 0) {
      this.markRowDirty(this.cur_y);
      this.cur_x--;
      this.queueUpdate();
    }
  }

  /**
   * Check if the character directly to the left of the cursor is a DBCS TrailByte (right half of a Chinese char).
   * Used for smart DBCS Backspace (deleting 2 bytes at once).
   */
  isPrevCharDBCS() {
    if (this.cur_x <= 0 || this.cur_y >= this.rows) return false;
    const cell = this.lines[this.cur_y][this.cur_x - 1];
    return cell ? cell.isTrailByte : false;
  }

  /**
   * Check if the character under the cursor is a DBCS LeadByte (left half of a Chinese char).
   * Used for smart DBCS Delete (deleting 2 bytes at once).
   */
  isCurCharDBCSLead() {
    if (this.cur_x >= this.cols || this.cur_y >= this.rows) return false;
    const cell = this.lines[this.cur_y][this.cur_x];
    return cell ? cell.isLeadByte : false;
  }

  tab(param = 1) {
    this.markRowDirty(this.cur_y);
    const mod = this.cur_x % 8;
    this.cur_x += 8 - mod;
    if (param > 1) this.cur_x += 8 * (param - 1);
    if (this.cur_x >= this.cols) this.cur_x = this.cols - 1;
    this.queueUpdate();
  }

  backTab(param = 1) {
    this.markRowDirty(this.cur_y);
    const mod = this.cur_x % 8;
    this.cur_x -= mod > 0 ? mod : 8;
    if (param > 1) this.cur_x -= 8 * (param - 1);
    if (this.cur_x < 0) this.cur_x = 0;
    this.queueUpdate();
  }

  lineFeed() {
    this.markRowDirty(this.cur_y);
    if (this.cur_y < this.scrollBottom) {
      this.cur_y++;
      this.markRowDirty(this.cur_y);
    } else {
      this.delayedUpdate = true;
      this.scroll(false, 1);
    }
    this.queueUpdate();
  }

  carriageReturn() {
    this.markRowDirty(this.cur_y);
    this.cur_x = 0;
    this.queueUpdate();
  }

  gotoPos(x, y) {
    this.sgr66LeadAttr = null;
    this.markRowDirty(this.cur_y);
    this.cur_x = Math.max(0, Math.min(this.cols - 1, x));
    this.cur_y = Math.max(0, Math.min(this.rows - 1, y));
    this.markRowDirty(this.cur_y);
    this.queueUpdate();
  }

  showCursor(show) {
    this.markRowDirty(this.cur_y);
    this.cursorVisible = !!show;
    this.queueUpdate();
  }

  setScrollRegion(top, bottom) {
    this.scrollTop = Math.max(0, Math.min(this.rows - 1, top));
    this.scrollBottom = Math.max(this.scrollTop, Math.min(this.rows - 1, bottom));
    this.gotoPos(0, 0);
    this.markAllDirty();
  }

  scroll(up, n = 1) {
    const scrollStart = this.scrollTop;
    const scrollEnd = this.scrollBottom;
    const lines = this.lines;
    const cols = this.cols;
    if (scrollStart >= scrollEnd) return;
    this.delayedUpdate = true;
    this.markRowsDirty(scrollStart, scrollEnd);

    if (n >= scrollEnd - scrollStart + 1) {
      for (let r = scrollStart; r <= scrollEnd; r++) {
        for (let c = 0; c < cols; c++) lines[r][c].copyFrom(this.newChar);
      }
      this.queueUpdate();
      return;
    }

    const count = Math.min(n, scrollEnd - scrollStart + 1);

    if (up) {
      // Move lines down within [scrollStart, scrollEnd] (Insert lines at top)
      for (let i = 0; i < count; i++) {
        const line = lines.splice(scrollEnd, 1)[0];
        for (let c = 0; c < cols; c++) line[c].copyFrom(this.newChar);
        lines.splice(scrollStart, 0, line);
      }
    } else {
      // Move lines up within [scrollStart, scrollEnd] (Delete lines at top / scroll up)
      for (let i = 0; i < count; i++) {
        const line = lines.splice(scrollStart, 1)[0];
        for (let c = 0; c < cols; c++) line[c].copyFrom(this.newChar);
        lines.splice(scrollEnd, 0, line);
      }
    }
    this.queueUpdate();
  }

  insertLine(param = 1) {
    const scrollStart = this.scrollTop;
    if (this.cur_y < this.scrollBottom) {
      this.scrollTop = this.cur_y;
      this.scroll(true, param);
    }
    this.scrollTop = scrollStart;
    this.markRowsDirty(this.cur_y, this.scrollBottom);
    this.queueUpdate();
  }

  deleteLine(param = 1) {
    const scrollStart = this.scrollTop;
    this.scrollTop = this.cur_y;
    this.scroll(false, param);
    this.scrollTop = scrollStart;
    this.markRowsDirty(this.cur_y, this.scrollBottom);
    this.queueUpdate();
  }

  insertChar(param = 1) {
    if (this.cur_y < 0 || this.cur_y >= this.rows) return;
    const line = this.lines[this.cur_y];
    const cols = this.cols;
    const cur_x = this.cur_x;
    if (cur_x >= cols) return;

    const count = Math.min(param, cols - cur_x);
    this.markRowDirty(this.cur_y);
    for (let c = cols - 1; c >= cur_x + count; c--) {
      line[c].copyFrom(line[c - count]);
    }
    for (let c = cur_x; c < cur_x + count; c++) {
      this.clearCellAt(line, c);
    }
    this.normalizeDbcsRow(line);
    this.queueUpdate();
  }

  del(param = 1) {
    if (this.cur_y < 0 || this.cur_y >= this.rows) return;
    const line = this.lines[this.cur_y];
    const cols = this.cols;
    const cur_x = this.cur_x;
    if (cur_x >= cols) return;

    const count = Math.min(param, cols - cur_x);
    this.markRowDirty(this.cur_y);
    for (let c = cur_x; c < cols - count; c++) {
      line[c].copyFrom(line[c + count]);
    }
    for (let c = cols - count; c < cols; c++) {
      this.clearCellAt(line, c);
    }
    this.normalizeDbcsRow(line);
    this.queueUpdate();
  }

  eraseChar(param = 1) {
    if (this.cur_y < 0 || this.cur_y >= this.rows) return;
    const line = this.lines[this.cur_y];
    const cols = this.cols;
    const cur_x = this.cur_x;
    if (cur_x >= cols) return;
    const n = Math.min(cols, cur_x + param);
    for (let col = cur_x; col < n; col++) {
      this.clearCellAt(line, col);
    }
    this.normalizeDbcsRow(line);
    this.markRowDirty(this.cur_y);
    this.queueUpdate();
  }

  eraseLine(param = 0) {
    if (this.cur_y < 0 || this.cur_y >= this.rows) return;
    const line = this.lines[this.cur_y];
    const cols = this.cols;
    switch (param) {
      case 0: // Erase right
        for (let col = this.cur_x; col < cols; col++) {
          this.clearCellAt(line, col);
        }
        break;
      case 1: // Erase left
        for (let col = 0; col <= this.cur_x && col < cols; col++) {
          this.clearCellAt(line, col);
        }
        break;
      case 2: // Erase all
        for (let col = 0; col < cols; col++) {
          this.clearCellAt(line, col);
        }
        break;
    }
    this.normalizeDbcsRow(line);
    this.markRowDirty(this.cur_y);
    this.queueUpdate();
  }

  clear(param = 0) {
    this.sgr66LeadAttr = null;
    const rows = this.rows;
    const cols = this.cols;
    const lines = this.lines;

    switch (param) {
      case 0: { // From cursor to end of screen
        if (this.cur_y >= 0 && this.cur_y < rows) {
          const line = lines[this.cur_y];
          for (let col = this.cur_x; col < cols; col++) {
            this.clearCellAt(line, col);
          }
        }
        for (let row = this.cur_y + 1; row < rows; row++) {
          const line = lines[row];
          for (let col = 0; col < cols; col++) {
            this.clearCellAt(line, col);
          }
        }
        this.markRowsDirty(Math.max(0, this.cur_y), rows - 1);
        break;
      }
      case 1: { // From start of screen to cursor
        for (let row = 0; row < this.cur_y && row < rows; row++) {
          const line = lines[row];
          for (let col = 0; col < cols; col++) {
            this.clearCellAt(line, col);
          }
        }
        if (this.cur_y >= 0 && this.cur_y < rows) {
          const line = lines[this.cur_y];
          for (let col = 0; col <= this.cur_x && col < cols; col++) {
            this.clearCellAt(line, col);
          }
        }
        this.markRowsDirty(0, Math.min(rows - 1, this.cur_y));
        break;
      }
      case 2: { // Entire screen
        this.delayedUpdate = true;
        for (let row = 0; row < rows; row++) {
          const line = lines[row];
          for (let col = 0; col < cols; col++) {
            this.clearCellAt(line, col);
          }
        }
        this.markAllDirty();
        break;
      }
    }
    for (let row = 0; row < rows; row++) {
      this.normalizeDbcsRow(lines[row]);
    }
    this.queueUpdate();
  }

  setAttr(params) {
    for (let i = 0; i < params.length; i++) {
      const v = params[i];
      switch (v) {
        case 0: { // reset (preserve active OSC 8 hyperlink per specification)
          const savedLink = this.curAttr.hyperlink;
          this.curAttr.reset();
          this.curAttr.hyperlink = savedLink;
          break;
        }
        case 1: // bright
          this.curAttr.bright = true;
          break;
        case 4: // underline
          this.curAttr.underLine = true;
          break;
        case 5: // blink
        case 6:
          this.curAttr.blink = true;
          break;
        case 7: // invert
          this.curAttr.invert = true;
          break;
        case 22: // normal brightness
          this.curAttr.bright = false;
          break;
        case 24: // not underlined
          this.curAttr.underLine = false;
          break;
        case 25: // not blinking
          this.curAttr.blink = false;
          break;
        case 27: // not inverted
          this.curAttr.invert = false;
          break;
        case 66: { // PTT SGR 66: dual-color full-width character (preceding attrs = left, following = right)
          const lead = new TermChar(' ');
          lead.copyAttr(this.curAttr);
          this.sgr66LeadAttr = lead;
          break;
        }
        default:
          if (v >= 30 && v <= 37) {
            this.curAttr.fg = v - 30;
          } else if (v === 38) {
            // Extended foreground: 38;5;n (256 colors) or 38;2;r;g;b (TrueColor)
            if (i + 2 < params.length && params[i + 1] === 5) {
              const colorIdx = params[i + 2];
              if (colorIdx >= 0 && colorIdx < 256) {
                this.curAttr.fg = colorIdx;
              }
              i += 2;
            } else if (i + 4 < params.length && params[i + 1] === 2) {
              const r = Math.max(0, Math.min(255, params[i + 2] || 0));
              const g = Math.max(0, Math.min(255, params[i + 3] || 0));
              const b = Math.max(0, Math.min(255, params[i + 4] || 0));
              this.curAttr.fg = `rgb(${r},${g},${b})`;
              i += 4;
            }
          } else if (v === 39) {
            this.curAttr.fg = 7;
          } else if (v >= 40 && v <= 47) {
            this.curAttr.bg = v - 40;
          } else if (v === 48) {
            // Extended background: 48;5;n (256 colors) or 48;2;r;g;b (TrueColor)
            if (i + 2 < params.length && params[i + 1] === 5) {
              const colorIdx = params[i + 2];
              if (colorIdx >= 0 && colorIdx < 256) {
                this.curAttr.bg = colorIdx;
              }
              i += 2;
            } else if (i + 4 < params.length && params[i + 1] === 2) {
              const r = Math.max(0, Math.min(255, params[i + 2] || 0));
              const g = Math.max(0, Math.min(255, params[i + 3] || 0));
              const b = Math.max(0, Math.min(255, params[i + 4] || 0));
              this.curAttr.bg = `rgb(${r},${g},${b})`;
              i += 4;
            }
          } else if (v === 49) {
            this.curAttr.bg = 0;
          } else if (v >= 90 && v <= 97) {
            // Bright/high-intensity foreground (xterm 90-97)
            this.curAttr.fg = (v - 90) + 8;
          } else if (v >= 100 && v <= 107) {
            // Bright/high-intensity background (xterm 100-107)
            this.curAttr.bg = (v - 100) + 8;
          }
          break;
      }
    }
  }

  /**
   * Extract plain text from terminal selection range
   */
  getText(startX, startY, endX, endY) {
    let sX = startX, sY = startY, eX = endX, eY = endY;
    if (sY > eY || (sY === eY && sX > eX)) {
      [sX, sY, eX, eY] = [eX, eY, sX, sY];
    }

    const lines = [];
    for (let r = sY; r <= eY; r++) {
      if (r < 0 || r >= this.rows) continue;
      const colStart = (r === sY) ? Math.max(0, sX) : 0;
      const colEnd = (r === eY) ? Math.min(this.cols - 1, eX) : this.cols - 1;
      let rowText = '';

      for (let c = colStart; c <= colEnd; c++) {
        const cell = this.lines[r][c];
        if (!cell) continue;
        if (cell.isLeadByte) {
          rowText += cell.ch;
        } else if (cell.isTrailByte) {
          // Trail byte is already part of the lead byte's full-width char
          continue;
        } else {
          rowText += cell.ch || ' ';
        }
      }
      lines.push(rowText.replace(/\s+$/, ''));
    }
    return lines.join('\r\n');
  }

  /**
   * Extract ANSI color-formatted text from terminal selection range
   */
  getAnsiText(startX, startY, endX, endY) {
    let sX = startX, sY = startY, eX = endX, eY = endY;
    if (sY > eY || (sY === eY && sX > eX)) {
      [sX, sY, eX, eY] = [eX, eY, sX, sY];
    }

    const defaultAttr = { fg: 7, bg: 0, bright: false, underLine: false, invert: false, blink: false };
    const attrsEqual = (a, b) => (
      a.fg === b.fg &&
      a.bg === b.bg &&
      Boolean(a.bright) === Boolean(b.bright) &&
      Boolean(a.underLine) === Boolean(b.underLine) &&
      Boolean(a.invert) === Boolean(b.invert) &&
      Boolean(a.blink) === Boolean(b.blink)
    );
    const isDefaultAttr = (a) => attrsEqual(a, defaultAttr);
    const snapshotAttr = (cell) => ({
      fg: cell.fg,
      bg: cell.bg,
      bright: Boolean(cell.bright),
      underLine: Boolean(cell.underLine),
      invert: Boolean(cell.invert),
      blink: Boolean(cell.blink),
    });
    const pushColorCodes = (codes, fg, bg, includeFg, includeBg) => {
      if (includeFg) {
        if (typeof fg === 'number' && fg >= 0 && fg <= 7) codes.push(30 + fg);
        else if (typeof fg === 'number' && fg >= 8 && fg < 256) codes.push(38, 5, fg);
      }
      if (includeBg) {
        if (typeof bg === 'number' && bg >= 0 && bg <= 7) codes.push(40 + bg);
        else if (typeof bg === 'number' && bg >= 8 && bg < 256) codes.push(48, 5, bg);
      }
    };
    const buildSgrCodes = (fromAttr, toAttr) => {
      if (attrsEqual(fromAttr, toAttr)) return [];
      if (isDefaultAttr(toAttr)) return [0];

      const needsReset = (
        (fromAttr.bright && !toAttr.bright) ||
        (fromAttr.underLine && !toAttr.underLine) ||
        (fromAttr.blink && !toAttr.blink) ||
        (fromAttr.invert && !toAttr.invert)
      );
      const codes = [];
      if (needsReset) {
        codes.push(0);
        if (toAttr.bright) codes.push(1);
        if (toAttr.underLine) codes.push(4);
        if (toAttr.blink) codes.push(5);
        if (toAttr.invert) codes.push(7);
        pushColorCodes(codes, toAttr.fg, toAttr.bg, toAttr.fg !== 7, toAttr.bg !== 0);
      } else {
        if (toAttr.bright && !fromAttr.bright) codes.push(1);
        if (toAttr.underLine && !fromAttr.underLine) codes.push(4);
        if (toAttr.blink && !fromAttr.blink) codes.push(5);
        if (toAttr.invert && !fromAttr.invert) codes.push(7);
        pushColorCodes(codes, toAttr.fg, toAttr.bg, toAttr.fg !== fromAttr.fg, toAttr.bg !== fromAttr.bg);
      }
      return codes;
    };

    const lines = [];

    for (let r = sY; r <= eY; r++) {
      if (r < 0 || r >= this.rows) continue;
      const colStart = (r === sY) ? Math.max(0, sX) : 0;
      const colEnd = (r === eY) ? Math.min(this.cols - 1, eX) : this.cols - 1;
      let rowText = '';
      let lastAttr = { ...defaultAttr };

      for (let c = colStart; c <= colEnd; c++) {
        const cell = this.lines[r][c];
        if (!cell || cell.isTrailByte) continue;

        const trailCell = (cell.isLeadByte && c + 1 < this.cols && this.lines[r][c + 1]?.isTrailByte)
          ? this.lines[r][c + 1]
          : null;
        const isDualColor = Boolean(trailCell && !attrsEqual(cell, trailCell));

        if (isDualColor) {
          const leftCodes = buildSgrCodes(lastAttr, cell);
          const rightCodes = buildSgrCodes(cell, trailCell);
          rowText += `\x15[${[...leftCodes, 66, ...rightCodes].join(';')}m`;
          lastAttr = snapshotAttr(trailCell);
          rowText += cell.ch;
        } else {
          if (!attrsEqual(lastAttr, cell)) {
            if (isDefaultAttr(cell)) {
              rowText += '\x15[m';
            } else {
              rowText += `\x15[${buildSgrCodes(lastAttr, cell).join(';')}m`;
            }
            lastAttr = snapshotAttr(cell);
          }
          rowText += cell.isLeadByte ? cell.ch : (cell.ch || ' ');
        }
      }
      rowText += '\x15[m';
      lines.push(rowText);
    }
    return lines.join('\r\n');
  }

  /**
   * Find all URLs on a specific row
   */
  getUrlsInRow(row) {
    if (row < 0 || row >= this.rows) return [];
    const oscUrls = [];
    const rowCells = this.lines[row];
    for (let c = 0; c < this.cols;) {
      const link = rowCells[c]?.hyperlink;
      if (!link) {
        c++;
        continue;
      }
      const startCol = c;
      let endCol = c;
      let raw = '';
      while (c < this.cols && rowCells[c]?.hyperlink === link) {
        const cell = rowCells[c];
        endCol = c;
        if (!cell.isTrailByte) raw += cell.ch || ' ';
        c++;
      }
      oscUrls.push({
        raw,
        url: link,
        startCol,
        endCol,
        row,
        isOsc8: true,
      });
    }

    let lineStr = '';
    const colMap = [];

    for (let c = 0; c < this.cols; c++) {
      const cell = this.lines[row][c];
      if (!cell) continue;
      if (cell.isTrailByte) continue;
      const ch = cell.ch || ' ';
      lineStr += ch;
      for (let unit = 0; unit < ch.length; unit++) {
        colMap.push({ start: c, end: cell.isLeadByte ? c + 1 : c });
      }
    }

    const urlRegex = /https?:\/\/[^\s\x00-\x1f<>"'()]+|telnet:\/\/[^\s\x00-\x1f<>"'()]+|ftp:\/\/[^\s\x00-\x1f<>"'()]+|(?<![0-9a-zA-Z_.-])(?:www\.|reurl\.cc\/|tinyurl\.com\/|bit\.ly\/|ptt\.cc\/)[^\s\x00-\x1f<>"'()]+/gi;
    let match;
    const urls = [];
    while ((match = urlRegex.exec(lineStr)) !== null) {
      const matchStart = match.index;
      const matchEnd = match.index + match[0].length - 1;
      const startCol = colMap[matchStart]?.start ?? 0;
      const endCol = colMap[matchEnd]?.end ?? (this.cols - 1);
      let cleanUrl = match[0].replace(/[.,;:!?]+$/, '');
      let targetUrl = cleanUrl;
      if (!/^(https?|telnet|ftp):\/\//i.test(targetUrl)) {
        targetUrl = 'https://' + targetUrl;
      }
      urls.push({
        raw: match[0],
        url: targetUrl,
        startCol,
        endCol,
        row,
      });
    }

    // Auto-repair broken URLs spanning across lines in BBS (80-col wrap):
    // 1. If this row ends with a broken URL that continues onto row + 1
    if (urls.length > 0 && row + 1 < this.rows) {
      const lastUrl = urls[urls.length - 1];
      const nextLineStr = this.getRowText(this.lines[row + 1]);
      const pushAuthor = this.extractPushAuthor(lineStr);
      const repaired = repairBrokenUrl(lineStr, nextLineStr, pushAuthor, { columns: this.cols });
      if (repaired && repaired.urlPart1 === lastUrl.raw) {
        lastUrl.url = repaired.repairedUrl;
        lastUrl.repaired = true;
        lastUrl.repairRows = [row, row + 1];
        lastUrl.continuation = {
          row: row + 1,
          startCol: bbsColumns(nextLineStr.slice(0, repaired.contStartCol)),
          endCol: bbsColumns(nextLineStr.slice(0, repaired.contEndCol + 1)) - 1,
          token: repaired.contToken,
        };
      }
    }

    // 2. If this row contains the continuation token from row - 1
    if (row > 0) {
      const prevLineStr = this.getRowText(this.lines[row - 1]);
      const prevPushAuthor = this.extractPushAuthor(prevLineStr);
      const repaired = repairBrokenUrl(prevLineStr, lineStr, prevPushAuthor, { columns: this.cols });
      if (repaired && repaired.contToken) {
        const contStartCol = colMap[repaired.contStartCol]?.start ?? repaired.contStartCol;
        const contEndCol = colMap[repaired.contEndCol]?.end ?? (contStartCol + repaired.contToken.length - 1);
        const alreadyMatched = urls.some((u) => u.startCol <= contStartCol && u.endCol >= contEndCol);
        if (!alreadyMatched) {
          urls.push({
            raw: repaired.contToken,
            url: repaired.repairedUrl,
            startCol: contStartCol,
            endCol: contEndCol,
            row,
            isContinuation: true,
            originRow: row - 1,
            repairRows: [row - 1, row],
          });
        }
      }
    }

    if (oscUrls.length === 0) return urls;
    const filteredRegexUrls = urls.filter(
      (u) => !oscUrls.some((o) => u.startCol <= o.endCol && u.endCol >= o.startCol)
    );
    return [...oscUrls, ...filteredRegexUrls].sort((a, b) => a.startCol - b.startCol);
  }

  extractPushAuthor(lineStr) {
    if (!lineStr) return null;
    const match = lineStr.match(/^[推噓→]\s+([a-zA-Z0-9_-]+)\s*[:：]/);
    return match ? match[1] : null;
  }

  /**
   * Find URL at a specific (col, row) coordinate on the screen
   */
  findUrlAt(col, row) {
    const urls = this.getUrlsInRow(row);
    for (const u of urls) {
      if (col >= u.startCol && col <= u.endCol) {
        return u;
      }
    }
    return null;
  }

  /**
   * Find all Article IDs (AIDs) on a specific row
   */
  getAidsInRow(row) {
    if (row < 0 || row >= this.rows) return [];
    let lineStr = '';
    const colMap = [];

    for (let c = 0; c < this.cols; c++) {
      const cell = this.lines[row][c];
      if (!cell) continue;
      if (cell.isTrailByte) continue;
      const ch = cell.ch || ' ';
      lineStr += ch;
      for (let unit = 0; unit < ch.length; unit++) {
        colMap.push({ start: c, end: cell.isLeadByte ? c + 1 : c });
      }
    }

    const currentBoard = detectCurrentBoard(this);
    const rawAids = extractAidsFromLine(lineStr, currentBoard);
    const aids = [];

    for (const item of rawAids) {
      const startCol = colMap[item.startCol]?.start ?? item.startCol;
      const endCol = colMap[item.endCol]?.end ?? item.endCol;
      aids.push({
        type: 'aid',
        aid: item.aid,
        cleanAid: item.cleanAid,
        board: item.board,
        url: item.url,
        raw: item.raw,
        startCol,
        endCol,
        row,
      });
    }

    return aids;
  }

  /**
   * Find AID at a specific (col, row) coordinate on the screen
   */
  findAidAt(col, row) {
    const aids = this.getAidsInRow(row);
    for (const a of aids) {
      if (col >= a.startCol && col <= a.endCol) {
        return a;
      }
    }
    return null;
  }

  /**
   * Search for text across all rows in the buffer
   * Returns: Array of { row, startCol, endCol, text }
   */
  findMatches(query, caseSensitive = false) {
    if (!query || query.trim() === '') return [];
    const matches = [];
    const target = caseSensitive ? query : query.toLowerCase();

    for (let r = 0; r < this.rows; r++) {
      let lineStr = '';
      const colMap = [];

      for (let c = 0; c < this.cols; c++) {
        const cell = this.lines[r][c];
        if (!cell) continue;
        if (cell.isLeadByte) {
          lineStr += cell.ch;
          colMap.push({ start: c, end: c + 1 });
        } else if (cell.isTrailByte) {
          continue;
        } else {
          lineStr += cell.ch || ' ';
          colMap.push({ start: c, end: c });
        }
      }

      const searchStr = caseSensitive ? lineStr : lineStr.toLowerCase();
      let startIndex = 0;
      while (startIndex < searchStr.length) {
        const matchIdx = searchStr.indexOf(target, startIndex);
        if (matchIdx === -1) break;

        const matchEndIdx = matchIdx + target.length - 1;
        const startCol = colMap[matchIdx]?.start ?? 0;
        const endCol = colMap[matchEndIdx]?.end ?? (this.cols - 1);

        matches.push({
          row: r,
          startCol,
          endCol,
          text: lineStr.substring(matchIdx, matchIdx + target.length),
        });

        startIndex = matchIdx + Math.max(1, target.length);
      }
    }

    return matches;
  }
}
