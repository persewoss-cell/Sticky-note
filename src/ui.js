// 공용 UI: 팝업 메뉴, 확인 대화상자, 바텀시트
import { h, COLORS } from './util.js';
import { I } from './icons.js';

let openMenu = null;
export function closeMenu() { openMenu?.remove(); openMenu = null; }
document.addEventListener('pointerdown', (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('blur', closeMenu);

// items: { label, icon, danger, checked, style, onClick } | { header } | { swatches, current, onPick } | { colors: currentKey, onPick } | 'sep'
export function showMenu(anchor, items, { align = 'right', above = false } = {}) {
  closeMenu();
  const menu = h('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (it === 'sep') { menu.append(h('div', { class: 'menu-sep' })); continue; }
    if (it.colors !== undefined) {
      menu.append(h('div', { class: 'menu-colors' },
        Object.entries(COLORS).map(([key, c]) =>
          h('button', {
            class: 'swatch' + (key === it.colors ? ' on' : ''), title: c.name, style: `background:${c.swatch}`,
            html: key === it.colors ? I.check : '',
            onClick: () => { closeMenu(); it.onPick(key); },
          }))));
      continue;
    }
    if (it.header) { menu.append(h('div', { class: 'menu-header' }, it.header)); continue; }
    if (it.raw) { menu.append(it.raw); if (it.menuClass) menu.classList.add(it.menuClass); continue; }
    if (it.swatches) { // 글자색·형광펜 같은 작은 색 동그라미 줄
      menu.append(h('div', { class: 'menu-swatches' }, it.swatches.map((sw) =>
        h('button', {
          class: 'dot' + (sw.value === null ? ' none' : '') + (sw.value === it.current ? ' on' : ''), title: sw.name,
          style: sw.value ? `--c:${sw.value}` : '',
          onClick: () => { closeMenu(); it.onPick(sw.value); },
        }))));
      continue;
    }
    menu.append(h('button', {
      class: 'menu-item' + (it.danger ? ' danger' : '') + (it.checked ? ' checked' : ''), role: 'menuitem',
      onClick: () => { closeMenu(); it.onClick(); },
    }, it.icon ? h('span', { class: 'mi-icon', html: it.icon }) : null, it.node || h('span', { style: it.style || false }, it.label),
      it.checked ? h('span', { class: 'mi-check', html: I.check }) : null));
  }
  // 메뉴를 눌러도 편집 중인 메모의 커서(포커스)를 빼앗지 않음
  menu.addEventListener('mousedown', (e) => e.preventDefault());
  document.body.append(menu);
  const vw = innerWidth, vh = innerHeight, mw = menu.offsetWidth, mh = menu.offsetHeight;
  let x, y;
  if (anchor instanceof Element) {
    const r = anchor.getBoundingClientRect();
    x = align === 'right' ? r.right - mw : r.left; y = r.bottom + 4;
    if (above && r.top - mh - 4 >= 4) y = r.top - mh - 4; // 버튼 위로
    if (items.some((i) => i.colors !== undefined) && mw >= vw - 16) x = 0;
  } else { x = anchor.x; y = anchor.y; }
  menu.style.left = Math.max(4, Math.min(x, vw - mw - 4)) + 'px';
  menu.style.top = Math.max(4, y + mh > vh ? vh - mh - 4 : y) + 'px';
  openMenu = menu;
  return menu;
}

export function confirmDialog(message, { ok = '삭제', danger = true } = {}) {
  return new Promise((resolve) => {
    const done = (v) => { overlay.remove(); resolve(v); };
    const overlay = h('div', { class: 'overlay', onClick: (e) => e.target === overlay && done(false) },
      h('div', { class: 'dialog' },
        h('p', {}, message),
        h('div', { class: 'dialog-btns' },
          h('button', { class: 'btn', onClick: () => done(false) }, '취소'),
          h('button', { class: 'btn ' + (danger ? 'btn-danger' : 'btn-primary'), onClick: () => done(true) }, ok))));
    document.body.append(overlay);
    overlay.querySelector('.btn-danger, .btn-primary').focus();
  });
}

export function sheet(title, content, { onDismiss } = {}) {
  const close = () => { overlay.classList.remove('show'); setTimeout(() => overlay.remove(), 200); };
  const dismiss = () => { close(); onDismiss?.(); }; // 사용자가 ✕나 바깥을 눌러 닫음
  const head = h('div', { class: 'sheet-head' }, h('h2', {}, title),
    h('button', { class: 'icon-btn', html: I.close, title: '닫기', onClick: dismiss }));
  const box = h('div', { class: 'sheet' }, head, content);
  const overlay = h('div', { class: 'overlay sheet-overlay', onClick: (e) => e.target === overlay && dismiss() }, box);
  // 제목 줄 높이 → 그 아래 검색·도구 줄이 바로 밑에 붙어 고정되도록
  new ResizeObserver(() => box.style.setProperty('--sheet-head-h', head.offsetHeight + 'px')).observe(head);
  document.body.append(overlay);
  requestAnimationFrame(() => overlay.classList.add('show'));
  return close;
}

/** 비밀번호 입력 창. confirm=true 면 확인용 칸도 (새로 정할 때). 취소하면 null */
export function promptPassword({ title = '비밀번호', message = '', confirm = false, ok = '확인' } = {}) {
  return new Promise((resolve) => {
    const pw = h('input', { type: 'password', class: 'pw-input', placeholder: '비밀번호 (6자 이상)', autocomplete: 'new-password' });
    const pw2 = confirm ? h('input', { type: 'password', class: 'pw-input', placeholder: '한 번 더 입력', autocomplete: 'new-password' }) : null;
    const err = h('p', { class: 'auth-error' });
    const done = (v) => { overlay.remove(); resolve(v); };
    const submit = () => {
      if (pw.value.length < 6) return (err.textContent = '6자 이상 입력하세요');
      if (confirm && pw.value !== pw2.value) return (err.textContent = '두 비밀번호가 다릅니다');
      done(pw.value);
    };
    [pw, pw2].forEach((i) => i?.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); if (e.key === 'Escape') done(null); }));
    const overlay = h('div', { class: 'overlay', onClick: (e) => e.target === overlay && done(null) },
      h('div', { class: 'dialog' },
        h('h3', { class: 'dialog-title' }, title),
        message ? h('p', { class: 'muted small' }, message) : null,
        pw, pw2, err,
        h('div', { class: 'dialog-btns' },
          h('button', { class: 'btn', onClick: () => done(null) }, '취소'),
          h('button', { class: 'btn btn-primary', onClick: submit }, ok))));
    document.body.append(overlay);
    pw.focus();
  });
}
