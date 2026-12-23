// Saved Articles Modal UI (Search, Board Filter, Inline Notes, AID Jump, Offline Snapshot)

export class SavedArticlesModal {
  constructor({
    doc = typeof document !== 'undefined' ? document : null,
    manager,
    onJumpToAid = () => {},
    onOpenSnapshot = () => {},
    onSaveCurrentArticle = null,
    onShowToast = () => {},
    onCloseFocusTerminal = () => {},
  } = {}) {
    this.doc = doc;
    this.manager = manager;
    this.onJumpToAid = onJumpToAid;
    this.onOpenSnapshot = onOpenSnapshot;
    this.onSaveCurrentArticle = onSaveCurrentArticle;
    this.onShowToast = onShowToast;
    this.onCloseFocusTerminal = onCloseFocusTerminal;

    this.boardFilter = '';
    this.searchQuery = '';
    this.editingNoteId = null;

    this.modalEl = doc?.getElementById('saved-articles-modal') || null;
    this.closeBtn = doc?.getElementById('saved-articles-close-btn') || null;
    this.countEl = doc?.getElementById('saved-articles-count') || null;
    this.saveCurrentBtn = doc?.getElementById('saved-articles-save-current-btn') || null;
    this.exportBtn = doc?.getElementById('saved-articles-export-btn') || null;
    this.importBtn = doc?.getElementById('saved-articles-import-btn') || null;
    this.importFileInput = doc?.getElementById('saved-articles-import-file') || null;
    this.boardSelect = doc?.getElementById('saved-articles-board-filter') || null;
    this.searchInput = doc?.getElementById('saved-articles-search') || null;
    this.listEl = doc?.getElementById('saved-articles-list') || null;

    this.bindEvents();
    this.manager?.onChange?.(() => {
      if (this.isOpen()) this.render();
    });
  }

  bindEvents() {
    this.closeBtn?.addEventListener('click', () => this.close());
    this.modalEl?.addEventListener('click', (e) => {
      if (e.target === this.modalEl) this.close();
    });

    this.saveCurrentBtn?.addEventListener('click', () => {
      this.onSaveCurrentArticle?.();
    });

    this.boardSelect?.addEventListener('change', () => {
      this.boardFilter = this.boardSelect.value || '';
      this.render();
    });

    this.searchInput?.addEventListener('input', () => {
      this.searchQuery = (this.searchInput.value || '').trim().toLowerCase();
      this.render();
    });

    this.exportBtn?.addEventListener('click', () => this.handleExport());
    this.importBtn?.addEventListener('click', () => this.importFileInput?.click?.());
    this.importFileInput?.addEventListener('change', (e) => this.handleImportFile(e));
  }

  isOpen() {
    return Boolean(this.modalEl && !this.modalEl.classList.contains('hidden'));
  }

  open() {
    if (!this.modalEl) return;
    this.editingNoteId = null;
    this.modalEl.classList.remove('hidden');
    this.render();
    this.searchInput?.focus?.();
  }

  close({ focusTerminal = true } = {}) {
    this.editingNoteId = null;
    this.modalEl?.classList.add('hidden');
    if (focusTerminal) this.onCloseFocusTerminal?.();
  }

  getFilteredItems() {
    const all = this.manager?.getAll?.() || [];
    return all.filter((item) => {
      if (this.boardFilter && item.board !== this.boardFilter) return false;
      if (this.searchQuery) {
        const hay = `${item.title} ${item.author} ${item.board} ${item.aid} ${item.note}`.toLowerCase();
        if (!hay.includes(this.searchQuery)) return false;
      }
      return true;
    });
  }

  renderBoardSelect() {
    if (!this.boardSelect || !this.doc?.createElement) return;
    const boards = this.manager?.getBoards?.() || [];
    if (this.boardFilter && !boards.includes(this.boardFilter)) {
      this.boardFilter = '';
    }
    const opts = [];
    const allOpt = this.doc.createElement('option');
    allOpt.value = '';
    allOpt.textContent = '全部看板';
    opts.push(allOpt);
    for (const board of boards) {
      const opt = this.doc.createElement('option');
      opt.value = board;
      opt.textContent = board;
      opts.push(opt);
    }
    if (this.boardSelect.replaceChildren) this.boardSelect.replaceChildren(...opts);
    else {
      this.boardSelect.innerHTML = '';
      opts.forEach((o) => this.boardSelect.appendChild(o));
    }
    this.boardSelect.value = this.boardFilter;
  }

  render() {
    if (!this.listEl || !this.doc?.createElement) return;
    const all = this.manager?.getAll?.() || [];
    if (this.countEl) this.countEl.textContent = String(all.length);
    this.renderBoardSelect();

    const filtered = this.getFilteredItems();
    if (filtered.length === 0) {
      const empty = this.doc.createElement('div');
      empty.className = 'saved-empty';
      empty.textContent = all.length === 0
        ? '目前還沒有收藏的文章。開啟好讀版或閱讀文章時，點擊「🔖 收藏」即可存入 AID 與離線快照！'
        : '沒有符合目前篩選條件的收藏文章。';
      if (this.listEl.replaceChildren) this.listEl.replaceChildren(empty);
      else {
        this.listEl.innerHTML = '';
        this.listEl.appendChild(empty);
      }
      return;
    }

    const cards = filtered.map((item) => this.buildCard(item));
    if (this.listEl.replaceChildren) this.listEl.replaceChildren(...cards);
    else {
      this.listEl.innerHTML = '';
      cards.forEach((c) => this.listEl.appendChild(c));
    }
  }

  buildCard(item) {
    const doc = this.doc;
    const card = doc.createElement('div');
    card.className = 'saved-card';

    const header = doc.createElement('div');
    header.className = 'saved-card-header';

    const badges = doc.createElement('div');
    badges.className = 'saved-card-badges';

    if (item.board) {
      const boardBadge = doc.createElement('span');
      boardBadge.className = 'saved-badge saved-badge-board';
      boardBadge.textContent = item.board;
      badges.appendChild(boardBadge);
    }
    if (item.aid) {
      const aidBadge = doc.createElement('span');
      aidBadge.className = 'saved-badge saved-badge-aid';
      aidBadge.textContent = item.aid;
      badges.appendChild(aidBadge);
    }
    if (item.hasSnapshot) {
      const snapBadge = doc.createElement('span');
      snapBadge.className = 'saved-badge saved-badge-snapshot';
      snapBadge.textContent = '📦 離線快照';
      badges.appendChild(snapBadge);
    }

    const dateEl = doc.createElement('span');
    dateEl.className = 'saved-card-date';
    dateEl.textContent = item.savedAt
      ? new Date(item.savedAt).toLocaleDateString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit' })
      : '';

    header.append(badges, dateEl);

    const titleEl = doc.createElement('div');
    titleEl.className = 'saved-card-title';
    titleEl.textContent = item.title;

    const metaEl = doc.createElement('div');
    metaEl.className = 'saved-card-meta';
    metaEl.textContent = [item.author && `作者：${item.author}`, item.time].filter(Boolean).join(' · ');

    card.append(header, titleEl);
    if (metaEl.textContent) card.appendChild(metaEl);

    if (this.editingNoteId === item.id) {
      const editRow = doc.createElement('form');
      editRow.className = 'saved-note-edit-row';
      const input = doc.createElement('input');
      input.type = 'text';
      input.className = 'saved-note-input';
      input.value = item.note || '';
      input.placeholder = '輸入個人備註（例如：投資整理、待回看）';
      const saveBtn = doc.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'saved-btn-sm saved-btn-primary';
      saveBtn.textContent = '儲存';
      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'saved-btn-sm';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => {
        this.editingNoteId = null;
        this.render();
      });
      editRow.addEventListener('submit', (e) => {
        e.preventDefault();
        this.manager?.updateNote?.(item.id, input.value);
        this.editingNoteId = null;
        this.render();
      });
      editRow.append(input, saveBtn, cancelBtn);
      card.appendChild(editRow);
    } else if (item.note) {
      const noteEl = doc.createElement('div');
      noteEl.className = 'saved-card-note';
      noteEl.textContent = `📝 ${item.note}`;
      card.appendChild(noteEl);
    }

    const actions = doc.createElement('div');
    actions.className = 'saved-card-actions';

    const jumpBtn = doc.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'saved-btn-sm saved-btn-primary';
    jumpBtn.textContent = '🎯 跳回原文';
    const canJump = Boolean(item.aid && item.board);
    jumpBtn.disabled = !canJump;
    jumpBtn.title = canJump ? `透過 ${item.aid} (${item.board}) 跳回 PTT 原文` : '此文章未取得完整看板與 AID';
    jumpBtn.addEventListener('click', () => {
      if (!canJump) return;
      this.close({ focusTerminal: false });
      this.onJumpToAid?.(`${item.aid} (${item.board})`);
    });

    const snapBtn = doc.createElement('button');
    snapBtn.type = 'button';
    snapBtn.className = 'saved-btn-sm';
    snapBtn.textContent = '📖 離線快照';
    snapBtn.disabled = !item.hasSnapshot;
    snapBtn.title = item.hasSnapshot ? '使用好讀版閱讀本機儲存的文章快照' : '此項目未包含離線快照';
    snapBtn.addEventListener('click', () => {
      if (!item.hasSnapshot) return;
      this.close({ focusTerminal: false });
      this.onOpenSnapshot?.(item);
    });

    const noteBtn = doc.createElement('button');
    noteBtn.type = 'button';
    noteBtn.className = 'saved-btn-sm';
    noteBtn.textContent = item.note ? '✏️ 改備註' : '✏️ 備註';
    noteBtn.addEventListener('click', () => {
      this.editingNoteId = item.id;
      this.render();
    });

    const delBtn = doc.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'saved-btn-sm saved-btn-danger';
    delBtn.textContent = '🗑️ 刪除';
    delBtn.addEventListener('click', () => {
      this.manager?.remove?.(item.id);
      this.onShowToast?.(`已移除收藏：${item.title}`);
    });

    actions.append(jumpBtn, snapBtn, noteBtn, delBtn);
    card.appendChild(actions);

    return card;
  }

  handleExport() {
    if (!this.manager?.exportAsJSON || !this.doc?.createElement) return;
    try {
      const json = this.manager.exportAsJSON();
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = this.doc.createElement('a');
      a.href = url;
      a.download = `waterball-saved-articles-${new Date().toISOString().slice(0, 10)}.json`;
      this.doc.body?.appendChild?.(a);
      a.click?.();
      a.remove?.();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.onShowToast?.('✅ 已匯出文章收藏備份檔');
    } catch (err) {
      this.onShowToast?.(`⚠️ 匯出失敗：${err?.message || err}`);
    }
  }

  handleImportFile(event) {
    const file = event?.target?.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const result = this.manager?.importFromJSON?.(ev.target?.result);
      if (result?.success) {
        this.onShowToast?.(`✅ 已匯入 ${result.added} 篇新收藏（共 ${result.total} 篇）`);
      } else {
        this.onShowToast?.(`⚠️ 匯入失敗：${result?.error || '格式錯誤'}`);
      }
      if (this.importFileInput) this.importFileInput.value = '';
    };
    reader.readAsText(file);
  }
}
