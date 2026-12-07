// 메모 본문 편집기 (휴대폰 편집 화면과 Windows 메모 창이 함께 사용)
//  - 하단 서식 막대 (한 줄, 좁으면 좌우 스크롤)
//  - 글자를 드래그하면 뜨는 보조 창 (아이콘만, 좁으면 두 줄)
//  - 글씨체 / 크기(pt) / 글자색·형광펜 / 체크박스 줄
import { pending } from './pending.js';
import { I } from './icons.js';
import { h, sanitize, htmlToText, compressImage, debounce, toast } from './util.js';
import { showMenu, closeMenu } from './ui.js';
import { FONT_GROUPS, FONTS, ensureFont, previewFont, ensureFontsIn, fontStack } from './fonts.js';
import { DeletionLog } from './history.js';
import { applyHanging, markerOf } from './indent.js';
import { wrapInlineRuns, splitAtBreaks, leafBlocks, normalizeAll, blockText, findDeletions, merge3 } from './lines.js';

export const TEXT_COLORS = [
  { name: '기본', value: null }, { name: '빨강', value: '#e03131' }, { name: '주황', value: '#e8590c' },
  { name: '초록', value: '#2f9e44' }, { name: '파랑', value: '#1971c2' }, { name: '남색', value: '#364fc7' },
  { name: '보라', value: '#9c36b5' }, { name: '분홍', value: '#d6336c' }, { name: '갈색', value: '#8d5524' },
  { name: '회색', value: '#868e96' },
];
export const HIGHLIGHTS = [
  { name: '없음', value: null }, { name: '노랑', value: '#fde047' }, { name: '연두', value: '#a7f3a0' },
  { name: '하늘', value: '#a5d8ff' }, { name: '분홍', value: '#fcc2d7' }, { name: '주황', value: '#ffc078' },
];
// 글머리 모양: [이름표, 이름]. 버튼을 누르면 마지막에 고른 모양 (처음엔 대시). 고른 모양은 계정에 저장 → 모든 기기 공통
const BULLETS = [['dash', '대시 -'], ['dot', '작은 점 •'], ['square', '작은 네모 ▪'], ['note', '참고 ※']];
const BULLET_KEY = 'sticky.bullet';
const lastBullet = () => { try { const v = localStorage.getItem(BULLET_KEY); return BULLETS.some(([k]) => k === v) ? v : 'dash'; } catch { return 'dash'; } };
const BULLET_MARK = {
  dash: (y) => `<path d="M2.5 ${y}h5" stroke-width="2"/>`,
  dot: (y) => `<circle cx="5" cy="${y}" r="1.6" fill="currentColor" stroke="none"/>`,
  square: (y) => `<rect x="3.2" y="${y - 1.8}" width="3.6" height="3.6" fill="currentColor" stroke="none"/>`,
  note: (y) => `<text x="5" y="${y + 3.2}" font-size="9.5" font-weight="700" text-anchor="middle" fill="currentColor" stroke="none">※</text>`,
};
/** 글머리 아이콘: 기호 두 줄 + 줄 (size: 아이콘 크기) */
const bulletIcon = (k, size = 20) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">${BULLET_MARK[k](8)}<path d="M11 8h10.5M11 16h10.5" opacity=".55"/></svg>`;
// 글머리는 줄 맨 앞에 치는 글자 그대로 (키보드로 '- ' 친 것과 똑같음 → 들여쓰기 없음, 내어쓰기는 자동)
const BULLET_CHAR = { dash: '-', dot: '•', square: '▪', note: '※' };
const styleOfMarker = (m) => Object.keys(BULLET_CHAR).find((k) => BULLET_CHAR[k] === m) || null;
const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 48, 60, 72];
// 실행 후 정리용 표시값 (브라우저 기본 명령이 만든 표시를 원하는 값으로 바꿈)
const MARK_COLOR = 'rgb(1, 2, 3)', MARK_FONT = 'sticky-default-font', MARK_SIZE = 'xxx-large';

const isTouch = matchMedia('(pointer: coarse)').matches;

export class Editor {
  constructor(store, id) {
    this.store = store;
    this.id = id;
    this.lastSaved = null;
    this.savedRange = null;
    this.pendingSize = null;
    this.save = debounce(() => this.saveNow(), 400);
    this.history = new DeletionLog(store, id, () => this.currentHtml());

    this.body = h('div', {
      class: 'editor-body', contenteditable: 'true', spellcheck: 'false',
      'data-placeholder': '메모하기...',
    });
    this.fileInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onChange: (e) => this.insertImages(e.target.files) });

    this.sizeControls = [];
    this.stateButtons = [];
    this.formatBar = this.buildBottomBar();
    this.floatBar = this.buildFloatBar();
    // 글자를 선택하는 동안 하단 막대 자리가 보조 창(두 줄)으로 바뀜 (휴대폰·PC 공통)
    this.docked = true;
    this.useFloat = false; // 글자를 선택해도 하단 막대는 그대로 (따로 뜨는 보조 창 없음)
    this.toolbar = h('div', { class: 'toolbar-wrap' }, this.formatBar);
    // PC: 메모 창이 넓으면 하단 막대를 비율 그대로 조금 키움 (최대 1.3배, 좁은 창에서는 그대로)
    if (document.body.classList.contains('is-desktop')) {
      const fit = () => {
        const bar = this.formatBar;
        bar.style.zoom = '';
        const cs = getComputedStyle(bar);
        const natural = [...bar.children].reduce((t, c) => t + (c.offsetParent ? c.getBoundingClientRect().width + parseFloat(getComputedStyle(c).marginLeft) + parseFloat(getComputedStyle(c).marginRight) : 0), 0)
          + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
        const avail = this.toolbar.clientWidth;
        if (!natural || !avail) return;
        const z = Math.min(1.3, Math.max(1, (avail - 6) / natural));
        bar.style.zoom = z > 1.01 ? z.toFixed(3) : '';
      };
      new ResizeObserver(() => requestAnimationFrame(fit)).observe(this.toolbar);
    }
    if (this.docked) this.floatBar.classList.add('docked');
    else document.body.append(this.floatBar);

    const b = this.body;
    b.addEventListener('input', (e) => this.onInput(e));
    b.addEventListener('paste', (e) => this.onPaste(e));
    // 이 앱에서 복사·잘라내기한 내용에는 표시를 붙여 둠 → 메모끼리 붙여넣을 때는 서식 유지
    const markCopy = (e) => {
      const sel = document.getSelection();
      if (!sel.rangeCount || sel.isCollapsed || !b.contains(sel.anchorNode)) return;
      const div = document.createElement('div');
      div.append(sel.getRangeAt(0).cloneContents());
      e.clipboardData.setData('text/html', APP_MARK + sanitize(div.innerHTML));
      e.clipboardData.setData('text/plain', sel.toString());
      e.preventDefault();
      if (e.type === 'cut') { document.execCommand('delete'); this.changed(); }
    };
    b.addEventListener('copy', markCopy);
    b.addEventListener('cut', markCopy);
    b.addEventListener('drop', (e) => {
      const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
      if (files.length) { e.preventDefault(); this.insertImages(files); }
    });
    b.addEventListener('keydown', (e) => this.onKey(e));
    b.addEventListener('blur', () => this.save.flush());
    b.addEventListener('click', (e) => {
      const a = e.target.closest('a');
      if (a && (e.ctrlKey || e.metaKey)) window.open(a.href, '_blank');
    });
    // 체크박스 누르기 (마우스 / 터치)
    b.addEventListener('mousedown', (e) => { if (this.hitCheckbox(e)) e.preventDefault(); });
    b.addEventListener('touchstart', (e) => { if (this.hitCheckbox(e.touches[0])) e.preventDefault(); }, { passive: false });
    // 드래그 중에는 보조 창 숨김
    // (휴대폰은 길게 눌러 선택할 때 pointerup 대신 pointercancel 이 오므로 마우스 드래그만 추적)
    b.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') { this.dragging = true; this.hideFloat(); } });
    this.onPointerUp = () => { if (this.dragging) { this.dragging = false; this.scheduleFloat(); } };
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);

    this.onSel = () => {
      const sel = document.getSelection();
      if (sel.rangeCount && b.contains(sel.anchorNode)) {
        this.savedRange = sel.getRangeAt(0).cloneRange();
        this.refreshState();
      }
      this.scheduleFloat();
    };
    document.addEventListener('selectionchange', this.onSel);
    this.onScroll = () => this.floatBar.classList.contains('show') && this.positionFloat();
    window.addEventListener('scroll', this.onScroll, true);
    window.addEventListener('resize', this.onScroll);
    this.onUnload = () => { this.unloading = true; this.save.flush(); this.history.flush(); };
    window.addEventListener('beforeunload', this.onUnload);
    this.onFonts = () => this.hangSoon();
    document.fonts?.addEventListener?.('loadingdone', this.onFonts);
    // 글씨체 메뉴가 바로 보이도록 글꼴 이름 미리보기를 조용히 받아 둠 (아주 작은 파일)
    setTimeout(() => FONTS.forEach(previewFont), 2500);
  }

  destroy() {
    this.flushingOnClose = true; // 닫기 직전 마지막 저장은 끝까지 보냄
    this.save.flush();
    this.history.flush();
    this.destroyed = true; // 닫힌 편집기는 더 이상 저장하지 않음 (예전 내용으로 덮어쓰기 방지)
    clearTimeout(this.history.timer);
    window.removeEventListener('beforeunload', this.onUnload);
    document.fonts?.removeEventListener?.('loadingdone', this.onFonts);
    document.removeEventListener('selectionchange', this.onSel);
    window.removeEventListener('scroll', this.onScroll, true);
    window.removeEventListener('resize', this.onScroll);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    this.floatBar.remove();
  }

  /* ───────── 버튼 정의 ───────── */
  actions() {
    return {
      copy: { icon: I.copy, title: '복사 (Ctrl+C)', run: () => { this.restore(); document.execCommand('copy'); this.hideFloat(); toast('복사했습니다', 1200); } },
      cut: { icon: I.cut, title: '잘라내기 (Ctrl+X)', run: () => { this.restore(); document.execCommand('cut'); this.hideFloat(); } },
      paste: { icon: I.paste, title: '붙여넣기 (Ctrl+V)', run: () => this.pasteFromClipboard() },
      selectAll: { icon: I.selectAll, title: '전체 선택 (Ctrl+A)', run: () => this.selectAll() },
      bold: { icon: I.bold, title: '굵게 (Ctrl+B)', cmd: 'bold' },
      italic: { icon: I.italic, title: '기울임꼴 (Ctrl+I)', cmd: 'italic' },
      underline: { icon: I.underline, title: '밑줄 (Ctrl+U)', cmd: 'underline' },
      strike: { icon: I.strike, title: '취소선 (Ctrl+T)', cmd: 'strikeThrough' },
      bullets: { icon: I.bullets, title: '글머리 기호 (Ctrl+Shift+L)', run: () => this.applyBullet(lastBullet()) },
      todo: { icon: I.checkbox, title: '체크박스 (Ctrl+Shift+C)', run: () => this.toggleTodo() },
      clear: { icon: I.clearFormat, title: '서식 지우기', run: () => this.clearFormat() },
      font: { icon: I.font, title: '글씨체', run: (btn) => this.fontMenu(btn) },
      color: { icon: I.textColor, title: '글자 색 · 형광펜', run: (btn) => this.colorMenu(btn) },
      image: { icon: I.image, title: '사진 추가', run: () => this.fileInput.click() },
    };
  }

  /** 글머리 버튼 = [마지막 모양 바로 적용] + [▾ 모양 고르기]. 버튼 아이콘은 마지막에 고른 모양 */
  bulletButton() {
    const main = this.button('bullets');
    main.innerHTML = bulletIcon(lastBullet());
    const caret = h('button', { class: 'fmt-btn fmt-caret', title: '글머리 모양 고르기', tabindex: -1, 'data-key': 'bulletsMenu',
      html: '<svg viewBox="0 0 10 10" width="10" height="10"><path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>' });
    caret.addEventListener('mousedown', (e) => e.preventDefault());
    caret.addEventListener('click', () => this.bulletMenu(caret));
    if (!this.prefsLoaded) { this.prefsLoaded = true; this.loadBulletPref(); }
    return h('span', { class: 'fmt-split' }, main, caret);
  }
  /** 다른 기기에서 고른 모양 가져오기 */
  async loadBulletPref() {
    try {
      const p = await this.store.getPrefs?.();
      if (p?.bullet && BULLETS.some(([k]) => k === p.bullet) && p.bullet !== lastBullet()) { localStorage.setItem(BULLET_KEY, p.bullet); this.showBullet(); }
    } catch {}
  }
  showBullet() { this.buttonsByKey('bullets').forEach((b) => { b.innerHTML = bulletIcon(lastBullet()); }); }
  setBulletPref(style) {
    try { localStorage.setItem(BULLET_KEY, style); } catch {}
    this.showBullet();
    this.store.setPrefs?.({ bullet: style })?.catch?.(() => {});
  }
  bulletMenu(btn) {
    const cur = this.currentBullet(), last = lastBullet();
    const row = h('div', { class: 'bullet-row' }, BULLETS.map(([key, name]) => {
      const b = h('button', { class: 'bullet-opt' + (key === (cur || last) ? ' on' : ''), title: name, html: bulletIcon(key, 28) });
      b.addEventListener('click', () => { closeMenu(); this.applyBullet(key, { pick: true }); });
      return b;
    }));
    showMenu(btn, [{ raw: row, menuClass: 'menu-compact' }], { align: 'left', above: true });
  }
  /** 선택한(또는 커서가 있는) 줄들 */
  selectedLines() {
    this.restore();
    const sel = getSelection();
    if (!sel.rangeCount || !this.body.contains(sel.anchorNode)) return [];
    const r = sel.getRangeAt(0);
    let lines = leafBlocks(this.body).filter((b) => r.intersectsNode(b));
    if (!lines.length) { const b = this.blockAtCaret(); if (b) lines = [b]; }
    return lines;
  }
  /** 줄 맨 앞의 글머리 모양 (없으면 null) */
  lineBullet(b) {
    if (b.tagName === 'LI') { const u = b.closest('ul'); return u ? BULLETS.find(([k]) => u.classList.contains('b-' + k))?.[0] || 'dot' : null; }
    const mk = markerOf(blockText(b));
    return mk ? styleOfMarker(mk.marker) : null;
  }
  currentBullet() {
    const b = this.selectedLines()[0];
    return b ? this.lineBullet(b) : null;
  }
  /** 줄 맨 앞 글머리 글자를 바꾸거나(prefix) 없앰('') */
  setLinePrefix(b, prefix) {
    const mk = markerOf(blockText(b));
    const walker = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    const first = walker.nextNode();
    if (mk && first) {
      // 기호 + 띄어쓰기 부분을 지움 (대개 첫 글자 덩어리 안에 있음)
      let left = mk.length, n = first;
      while (n && left > 0) { const k = Math.min(left, n.length); n.replaceData(0, k, ''); left -= k; n = left > 0 ? walker.nextNode() : n; }
      if (prefix) first.replaceData(0, 0, prefix);
    } else if (prefix) {
      if (first) first.replaceData(0, 0, prefix);
      else {
        const t = document.createTextNode(prefix);
        b.insertBefore(t, b.firstChild);
        const sel = getSelection(), r = document.createRange();
        r.setStart(t, prefix.length); r.collapse(true); sel.removeAllRanges(); sel.addRange(r);
      }
    }
  }
  applyBullet(style, { pick = false } = {}) {
    if (style !== lastBullet()) this.setBulletPref(style);
    let lines = this.selectedLines();
    if (!lines.length) return;
    // 예전 방식(목록 ul)으로 만든 줄은 먼저 일반 줄로 풀어서 글자 기호로 바꿈
    if (lines.some((b) => b.tagName === 'LI')) {
      const keep = lines.map((b) => this.lineBullet(b));
      document.execCommand('insertUnorderedList');
      lines = this.selectedLines();
      if (!pick && keep.every((k) => k === style)) { this.afterBullet(); return; }
    } else if (!pick && lines.every((b) => this.lineBullet(b) === style || (lines.length > 1 && !blockText(b).trim()))) {
      lines.forEach((b) => this.lineBullet(b) && this.setLinePrefix(b, '')); // 같은 모양을 다시 누르면 없앰
      this.afterBullet(); return;
    }
    const prefix = BULLET_CHAR[style] + ' ';
    for (const b of lines) {
      if (lines.length > 1 && !blockText(b).trim()) continue; // 여러 줄 중 빈 줄은 건너뜀
      this.setLinePrefix(b, prefix);
    }
    this.afterBullet();
  }
  afterBullet() { this.cleanup(); this.hang(); this.refreshState(); this.changed(); }

  button(key, a = this.actions()[key]) {
    const btn = h('button', { class: 'fmt-btn', title: a.title, html: a.icon, 'data-key': key, tabindex: -1 });
    // 누를 때 메모의 선택(드래그한 글자)이 풀리지 않도록
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => (a.cmd ? this.exec(a.cmd) : a.run(btn)));
    if (a.cmd) this.stateButtons.push(btn);
    if (key === 'color') this.colorButtons = [...(this.colorButtons || []), btn];
    return btn;
  }

  sizeControl() {
    const input = h('input', { class: 'size-input', type: 'text', inputmode: 'decimal', title: '글씨 크기 (pt)', value: '' });
    const step = (dir) => {
      const cur = parseFloat(input.value) || 12;
      const next = dir > 0 ? SIZES.find((s) => s > cur) ?? 72 : [...SIZES].reverse().find((s) => s < cur) ?? 8;
      this.applySize(next);
    };
    const mk = (dir) => {
      const b = h('button', { class: 'size-step', tabindex: -1, title: dir > 0 ? '크게' : '작게', html: dir > 0 ? I.up : I.down });
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => step(dir));
      return b;
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const v = parseFloat(input.value); if (v >= 1 && v <= 200) this.applySize(v); this.restore(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); step(1); }
      if (e.key === 'ArrowDown') { e.preventDefault(); step(-1); }
      if (e.key === 'Escape') this.restore();
    });
    input.addEventListener('focus', () => input.select());
    const el = h('div', { class: 'size-ctl' }, input, h('div', { class: 'size-steps' }, mk(1), mk(-1)), h('span', { class: 'size-unit' }, 'pt'));
    this.sizeControls.push(input);
    return el;
  }

  buildBottomBar() {
    const sep = () => h('span', { class: 'fmt-sep' });
    // 평소·선택 중 모두 같은 한 줄: 서식 | 색·글씨체·크기 | 체크박스·글머리·서식 지우기 | 사진
    const bar = h('div', { class: 'format-bar' },
      this.button('bold'), this.button('italic'), this.button('underline'), this.button('strike'), sep(),
      this.button('color'), this.button('font'), this.sizeControl(), sep(),
      this.button('todo'), this.bulletButton(), this.button('clear'), sep(),
      this.button('image'),
      this.fileInput);
    // 마우스 휠로도 좌우 스크롤
    bar.addEventListener('wheel', (e) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { bar.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
    // 가려진 버튼이 있으면 가장자리를 흐리게 → 밀어서 볼 수 있다는 표시
    const hint = () => {
      bar.classList.toggle('more-right', bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 2);
      bar.classList.toggle('more-left', bar.scrollLeft > 2);
    };
    bar.addEventListener('scroll', hint, { passive: true });
    new ResizeObserver(hint).observe(bar);
    return bar;
  }

  buildFloatBar() {
    const g = (...els) => h('div', { class: 'fb-group' }, ...els);
    // 두 줄 구성: 넓으면 한 줄로 이어지고, 좁으면 두 줄로 쌓임
    const bar = h('div', { class: 'float-bar', role: 'toolbar' },
      h('div', { class: 'fb-row' },
        g(this.button('copy'), this.button('cut'), this.button('paste'), this.button('selectAll')),
        g(this.button('bold'), this.button('italic'), this.button('underline'), this.button('strike'))),
      h('div', { class: 'fb-row' },
        g(this.button('color'), this.button('font'), this.sizeControl()),
        g(this.button('todo'), this.bulletButton(), this.button('clear'))));
    bar.addEventListener('mousedown', (e) => { if (e.target.tagName !== 'INPUT') e.preventDefault(); });
    return bar;
  }

  /* ───────── 드래그 보조 창 ───────── */
  scheduleFloat() {
    clearTimeout(this.floatTimer);
    this.floatTimer = setTimeout(() => this.updateFloat(), isTouch ? 350 : 150);
  }
  updateFloat() {
    if (!this.useFloat) return;
    if (this.dragging) return;
    const sel = document.getSelection();
    const inside = sel.rangeCount && this.body.contains(sel.anchorNode) && !sel.isCollapsed;
    const usingBar = this.floatBar.contains(document.activeElement) || document.querySelector('.menu');
    if (inside) {
      this.floatBar.classList.add('show');
      this.toolbar.classList.toggle('selecting', this.docked);
      this.positionFloat();
    } else if (!usingBar) this.hideFloat();
  }
  hideFloat() { this.floatBar.classList.remove('show'); this.toolbar?.classList.remove('selecting'); }
  positionFloat() {
    if (this.docked) { // 하단 고정: 한 줄에 다 들어가는지만 확인
      const [r1, r2] = this.floatBar.children;
      this.floatBar.classList.remove('stacked');
      if (r2.offsetTop > r1.offsetTop) this.floatBar.classList.add('stacked');
      return;
    }
    const r = this.savedRange;
    if (!r) return;
    const rect = r.getBoundingClientRect();
    const fb = this.floatBar;
    fb.style.maxWidth = Math.min(innerWidth - 12, 700) + 'px';
    const [r1, r2] = fb.children;
    fb.classList.remove('stacked');
    if (r2.offsetTop > r1.offsetTop) fb.classList.add('stacked');
    const w = fb.offsetWidth, hgt = fb.offsetHeight, gap = 10;
    // 휴대폰은 시스템 메뉴가 위에 뜨므로 아래쪽 우선, PC는 위쪽 우선
    const above = rect.top - hgt - gap, below = rect.bottom + gap + (isTouch ? 14 : 0);
    let top = isTouch ? (below + hgt < innerHeight ? below : above) : (above > 4 ? above : below);
    top = Math.max(4, Math.min(top, innerHeight - hgt - 4));
    const left = Math.max(6, Math.min(rect.left + rect.width / 2 - w / 2, innerWidth - w - 6));
    fb.style.top = top + 'px'; fb.style.left = left + 'px';
  }

  /* ───────── 선택 영역 유지 ───────── */
  restore() {
    const sel = document.getSelection();
    if (document.activeElement !== this.body) this.body.focus({ preventScroll: true });
    if (this.savedRange && !(sel.rangeCount && this.body.contains(sel.anchorNode))) {
      sel.removeAllRanges(); sel.addRange(this.savedRange);
    }
  }

  /* ───────── 원격 변경 반영 ───────── */
  setNote(note) {
    if (this.destroyed) return;
    this.color = note.color;
    try { this.history.recover(); } catch (e) { console.error(e); } // 지난번 창이 닫히며 끊긴 '지운 내용' 기록을 마저 처리
    const html = sanitize(note.html);
    ensureFontsIn(html);
    // 이미 알고 있는 버전보다 예전 알림이면 무시
    if (note.rev != null && this.baseRev != null && note.rev < this.baseRev && this.lastSaved !== null) return;
    if (this.lastSaved === null && this.store.kind === 'cloud') {
      // 지난번에 인터넷 문제로 서버에 못 보낸 내용이 이 기기에 남아 있으면 → 화면에 합쳐서 보여주고 다시 저장
      const m = pending.mergeInto(this.id, html);
      if (m != null) {
        this.body.innerHTML = m;
        this.lastSaved = html; this.syncedHtml = html; this.baseRev = note.rev || 0;
        try { this.history.loaded(html); } catch {}
        this.updateEmpty(); this.hangSoon();
        this.dirty = true; this.save();
        toast('아직 서버에 저장되지 않았던 내용을 이어서 저장합니다', 3000);
        return;
      }
    }
    if (html === this.lastSaved || html === this.currentHtml()) {
      this.lastSaved = html; this.remoteHtml = null; this.syncedHtml = html; this.baseRev = note.rev || 0;
      this.history.loaded(this.lastSaved); return;
    }
    if ((this.dirty || this.inflight > 0 || (this.store.kind === 'cloud' && pending.get(this.id))) && this.lastSaved !== null) {
      // 이 화면에서 고치는 중에 다른 기기 내용이 들어옴 → 둘을 합침 (어느 쪽 내용도 잃지 않음)
      try {
        this.history.beforeRemote();
        const merged = merge3(this.syncedHtml ?? this.lastSaved, this.currentHtml(), html);
        const caret = document.activeElement === this.body ? getOffsets(this.body) : null;
        this.body.innerHTML = merged;
        if (caret) setOffsets(this.body, caret);
        const d = document.createElement('div'); d.innerHTML = html;
        this.lastSaved = sanitize(d.innerHTML); // 기준 = 다른 기기 내용 → 합친 결과를 곧 저장
        this.syncedHtml = html; this.baseRev = note.rev || 0;
        this.remoteHtml = null;
        this.history.remoteUpdate(this.currentHtml());
        this.updateEmpty(); this.hangSoon();
        this.dirty = true; this.save(); // 합친 내용 저장
      } catch (e) { console.error(e); this.remoteHtml = html; }
      return;
    }
    const focused = document.activeElement === this.body;
    const caret = focused ? getOffsets(this.body) : null;
    try { this.history.beforeRemote(); } catch (e) { console.error(e); }
    this.recordRemoteLoss(this.lastSaved, html);
    this.remoteHtml = null;
    this.body.innerHTML = html;
    this.lastSaved = this.currentHtml(); // 브라우저가 정규화한 형태로 기억
    this.syncedHtml = html; this.baseRev = note.rev || 0;
    this.dirty = false;
    try { this.history.remoteUpdate(this.lastSaved); this.history.loaded(this.lastSaved); } catch (e) { console.error(e); }
    if (caret) setOffsets(this.body, caret);
    this.updateEmpty();
    this.hangSoon();
  }

  /* 내어쓰기 (- 사과, 1. 사과 …): 화면에서만 맞춤 */
  hangSoon() { if (this.destroyed) return; cancelAnimationFrame(this.hangRaf); this.hangRaf = requestAnimationFrame(() => this.hang()); }
  hang() {
    // 글씨 크기 칸이 비어 있으면 기본 크기(12)를 보여줌
    if (this.body.isConnected && this.sizeControls.some((i) => !i.value)) {
      const pt = fmtPt(Math.round(parseFloat(getComputedStyle(this.body).fontSize) * 0.75 * 2) / 2);
      this.sizeControls.forEach((i) => { if (!i.value) i.value = pt; });
    }
    // 맨 첫 줄이 줄(div)로 감싸지지 않은 채 기호로 시작하면 감싸서 맞출 수 있게
    const first = this.body.firstChild;
    if (first && !(first.nodeType === 1 && /^(DIV|P|UL|OL)$/.test(first.tagName))) {
      let t = '';
      for (let n = first; n && !(n.nodeType === 1 && /^(DIV|P|UL|OL|BR)$/.test(n.nodeName)); n = n.nextSibling) t += n.textContent;
      if (markerOf(t)) {
        const off = getOffsets(this.body);
        wrapInlineRuns(this.body);
        if (off) setOffsets(this.body, off);
      }
    }
    applyHanging(this.body);
  }

  currentHtml() { return sanitize(this.body.innerHTML); }
  // 지운 내용 기록에서 '메모에 다시 넣기' → 'same' | 'near' | 'end'
  reinsert(it) {
    this.save.flush();
    normalizeAll(this.body);
    const blocks = leafBlocks(this.body);
    const find = (text) => (text == null ? null : blocks.find((b) => blockText(b) === text));
    let where = 'end';
    let lines = it.type === 'line' ? it.lines : null;
    if (it.type === 'part') {
      const target = find(it.now);
      if (target) { // 지운 글자를 원래 위치에 다시 끼워 넣음 (뒤쪽부터)
        let removedBefore = it.spans.reduce((t, [s, e]) => t + (e - s), 0);
        for (const [s, e] of [...it.spans].reverse()) {
          removedBefore -= e - s;
          insertTextAt(target, s - removedBefore, it.line.slice(s, e));
        }
        where = 'same';
      } else lines = [it.line]; // 그 줄이 그 뒤로 또 바뀌었으면 원래 줄 전체를 근처에
    }
    if (lines) {
      const mk = () => lines.map((l) => { const d = document.createElement('div'); d.textContent = l; if (!l) d.innerHTML = '<br>'; return d; });
      const prev = find(it.prev), next = find(it.next);
      if (prev) { prev.after(...mk()); where = it.type === 'line' ? 'same' : 'near'; }
      else if (next) { next.before(...mk()); where = it.type === 'line' ? 'same' : 'near'; }
      else this.body.append(...mk());
    }
    this.updateEmpty();
    this.dirty = true;
    this.saveNow();
    return where;
  }
  updateEmpty() { this.body.classList.toggle('empty', !this.body.textContent.trim() && !this.body.querySelector('img, .todo')); }

  saveNow() {
    // 사용자가 고치지 않았으면 절대 저장하지 않음 — 화면 정리(내어쓰기 등)로 바뀐 것을 저장해서
    // 다른 기기의 새 내용을 옛 내용으로 덮어쓰는 일을 막음. 닫힌 편집기도 저장하지 않음.
    if (!this.dirty || this.destroyed) return;
    const html = this.currentHtml();
    if (html === this.lastSaved) { this.dirty = false; return; }
    if (html.length > 850_000) { toast('메모가 너무 큽니다. 사진을 줄여주세요.'); return; }
    const prev = this.lastSaved;
    this.dirty = false;
    try { this.protectRemote(html); } catch (e) { console.error(e); }
    try { this.protectShrink(prev, html); } catch (e) { console.error(e); }
    this.lastSaved = html;
    try { this.history.noteEdit(prev); } catch (e) { console.error(e); }
    if (!this.store.saveNote) { this.store.update(this.id, { html, text: htmlToText(html) }); return; }
    // 서버에 확실히 들어가기 전까지 이 기기에 먼저 보관 (창·앱을 닫거나 인터넷이 끊겨도 내용이 남음)
    if (this.store.kind === 'cloud') pending.put(this.id, { html, base: this.syncedHtml ?? '', baseRev: this.baseRev || 0 });
    this.commitChain = (this.commitChain || Promise.resolve()).then(() => this.commit()).catch((e) => console.error(e));
  }
  // 서버에 저장: 내가 기준으로 삼은 버전(syncedHtml, baseRev)과 지금 내용을 보냄 → 그사이 바뀌었으면 합쳐짐
  async commit() {
    if (this.destroyed && !this.flushingOnClose) return;
    const html = this.lastSaved;
    this.inflight = (this.inflight || 0) + 1;
    let r;
    try { r = await this.store.saveNote(this.id, html, this.syncedHtml ?? '', this.baseRev || 0); }
    catch (e) {
      // 인터넷이 끊겼거나 너무 느림 → 내용은 이 기기에 보관됨. 잠시 뒤 다시 보냄 (닫혀도 다른 창·다음 실행에서 보냄)
      console.warn('저장 대기', e?.code || e?.message);
      if (!Editor.warned) { Editor.warned = true; toast('인터넷 연결이 불안정해 이 기기에 임시 보관했습니다. 연결되면 자동으로 저장됩니다', 4500); }
      clearTimeout(this.retryTimer);
      if (!this.destroyed) this.retryTimer = setTimeout(() => { if (!this.destroyed && pending.get(this.id)) this.commitChain = this.commitChain.then(() => this.commit()).catch(() => {}); }, 15_000);
      return;
    }
    finally { this.inflight--; }
    if (r.missing) { pending.drop(this.id); return; }
    pending.done(this.id, html);
    this.baseRev = r.rev;
    this.syncedHtml = r.html;
    if (r.merged && !this.destroyed) {
      // 다른 기기 내용과 합쳐졌음 → 화면에도 반영 (그사이 더 입력했으면 그것까지 합침)
      const now = this.currentHtml();
      const next = now === html ? r.html : merge3(html, now, r.html);
      const caret = document.activeElement === this.body ? getOffsets(this.body) : null;
      this.body.innerHTML = next;
      if (caret) setOffsets(this.body, caret);
      this.lastSaved = r.html;
      try { this.history.remoteUpdate(r.html); } catch {}
      this.updateEmpty(); this.hangSoon();
      if (next !== r.html) { this.dirty = true; this.save(); }
    }
  }
  // 다른 기기 내용이 들어오면서 이 화면에 있던 줄이 사라질 때 → '지운 내용'에 남김 (어떤 경우에도 흔적이 남도록)
  recordRemoteLoss(before, after) {
    if (!before || !this.store.addDeletion) return;
    try {
      const lost = findDeletions(before, after, 1);
      if (lost.length) this.store.addDeletion({ noteId: this.id, savedAt: Date.now(), items: lost, remote: true }, 'remote-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    } catch (e) { console.error(e); }
  }
  // 메모가 비거나 절반 이하로 줄어드는 저장이면, 줄기 전 내용을 백업('줄어들기 전')에 먼저 보관
  protectShrink(prev, html) {
    if (!prev || !this.store.putBackup) return;
    const len = (x) => htmlToText(x).replace(/\s/g, '').length + (x.match(/<img/gi)?.length || 0) * 20;
    const before = len(prev), after = len(html);
    if (before < 20 || after >= before * 0.5) return;
    const text = htmlToText(prev);
    this.store.putBackup(this.id, 'guard', { noteId: this.id, html: prev, text, color: this.color || 'yellow', pinned: false,
      createdAt: Date.now(), updatedAt: Date.now(), at: Date.now(), slot: 'guard' }).catch(() => {});
  }
  // 이 화면이 저장하면 다른 기기에서 새로 바뀐 내용을 덮어쓰게 되는 경우: 덮어써질 내용을 '지운 내용'에 먼저 보관
  protectRemote(html) {
    const remote = this.remoteHtml;
    this.remoteHtml = null;
    if (remote == null || remote === this.lastSaved || remote === html || !this.store.addDeletion) return;
    try {
      const lost = findDeletions(remote, html, 1);
      if (!lost.length) return;
      this.store.addDeletion({ noteId: this.id, savedAt: Date.now(), items: lost, conflict: true }, 'conflict-' + Date.now().toString(36));
      toast('다른 기기에서 바뀐 내용과 겹쳐서, 덮어써진 내용을 \'지운 내용\'에 보관했습니다', 4000);
    } catch (e) { console.error(e); }
  }

  // 사용자가 실제로 고쳤을 때만 호출됨 (입력·버튼·붙여넣기 등) → 이때만 저장
  changed() { this.dirty = true; this.updateEmpty(); this.save(); this.hangSoon(); }

  onInput(e) {
    this.cleanup();
    this.hangSoon();
    if (e.inputType === 'insertParagraph') {
      // 체크된 줄에서 Enter → 새 줄은 체크 안 된 상태로
      const blk = this.blockAtCaret();
      if (blk?.classList.contains('todo') && blk.dataset.done !== undefined && !blk.textContent.trim()) delete blk.dataset.done;
    }
    this.changed();
  }

  /* ───────── 서식 명령 ───────── */
  exec(cmd, value = null, css = false) {
    this.restore();
    document.execCommand('styleWithCSS', false, css);
    document.execCommand(cmd, false, value);
    document.execCommand('styleWithCSS', false, false);
    this.cleanup();
    this.refreshState();
    this.changed();
  }

  // 브라우저 명령이 남긴 표시값을 실제 값으로 바꾸고 빈 span 정리
  cleanup() {
    for (const el of this.body.querySelectorAll('[style], font')) {
      if (el.tagName === 'FONT') { // 혹시 생긴 <font> 를 span 으로
        const span = document.createElement('span');
        if (el.color) span.style.color = el.color;
        if (el.face) span.style.fontFamily = el.face;
        if (el.size === '7') span.style.fontSize = MARK_SIZE;
        span.append(...el.childNodes); el.replaceWith(span);
        continue;
      }
      const st = el.style;
      if (st.fontSize === MARK_SIZE && this.pendingSize) st.fontSize = this.pendingSize === 'default' ? '' : this.pendingSize + 'pt';
      if (st.color === MARK_COLOR) st.removeProperty('color');
      if (st.backgroundColor === 'transparent' || st.backgroundColor === 'rgba(0, 0, 0, 0)') st.removeProperty('background-color');
      if (st.fontFamily.includes(MARK_FONT)) st.removeProperty('font-family');
    }
    for (const el of this.body.querySelectorAll('span:not([style]), span[style=""]')) el.replaceWith(...el.childNodes);
  }

  applySize(pt) {
    this.pendingSize = pt;
    this.exec('fontSize', '7', true);
    this.sizeControls.forEach((i) => (i.value = fmtPt(pt)));
  }
  applyFont(family) {
    if (family) ensureFont(family);
    this.exec('fontName', family ? fontStack(family) : MARK_FONT, true);
  }
  applyColor(c) { this.exec('foreColor', c || MARK_COLOR, true); }
  applyHighlight(c) { this.exec('hiliteColor', c || 'transparent', true); }

  clearFormat() {
    this.exec('removeFormat');
    // removeFormat 이 남긴 글씨체·크기·색 스타일도 정리
    const r = this.savedRange;
    if (r && !r.collapsed) for (const el of this.body.querySelectorAll('[style]')) if (r.intersectsNode(el)) el.removeAttribute('style');
    this.cleanup(); this.changed();
  }

  fontMenu(btn) {
    const cur = this.currentFont();
    const items = [{ label: '기본 글씨체', checked: !cur, onClick: () => this.applyFont(null) }];
    for (const [group, list] of FONT_GROUPS) {
      items.push({ header: group });
      for (const [name, family] of list) {
        previewFont({ name, family });
        items.push({ label: name, style: `font-family:${fontStack(family)};font-size:16px`, checked: cur === family, onClick: () => this.applyFont(family) });
      }
    }
    showMenu(btn, items, { align: 'left' });
  }
  colorMenu(btn) {
    showMenu(btn, [
      { header: '글자 색' },
      { swatches: TEXT_COLORS, current: this.currentColor(), onPick: (c) => this.applyColor(c) },
      { header: '형광펜' },
      { swatches: HIGHLIGHTS, current: undefined, onPick: (c) => this.applyHighlight(c) },
    ], { align: 'left' });
  }

  selectAll() {
    this.body.focus();
    const r = document.createRange(); r.selectNodeContents(this.body);
    const sel = document.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    this.savedRange = r.cloneRange();
    this.scheduleFloat();
  }

  async pasteFromClipboard() {
    this.restore();
    try {
      if (navigator.clipboard?.read) {
        for (const item of await navigator.clipboard.read()) {
          const img = item.types.find((t) => t.startsWith('image/'));
          if (img) { const blob = await item.getType(img); return this.insertImages([new File([blob], 'paste', { type: img })]); }
          const html = item.types.includes('text/html') ? await (await item.getType('text/html')).text() : '';
          const text = item.types.includes('text/plain') ? await (await item.getType('text/plain')).text() : '';
          if (html || text) { this.restore(); this.insertPasted(html, text); return this.changed(); }
        }
      } else {
        const t = await navigator.clipboard.readText();
        this.restore(); document.execCommand('insertText', false, t); this.changed();
      }
    } catch {
      toast('붙여넣기 권한이 없습니다. Ctrl+V(길게 눌러 붙여넣기)를 사용하세요');
    }
    this.hideFloat();
  }

  /* ───────── 현재 상태 표시 (굵게 버튼 켜짐, 크기 숫자 등) ───────── */
  anchorEl() {
    const n = this.savedRange?.startContainer;
    return n ? (n.nodeType === 1 ? n : n.parentElement) : this.body;
  }
  currentFont() {
    for (let el = this.anchorEl(); el && el !== this.body; el = el.parentElement) {
      const fam = el.style?.fontFamily;
      if (fam) { const f = fam.split(',')[0].replace(/["']/g, '').trim(); return FONTS.some((x) => x.family === f) ? f : null; }
    }
    return null;
  }
  /* ───────── 모양 복사 (Alt+C) ───────── */
  formatPainter() {
    const sel = document.getSelection();
    if (sel.rangeCount && this.body.contains(sel.anchorNode)) this.savedRange = sel.getRangeAt(0).cloneRange();
    if (!this.savedRange) return;
    if (this.savedRange.collapsed) {
      const f = this.captureFormat();
      try { localStorage.setItem(FORMAT_CLIP, JSON.stringify(f)); } catch {}
      toast('모양 복사: ' + describeFormat(f) + ' — 글자를 선택하고 Alt+C 를 누르면 적용됩니다', 3000);
      return;
    }
    let f = null;
    try { f = JSON.parse(localStorage.getItem(FORMAT_CLIP)); } catch {}
    if (!f) return toast('먼저 원하는 글자에 커서를 두고 Alt+C 로 모양을 복사하세요', 2600);
    this.applyFormat(f);
    toast('모양을 적용했습니다', 1200);
  }
  captureFormat() {
    const el = this.anchorEl();
    const up = (get) => { for (let n = el; n && n !== this.body; n = n.parentElement) { const v = get(n); if (v) return v; } return null; };
    const state = (cmd) => { try { return document.queryCommandState(cmd); } catch { return false; } };
    const px = parseFloat(getComputedStyle(el).fontSize) || 16;
    const explicitSize = up((n) => n.style?.fontSize);
    return {
      bold: state('bold'), italic: state('italic'), underline: state('underline'), strike: state('strikeThrough'),
      color: up((n) => n.style?.color) || null,
      highlight: up((n) => { const b = n.style?.backgroundColor; return b && b !== 'transparent' && b !== 'rgba(0, 0, 0, 0)' ? b : null; }) || null,
      font: this.currentFont(),
      size: explicitSize ? Math.round(px * 0.75 * 2) / 2 : null, // 기본 크기면 null → 적용할 때 각 기기의 기본 크기로
    };
  }
  applyFormat(f) {
    const state = (cmd) => { try { return document.queryCommandState(cmd); } catch { return false; } };
    for (const [key, cmd] of [['bold', 'bold'], ['italic', 'italic'], ['underline', 'underline'], ['strike', 'strikeThrough']]) {
      this.restore();
      if (!!f[key] !== state(cmd)) this.exec(cmd);
    }
    this.applyColor(f.color);
    this.applyHighlight(f.highlight);
    this.applyFont(f.font);
    if (f.size) this.applySize(f.size);
    else { this.pendingSize = 'default'; this.exec('fontSize', '7', true); this.pendingSize = null; this.refreshState(); }
    this.savedRange = document.getSelection().rangeCount ? document.getSelection().getRangeAt(0).cloneRange() : this.savedRange;
  }

  currentColor() {
    for (let el = this.anchorEl(); el && el !== this.body; el = el.parentElement) {
      if (el.style?.color) return TEXT_COLORS.find((c) => c.value && sameColor(c.value, el.style.color))?.value ?? null;
    }
    return null;
  }
  refreshState() {
    if (!this.savedRange) return;
    this.stateButtons.forEach((b) => {
      try { b.classList.toggle('active', document.queryCommandState(this.actions()[b.dataset.key].cmd)); } catch {}
    });
    const px = parseFloat(getComputedStyle(this.anchorEl()).fontSize) || 16;
    const pt = fmtPt(Math.round(px * 0.75 * 2) / 2);
    this.sizeControls.forEach((i) => { if (document.activeElement !== i) i.value = pt; });
    const col = this.currentColor();
    (this.colorButtons || []).forEach((b) => b.style.setProperty('--tc', col || 'currentColor'));
    this.buttonsByKey('todo').forEach((b) => b.classList.toggle('active', !!this.blockAtCaret()?.classList.contains('todo')));
    // 줄이 '- ' '• ' 등으로 시작하면(직접 쳤어도) 글머리 버튼이 눌린 상태
    const blk = this.blockAtCaret();
    const inList = !!(blk && this.body.contains(blk) && this.lineBullet(blk));
    this.buttonsByKey('bullets').forEach((b) => b.classList.toggle('active', inList));
  }
  buttonsByKey(k) { return [...this.toolbar.querySelectorAll(`[data-key="${k}"]`), ...this.floatBar.querySelectorAll(`[data-key="${k}"]`)]; }

  /* ───────── 체크박스 줄 ───────── */
  blockOf(node) {
    let n = node?.nodeType === 1 ? node : node?.parentElement;
    while (n && n !== this.body) {
      if (n.tagName === 'LI' || n.parentElement === this.body) return n;
      n = n.parentElement;
    }
    return null;
  }
  blockAtCaret() { return this.blockOf(this.savedRange?.startContainer); }

  /* 줄 구조 정리
     메모는 "<div>줄</div>" 이 기본이지만, 붙여넣거나 예전에 쓴 메모는
     "<div>줄1<br>줄2<br>줄3</div>" 처럼 여러 줄이 한 덩어리인 경우가 많음.
     체크박스는 한 줄 단위여야 하므로, 필요한 부분만 진짜 한 줄(div)씩 나눔. */
  leafBlocks(range) { return leafBlocks(this.body).filter((b) => range.intersectsNode(b)); }
  // 선택한 범위의 줄들을 한 줄씩 정리하고 그 줄 목록을 돌려줌
  linesInSelection() {
    const off = getOffsets(this.body);
    if (!off) return [];
    wrapInlineRuns(this.body);
    setOffsets(this.body, off);
    let r = document.getSelection().getRangeAt(0);
    this.leafBlocks(r).forEach(splitAtBreaks);
    setOffsets(this.body, off);
    r = document.getSelection().getRangeAt(0);
    return this.leafBlocks(r);
  }

  toggleTodo() {
    this.restore();
    if (!this.body.textContent.trim() && !this.body.querySelector('img')) {
      this.body.innerHTML = '<div class="todo"><br></div>';
      setOffsets(this.body, [0, 0]);
      return this.changed();
    }
    const blocks = this.linesInSelection();
    if (!blocks.length) return;
    const allTodo = blocks.every((b) => b.classList.contains('todo'));
    blocks.forEach((b) => {
      if (allTodo) { b.classList.remove('todo'); delete b.dataset.done; if (!b.className) b.removeAttribute('class'); }
      else {
        // 체크박스를 달면 글머리 기호(- • ▪ ※)는 뺌. 체크박스 줄에서 글머리를 다시 고르면 둘 다 적용됨
        if (!b.classList.contains('todo') && b.tagName !== 'LI' && this.lineBullet(b)) this.setLinePrefix(b, '');
        b.classList.add('todo');
      }
    });
    this.hang();
    this.savedRange = document.getSelection().getRangeAt(0).cloneRange();
    this.refreshState();
    this.changed();
  }

  hitCheckbox(p) {
    const blk = p?.target?.closest?.('.todo') || document.elementFromPoint(p.clientX, p.clientY)?.closest?.('.todo');
    if (!blk || !this.body.contains(blk)) return false;
    const rect = blk.getBoundingClientRect();
    const pad = parseFloat(getComputedStyle(blk).paddingLeft) || 24;
    if (p.clientX < rect.left || p.clientX > rect.left + pad) return false;
    if (blk.dataset.done !== undefined) delete blk.dataset.done; else blk.dataset.done = '';
    navigator.vibrate?.(10);
    this.changed();
    return true;
  }

  onKey(e) {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    // 모양 복사 (한글과 같은 Alt+C): 커서만 두면 서식 복사, 글자를 선택하고 누르면 적용
    if (e.altKey && !mod && !e.shiftKey && e.code === 'KeyC') { e.preventDefault(); return this.formatPainter(); }
    if (mod && !e.shiftKey && k === 't') { e.preventDefault(); this.exec('strikeThrough'); }
    else if (mod && e.shiftKey && k === 'l') { e.preventDefault(); this.applyBullet(lastBullet()); }
    else if (mod && e.shiftKey && k === 'c') { e.preventDefault(); this.toggleTodo(); }
    else if (mod && (e.key === ']' || e.key === '>' || e.key === '.')) { e.preventDefault(); this.sizeStep(1); }
    else if (mod && (e.key === '[' || e.key === '<' || e.key === ',')) { e.preventDefault(); this.sizeStep(-1); }
    else if (e.key === 'Escape') this.hideFloat();
    else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Backspace') {
      const sel = document.getSelection();
      if (!sel.isCollapsed) return;
      const blk = this.blockOf(sel.anchorNode);
      if (!blk?.classList.contains('todo')) return;
      const pre = document.createRange(); pre.selectNodeContents(blk); pre.setEnd(sel.anchorNode, sel.anchorOffset);
      // 빈 체크박스 줄에서 Enter, 줄 맨 앞에서 Backspace → 체크박스만 없앰 (글머리 기호와 같은 동작)
      if ((e.key === 'Enter' && !blk.textContent.trim()) || (e.key === 'Backspace' && pre.toString().length === 0)) {
        e.preventDefault();
        blk.classList.remove('todo'); delete blk.dataset.done; if (!blk.className) blk.removeAttribute('class');
        this.refreshState(); this.changed();
      }
    }
  }
  sizeStep(dir) {
    const cur = parseFloat(this.sizeControls[0].value) || 12;
    this.applySize(dir > 0 ? SIZES.find((s) => s > cur) ?? 72 : [...SIZES].reverse().find((s) => s < cur) ?? 8);
  }

  // 다른 곳(웹·한글·엑셀 등)에서 복사한 글은 서식 없이 글자만, 이 앱 메모끼리 복사한 건 서식 그대로
  insertPasted(html, text) {
    if (html && html.includes('data-sticky-app')) {
      const clean = sanitize(html).replace(/<span><\/span>/g, '');
      ensureFontsIn(clean);
      document.execCommand('insertHTML', false, clean);
    } else {
      document.execCommand('insertText', false, (text || '').replace(/\r\n?/g, '\n'));
    }
  }

  async onPaste(e) {
    const cd = e.clipboardData;
    const images = [...(cd?.files || [])].filter((f) => f.type.startsWith('image/'));
    e.preventDefault();
    if (images.length) return this.insertImages(images);
    this.insertPasted(cd.getData('text/html'), cd.getData('text/plain'));
  }

  async insertImages(files) {
    for (const f of files) {
      if (!f.type.startsWith('image/')) continue;
      try {
        const src = await compressImage(f);
        this.restore();
        document.execCommand('insertHTML', false, `<img src="${src}" alt=""><br>`);
      } catch { toast('이미지를 불러오지 못했습니다'); }
    }
    this.fileInput.value = '';
    this.updateEmpty();
    this.save.flush();
    closeMenu();
  }
}

const fmtPt = (pt) => String(Math.round(pt * 2) / 2);
const APP_MARK = '<span data-sticky-app="1"></span>'; // 이 앱에서 복사한 내용 표시 (클립보드를 거쳐도 남도록 태그로)
const FORMAT_CLIP = 'sticky.formatClip'; // 모양 복사 내용 (같은 PC의 다른 메모 창에서도 적용 가능)
function describeFormat(f) {
  const parts = [];
  if (f.bold) parts.push('굵게'); if (f.italic) parts.push('기울임'); if (f.underline) parts.push('밑줄'); if (f.strike) parts.push('취소선');
  if (f.color) parts.push(TEXT_COLORS.find((c) => c.value && sameColor(c.value, f.color))?.name || '글자색');
  if (f.highlight) parts.push('형광펜');
  if (f.font) parts.push(FONTS.find((x) => x.family === f.font)?.name || f.font);
  parts.push(f.size ? fmtPt(f.size) + 'pt' : '기본 크기');
  return parts.join(' · ');
}
function sameColor(hex, rgb) {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})` === rgb.replace(/\s+/g, ' ');
}

// 선택 위치를 '글자 수'로 저장/복원 (원격 변경 반영·줄 정리 후에도 커서·선택 유지)
function getOffsets(root) {
  const sel = document.getSelection();
  if (!sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!root.contains(r.startContainer)) return null;
  const pre = document.createRange();
  pre.selectNodeContents(root);
  pre.setEnd(r.startContainer, r.startOffset);
  const start = pre.toString().length;
  pre.setEnd(r.endContainer, r.endOffset);
  return [start, pre.toString().length];
}
function setOffsets(root, [start, end]) {
  // 줄 경계에서는 시작점은 다음 줄, 끝점은 앞 줄에 붙임 (선택이 옆 줄로 번지지 않도록)
  const find = (target, isStart) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node, left = target, last = null;
    while ((node = walker.nextNode())) {
      if (isStart && start !== end ? left < node.length : left <= node.length) return [node, left];
      left -= node.length; last = node;
    }
    if (last) return [last, last.length];
    const blk = root.querySelector('div, p, li') || root;
    return [blk, 0];
  };
  const r = document.createRange();
  r.setStart(...find(start, true)); r.setEnd(...find(end, false));
  const sel = document.getSelection(); sel.removeAllRanges(); sel.addRange(r);
}

function insertTextAt(block, offset, text) {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let node, left = offset, last = null;
  while ((node = walker.nextNode())) {
    if (left <= node.length) { node.insertData(left, text); return; }
    left -= node.length; last = node;
  }
  if (last) last.appendData(text); else block.prepend(document.createTextNode(text));
}
