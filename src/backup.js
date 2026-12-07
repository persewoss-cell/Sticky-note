// 백업
//  - 자동: 매일 오전 9시·오후 3시 (그 시각에 앱이 꺼져 있었으면 다음에 켤 때 바로)
//  - 메모마다 최신(latest) + 직전(prev) 2개 보관
//  - 내용 보호(guard): 메모가 갑자기 비거나 절반 이하로 줄면, 줄기 전 좋은 백업을 따로 지켜 둠
//  - 바뀌지 않은 메모는 다시 쓰지 않음 (DB 사용량 최소)
//  - 영구 삭제한 메모의 백업은 store.remove 에서 함께 삭제
//  - 파일로 내려받기 / 불러오기 (서버와 별도로 PC에 보관)
import { h, sanitize, htmlToText, formatTime, formatDateTime, toast, colorOf } from './util.js';
import { sheet, confirmDialog, promptPassword, showMenu } from './ui.js';
import { encryptBackup, decryptBackup, isEncryptedBackup } from './crypto.js';
import { newId } from './store.js';
import { I } from './icons.js';
import { findDeletions } from './lines.js';

/** 가장 최근에 지난 백업 시각 (매일 오전 9시·오후 3시, PC 시계 기준). 그 뒤로 백업한 적이 없으면 지금 백업할 차례 */
export function lastSlot(now = Date.now()) {
  const d = new Date(now);
  for (let back = 0; back < 3; back++) {
    for (const hr of [15, 9]) {
      const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back, hr).getTime();
      if (t <= now) return t;
    }
  }
  return 0;
}
const SLOTS = { latest: '최신', prev: '직전', guard: '줄어들기 전' };
const textLen = (n) => (n.text || htmlToText(n.html)).replace(/\s/g, '').length + (n.html?.match(/<img/gi)?.length || 0) * 20;
const snap = (n, at) => ({ noteId: n.id, html: n.html || '', text: n.text || htmlToText(n.html), color: n.color || 'yellow',
  pinned: !!n.pinned, createdAt: n.createdAt || at, updatedAt: n.updatedAt || at, at });

/** 백업 한 번 실행 → { changed, total } */
export async function runBackup(store) {
  const [notes, existing] = await Promise.all([store.getAllNotes(), store.listBackups()]);
  const byKey = new Map(existing.map((b) => [b.noteId + '~' + b.slot, b]));
  const now = Date.now();
  let changed = 0;
  for (const n of notes) {
    const latest = byKey.get(n.id + '~latest');
    if (latest && latest.updatedAt === n.updatedAt && latest.html === n.html && latest.color === n.color) continue; // 그대로
    const next = snap(n, now);
    if (latest) {
      const before = textLen(latest), after = textLen(next);
      if (before >= 10 && after < before * 0.5) {
        // 내용이 크게 줄었음 → 줄기 전 백업을 지켜 둠 (이미 지켜 둔 게 더 크면 그대로)
        const guard = byKey.get(n.id + '~guard');
        if (!guard || textLen(guard) <= before) await store.putBackup(n.id, 'guard', { ...latest, slot: 'guard' });
      }
      await store.putBackup(n.id, 'prev', { ...latest, slot: 'prev' });
    }
    await store.putBackup(n.id, 'latest', { ...next, slot: 'latest' });
    changed++;
  }
  await store.setBackupMeta({ lastAt: now, count: notes.length });
  return { changed, total: notes.length };
}

/** 자동 백업: 시작할 때와 30분마다 확인 (여러 창이 동시에 하지 않도록 잠금) */
export function startAutoBackup(store) {
  if (typeof store.listBackups !== 'function') return;
  const LOCK = 'sticky.backup.lock';
  const tick = async () => {
    try {
      const meta = await store.getBackupMeta();
      if (meta?.lastAt && meta.lastAt >= lastSlot()) return; // 이번 차례(9시·15시) 백업은 이미 함
      const held = +localStorage.getItem(LOCK) || 0;
      if (Date.now() - held < 5 * 60 * 1000) return; // 다른 창이 하는 중
      localStorage.setItem(LOCK, String(Date.now()));
      await runBackup(store);
    } catch (e) { console.warn('자동 백업 실패', e?.message); }
    finally { try { localStorage.removeItem(LOCK); } catch {} }
  };
  setTimeout(tick, 15000 + Math.random() * 15000);
  setInterval(tick, 5 * 60 * 1000);
}

/* ───────── 설정 화면의 백업 칸: 한 줄씩 (아이콘·이름 | 상태 | 버튼) ───────── */
const ICON_BTN = { blue: 'btn-soft-blue', green: 'btn-soft-green', gray: 'btn-soft-gray' };
const sbtn = (label, onClick, tone = 'gray') => h('button', { class: 'btn btn-soft ' + ICON_BTN[tone], onClick }, label);
const bkRow = (icon, label, value, ...actions) => h('div', { class: 'bk-row' },
  h('div', { class: 'bk-label' }, h('span', { class: 'bk-ico', html: icon }), label),
  h('div', { class: 'bk-value' }, value),
  actions.flat().filter(Boolean).length ? h('div', { class: 'bk-actions' }, actions) : null);
const busy = async (e, fn) => { const b = e.currentTarget; b.disabled = true; try { await fn(); } finally { b.disabled = false; } };
const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export function backupSection(store, { onClose } = {}) {
  const cloud = typeof store.listBackups === 'function';
  const status = h('span', { class: 'bk-status' }, cloud ? '확인 중...' : '로그인하면 켜집니다');
  const refresh = async () => {
    if (!cloud) return;
    try {
      const m = await store.getBackupMeta();
      status.textContent = m?.lastAt ? `${formatDateTime(m.lastAt)} · 메모 ${m.count ?? '-'}개` : '곧 자동으로 시작';
    } catch (e) { status.textContent = e.code === 'permission-denied' ? 'Firebase 보안 규칙을 새로 게시해야 합니다' : '정보를 불러오지 못했습니다'; }
  };
  refresh();
  return h('div', { class: 'bk-card' },
    bkRow(I.cloud, '서버 백업', [status, h('span', { class: 'bk-sub' }, '매일 오전 9시·오후 3시 자동')],
      cloud ? sbtn('지금 백업', (e) => busy(e, async () => {
        try { const r = await runBackup(store); toast(`백업했습니다 (바뀐 메모 ${r.changed}개 / 전체 ${r.total}개)`); refresh(); }
        catch (err) { toast('백업 실패: ' + (err.code === 'permission-denied' ? 'Firebase 보안 규칙을 새로 게시하세요' : err.message), 4000); }
      }), 'blue') : null,
      cloud ? sbtn('복원', () => { onClose?.(); openRestore(store); }, 'green') : null),
    bkRow(I.file, '백업 파일', h('span', { class: 'bk-sub' }, '암호화 파일로 내려받아 보관'),
      sbtn('내려받기', () => exportFile(store)),
      sbtn('불러오기', () => importFile(store))));
}

/* ───────── 백업에서 복원 ───────── */
export async function openRestore(store) {
  const box = h('div', { class: 'history' }, h('p', { class: 'muted' }, '불러오는 중...'));
  const close = sheet('백업에서 복원', box);
  let backups, notes;
  try { [backups, notes] = await Promise.all([store.listBackups(), store.getAllNotes(true)]); }
  catch (e) { box.replaceChildren(h('p', { class: 'auth-error' }, e.code === 'permission-denied' ? 'Firebase 보안 규칙을 새로 게시해야 백업을 볼 수 있습니다.' : '백업을 불러오지 못했습니다: ' + e.message)); return; }
  const noteById = new Map(notes.map((n) => [n.id, n]));
  const groups = new Map();
  for (const b of backups) (groups.get(b.noteId) || groups.set(b.noteId, []).get(b.noteId)).push(b);
  const order = ['latest', 'prev', 'guard'];
  const items = [...groups.entries()].map(([noteId, list]) => ({ noteId, list: list.sort((a, b) => order.indexOf(a.slot) - order.indexOf(b.slot)), at: Math.max(...list.map((b) => b.at)) }))
    .sort((a, b) => b.at - a.at);

  const search = h('input', { type: 'search', class: 'search-input', placeholder: '백업 검색...' });
  const listBox = h('div');
  const title = (html) => (htmlToText(html).split('\n').find((l) => l.trim()) || '(빈 메모)').slice(0, 40);

  const restoreNew = (b) => {
    store.create(newId(), { html: b.html, text: b.text, color: b.color, pinned: false });
    toast('백업 내용을 새 메모로 만들었습니다'); close();
  };
  const restoreOver = async (b) => {
    const cur = noteById.get(b.noteId);
    if (!cur) { // 원래 메모가 없으면 같은 메모로 되살림
      await store.create(b.noteId, { html: b.html, text: b.text, color: b.color, pinned: b.pinned, createdAt: b.createdAt });
      toast('메모를 되살렸습니다'); close(); return;
    }
    if (!(await confirmDialog('지금 메모 내용을 이 백업으로 바꿀까요?\n지금 내용 중 사라지는 부분은 \'지운 내용\' 기록에 남습니다.', { ok: '덮어쓰기', danger: false }))) return;
    try { // 지금 내용 중 사라지는 부분을 '지운 내용'으로 기록
      const lost = findDeletions(cur.html, b.html, 1);
      if (lost.length) store.addDeletion?.({ noteId: b.noteId, savedAt: Date.now(), items: lost }, 'restore-' + Date.now().toString(36));
    } catch {}
    if (cur.deletedAt) store.restore(b.noteId);
    store.update(b.noteId, { html: b.html, text: b.text, color: b.color });
    toast('백업 내용으로 바꿨습니다'); close();
  };

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const shown = q ? items.filter((g) => g.list.some((b) => (b.text || '').toLowerCase().includes(q))) : items;
    listBox.replaceChildren(shown.length ? h('div', { class: 'history-list' }, shown.map((g) => {
      const cur = noteById.get(g.noteId);
      const state = !cur ? '메모 없음' : cur.deletedAt ? '휴지통에 있음' : '';
      return h('div', { class: 'history-item' },
        h('div', { class: 'hi-top' }, h('b', {}, title((g.list.find((b) => htmlToText(b.html).trim()) || g.list[0]).html)), state ? h('span', { class: 'hi-tag' }, state) : null),
        g.list.map((b) => h('div', { class: 'backup-slot' },
          h('div', { class: 'hi-top' }, h('span', { class: 'hi-tag' }, SLOTS[b.slot] || b.slot), h('span', { class: 'muted' }, `${formatDateTime(b.at)} 백업`),
            cur && !cur.deletedAt && b.html === cur.html ? h('span', { class: 'muted' }, '· 지금과 같음') : null),
          h('div', { class: 'del-view backup-preview', html: sanitize(b.html) || '<span class="muted">빈 내용</span>' }),
          h('div', { class: 'hi-actions' },
            h('button', { class: 'btn', onClick: () => restoreNew(b) }, '새 메모로 복원'),
            h('button', { class: 'btn btn-primary', onClick: () => restoreOver(b) }, cur ? '이 메모에 덮어쓰기' : '원래 메모로 되살리기')))));
    })) : h('div', { class: 'empty-state' }, q ? '검색 결과가 없습니다.' : '아직 백업이 없습니다. 설정에서 [지금 백업]을 누르세요.'));
  };
  search.addEventListener('input', draw);
  box.replaceChildren(
    h('div', { class: 'search-row open history-search' }, search),
    h('p', { class: 'muted small history-info' }, '메모마다 최신·직전 백업과, 내용이 크게 줄었을 때의 \'줄어들기 전\' 백업을 보관합니다.'),
    listBox);
  draw();
}

/* ───────── 파일로 내려받기 / 불러오기 ───────── */
async function exportFile(store) {
  try {
    const synced = (await backupPassword(store))?.pw;
    const pw = synced || await promptPassword({ title: '백업 파일 비밀번호', confirm: true, ok: '암호화해서 내려받기',
      message: '메모에 민감한 내용이 있을 수 있어 파일을 암호화합니다. 이 비밀번호를 알아야 파일을 열 수 있어요. 잊으면 아무도 열 수 없으니 꼭 기억해 두세요.' });
    if (!pw) return;
    const notes = await store.getAllNotes(true);
    const content = await encryptBackup({ app: 'sticky-note', version: 1, exportedAt: Date.now(), notes }, pw);
    const blob = new Blob([content], { type: 'application/octet-stream' });
    const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
    const a = h('a', { href: URL.createObjectURL(blob), download: `sticky-note-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.stbak` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`메모 ${notes.length}개를 암호화해서 내려받았습니다`);
  } catch (e) { toast('내려받기 실패: ' + e.message); }
}

/** 파일 내용(문자열) → 메모 목록. 암호화된 파일이면 비밀번호를 물음 (PC 에 저장된 백업 비밀번호를 먼저 시도) */
async function readBackupContent(text, store) {
  const data = JSON.parse(text);
  if (!isEncryptedBackup(data)) return data;
  const k = await backupPassword(store); // 계정에 저장된 백업 비밀번호(지금 것 + 예전 것)를 먼저 시도
  for (const pw of [k?.pw, ...(k?.old || []).slice().reverse()].filter(Boolean)) { try { return await decryptBackup(data, pw); } catch {} }
  for (;;) {
    const pw = await promptPassword({ title: '백업 파일 비밀번호', message: '이 백업 파일을 만들 때 정한 비밀번호를 입력하세요.' });
    if (!pw) return null;
    try { return await decryptBackup(data, pw); } catch (e) { toast(e.message, 2500); }
  }
}

/** 백업 내용을 지금 메모에 불러오기: 지금 메모는 그대로, 없거나 내용이 다른 메모만 추가 */
async function importData(store, data) {
  if (data?.app !== 'sticky-note' || !Array.isArray(data.notes)) throw new Error('스티커 메모 백업 파일이 아닙니다');
  const existing = new Map((await store.getAllNotes(true)).map((n) => [n.id, n]));
  const toAdd = data.notes.filter((n) => !existing.has(n.id) || existing.get(n.id).html !== n.html);
  if (!toAdd.length) return toast('불러올 새 내용이 없습니다 (이미 모두 같음)');
  const when = data.exportedAt ? ` (${formatDateTime(data.exportedAt)} 백업)` : '';
  if (!(await confirmDialog(`백업${when}의 메모 ${data.notes.length}개 중 ${toAdd.length}개를 불러올까요?\n지금 메모는 그대로 두고, 없거나 내용이 다른 메모만 새로 추가합니다.`, { ok: '불러오기', danger: false }))) return;
  for (const n of toAdd) {
    const id = existing.has(n.id) ? newId() : n.id; // 같은 메모가 이미 있으면 새 메모로
    await store.create(id, { html: sanitize(n.html || ''), text: n.text || htmlToText(n.html), color: n.color || 'yellow', pinned: !!n.pinned, createdAt: n.createdAt || Date.now(), deletedAt: n.deletedAt || null });
  }
  toast(`메모 ${toAdd.length}개를 불러왔습니다`);
}

/** 백업 내용 보기 (읽기 전용): 메모 목록 + 미리보기 + 검색. 메모 하나만 골라 새 메모로 복원할 수도 있음 */
async function viewBackup(store, data, label) {
  if (data?.app !== 'sticky-note' || !Array.isArray(data.notes)) throw new Error('스티커 메모 백업 파일이 아닙니다');
  const existing = new Map((await store.getAllNotes(true)).map((n) => [n.id, n]));
  const notes = data.notes.slice().sort((a, b) => (!!a.deletedAt - !!b.deletedAt) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
  const title = (n) => (htmlToText(n.html || '').split('\n').find((l) => l.trim()) || '(빈 메모)').slice(0, 40);
  const box = h('div', { class: 'history' });
  const close = sheet(label || '백업 내용', box);
  const search = h('input', { type: 'search', class: 'search-input', placeholder: '백업 안에서 검색...' });
  const listBox = h('div');
  const live = notes.filter((n) => !n.deletedAt).length;
  // 미리보기: 내용 전체를 보여주고, 글자를 골라 복사할 수 있게 (오른쪽 버튼 → 복사 / 이 메모 전체 복사)
  const copyText = async (t) => {
    try { await navigator.clipboard.writeText(t); } catch { document.execCommand('copy'); }
    toast('복사했습니다', 1500);
  };
  const previewOf = (n) => {
    const el = h('div', { class: 'del-view backup-preview bk-full', html: sanitize(n.html || '') || '<span class="muted">빈 내용</span>' });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const sel = window.getSelection();
      const picked = sel && !sel.isCollapsed && el.contains(sel.anchorNode) ? sel.toString() : '';
      showMenu({ x: e.clientX, y: e.clientY }, [
        ...(picked ? [{ label: '복사', onClick: () => copyText(picked) }] : []),
        { label: '이 메모 전체 선택', onClick: () => { const r = document.createRange(); r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r); } },
        { label: '이 메모 전체 복사', onClick: () => copyText(htmlToText(n.html || '') || n.text || '') },
      ], { align: 'left' });
    });
    return el;
  };
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const shown = q ? notes.filter((n) => (n.text || htmlToText(n.html || '')).toLowerCase().includes(q)) : notes;
    listBox.replaceChildren(shown.length ? h('div', { class: 'history-list' }, shown.map((n) => {
      const cur = existing.get(n.id);
      const state = !cur || cur.deletedAt ? '지금 없는 메모' : cur.html === n.html ? '지금과 같음' : '지금과 다름';
      return h('div', { class: 'history-item' },
        h('div', { class: 'hi-top' },
          h('span', { class: 'bk-color', style: `background: ${colorOf(n.color).swatch}` }),
          h('b', {}, title(n)),
          n.deletedAt ? h('span', { class: 'hi-tag' }, '휴지통') : null,
          h('span', { class: 'hi-tag' + (state === '지금과 같음' ? ' muted' : '') }, state)),
        h('div', { class: 'muted small' }, n.updatedAt ? formatDateTime(n.updatedAt) + ' 수정' : ''),
        previewOf(n),
        h('div', { class: 'hi-actions' }, h('button', { class: 'btn', onClick: async () => {
          await store.create(newId(), { html: sanitize(n.html || ''), text: n.text || htmlToText(n.html || ''), color: n.color || 'yellow', pinned: false });
          toast('이 메모를 새 메모로 만들었습니다');
        } }, '새 메모로 복원')));
    })) : h('div', { class: 'empty-state' }, q ? '검색 결과가 없습니다.' : '이 백업에는 메모가 없습니다.'));
  };
  search.addEventListener('input', draw);
  box.replaceChildren(
    h('div', { class: 'search-row open history-search' }, search),
    h('p', { class: 'muted small history-info' }, `${data.exportedAt ? formatDateTime(data.exportedAt) + ' 백업 · ' : ''}메모 ${live}개${notes.length > live ? ` (+ 휴지통 ${notes.length - live}개)` : ''}`),
    listBox,
    h('div', { class: 'hi-actions bk-view-foot' }, h('button', { class: 'btn btn-primary', onClick: async () => { close(); try { await importData(store, data); } catch (e) { toast('복원 실패: ' + e.message, 4000); } } }, '이 백업 전체 불러오기')));
  draw();
}

function importFile(store) {
  const input = h('input', { type: 'file', accept: '.stbak,.json,application/json', hidden: true });
  input.addEventListener('change', async () => {
    const f = input.files?.[0]; input.remove();
    if (!f) return;
    try { const data = await readBackupContent(await f.text(), store); if (data) await viewBackup(store, data, f.name); }
    catch (e) { toast('불러오기 실패: ' + e.message, 4000); }
  });
  document.body.append(input);
  input.click();
}

/* ───────── 백업 비밀번호 (계정에 저장 → 같은 계정의 모든 PC·휴대폰이 함께 씀) ───────── */
/** → { pw, setAt, old, synced } 또는 null */
export async function backupPassword(store) {
  const lb = window.desktop?.localBackup;
  const local = (await lb?.getPassword?.().catch(() => null)) || null;
  if (store?.getPcBackupKey) {
    let cloud = null, ok = true;
    try { cloud = await store.getPcBackupKey(); } catch { ok = false; }
    if (cloud?.pw) {
      if (lb && local !== cloud.pw) lb.setPassword(cloud.pw).catch(() => {}); // 이 PC 에도 보관 (인터넷이 끊겨도 자동 백업)
      return { pw: cloud.pw, setAt: cloud.setAt, old: cloud.old || [], synced: true };
    }
    if (ok && local) { // 예전에 이 PC 에서만 정한 비밀번호 → 계정에 올려 다른 PC 와 함께 씀
      try { await store.setPcBackupKey(local); return { pw: local, setAt: Date.now(), old: [], synced: true }; } catch {}
    }
  }
  return local ? { pw: local, old: [], synced: false } : null;
}
async function saveBackupPassword(store, pw) {
  let saved = false;
  if (store?.setPcBackupKey) { await store.setPcBackupKey(pw); saved = true; }
  try { await window.desktop?.localBackup?.setPassword(pw); saved = true; } catch (e) { if (!saved) throw e; }
}

/* ───────── PC 백업 (Windows 앱) ───────── */
/** 메모 전체를 백업 비밀번호로 암호화해서 백업 폴더에 저장 */
export async function runLocalBackup(store) {
  const lb = window.desktop?.localBackup;
  if (!lb) return { ok: false, error: 'Windows 앱에서만 됩니다' };
  try {
    const pw = (await backupPassword(store))?.pw;
    if (!pw) throw new Error('백업 비밀번호를 먼저 정하세요');
    const notes = await store.getAllNotes(true);
    const content = await encryptBackup({ app: 'sticky-note', version: 1, exportedAt: Date.now(), notes }, pw);
    return await lb.write(content, notes.length);
  } catch (e) { lb.fail(e.message); return { ok: false, error: e.message }; }
}

export function localBackupSection(store) {
  const lb = window.desktop?.localBackup;
  if (!lb) return null; // 예전 Windows 앱(업데이트 전)이나 휴대폰에서는 숨김
  const pwState = h('span', { class: 'bk-status' }, '확인 중...');
  const pwSub = h('span', { class: 'bk-sub' });
  const folder = h('span', { class: 'bk-path' });
  const status = h('span', { class: 'bk-status' });
  const sub = h('span', { class: 'bk-sub' });
  const auto = h('input', { type: 'checkbox', class: 'switch', title: '매일 오전 9시·오후 3시 자동 백업', onChange: (e) => { lb.set('enabled', e.target.checked); refresh(); } });
  const pwBtn = sbtn('정하기', null, 'blue');
  let key = null;
  const refresh = async () => {
    const [c, k] = await Promise.all([lb.get(), backupPassword(store)]);
    key = k;
    auto.checked = c.enabled;
    pwState.className = 'bk-status ' + (k ? 'ok' : 'warn');
    pwState.textContent = k ? `설정됨${k.setAt ? ` (${ymd(k.setAt)})` : ''}` : '아직 안 정함';
    pwSub.textContent = k ? (k.synced ? '같은 계정의 모든 PC에 자동 적용' : '이 PC에만 저장됨') : '정하면 자동 백업이 시작됩니다';
    pwBtn.textContent = k ? '변경' : '정하기';
    pwBtn.className = 'btn btn-soft ' + (k ? ICON_BTN.gray : ICON_BTN.blue);
    folder.textContent = c.folder; folder.title = c.folder;
    status.className = 'bk-status' + (c.lastError && k ? ' warn' : '');
    status.textContent = !c.enabled ? '꺼짐' : c.lastError && k ? '실패: ' + c.lastError : c.lastAt ? formatDateTime(c.lastAt) : '아직 백업 전';
    sub.textContent = c.lastAt ? `메모 ${c.lastCount ?? '-'}개 · 파일 ${c.files}개 (최근 30개 보관) · 매일 9시·15시` : '매일 오전 9시·오후 3시 자동 · 최근 30개 보관';
  };
  pwBtn.addEventListener('click', async () => {
    const pw = await promptPassword({ title: key ? '백업 비밀번호 바꾸기' : '백업 비밀번호 정하기', confirm: true, ok: '저장',
      message: '백업 파일을 이 비밀번호로 암호화합니다. 한 번 정하면 같은 계정으로 로그인한 다른 PC에도 자동으로 적용돼요. 잊으면 다른 곳에서 파일을 열 수 없으니 꼭 기억해 두세요.' +
        (key ? ' (예전 비밀번호로 만든 파일도 이 앱에서는 그대로 열 수 있어요)' : '') });
    if (!pw) return;
    try { await saveBackupPassword(store, pw); toast('비밀번호를 저장했습니다. 지금 백업을 만듭니다'); const r = await runLocalBackup(store); toast(r.ok ? 'PC에 백업했습니다' : '백업 실패: ' + r.error); }
    catch (e) { toast('저장 실패: ' + (e.code === 'permission-denied' ? 'Firebase 보안 규칙을 확인하세요' : e.message), 4000); }
    refresh();
  });
  refresh();
  return h('div', { class: 'bk-card' },
    bkRow(I.lock, '백업 비밀번호', [pwState, pwSub], pwBtn),
    bkRow(I.folder, 'PC 백업 폴더', folder,
      sbtn('바꾸기', async () => { if (await lb.chooseFolder()) { toast('백업 폴더를 바꿨습니다'); refresh(); } }),
      sbtn('열기', () => lb.openFolder())),
    bkRow(I.clock, '자동 백업', [status, sub], auto),
    h('div', { class: 'bk-foot' },
      sbtn('지금 PC에 백업', (e) => busy(e, async () => {
        const r = await runLocalBackup(store);
        toast(r.ok ? 'PC에 백업했습니다 (' + r.name + ')' : '백업 실패: ' + r.error, 3500); refresh();
      }), 'blue'),
      sbtn('PC 백업에서 복원', () => openLocalRestore(store), 'green')));
}

async function openLocalRestore(store) {
  const lb = window.desktop.localBackup;
  const files = await lb.list();
  const box = h('div', { class: 'history' });
  const close = sheet('PC 백업에서 복원', box);
  box.replaceChildren(
    h('p', { class: 'muted small history-info' }, '백업 파일을 고르면 지금 메모는 그대로 두고, 없거나 내용이 다른 메모만 새로 추가합니다.'),
    files.length ? h('div', { class: 'history-list' }, files.map((f) => h('div', { class: 'history-item' },
      h('div', { class: 'hi-top' }, h('b', {}, formatDateTime(f.at) + ' 백업'), h('span', { class: 'muted' }, Math.max(1, Math.round(f.size / 1024)) + 'KB')),
      h('div', { class: 'hi-actions' }, h('button', { class: 'btn btn-soft btn-soft-gray', onClick: async () => {
        try { const data = await readBackupContent(await lb.read(f.name), store); if (data) await viewBackup(store, data, formatDateTime(f.at) + ' 백업 내용'); }
        catch (e) { toast('열기 실패: ' + e.message, 4000); }
      } }, '내용 보기'), h('button', { class: 'btn btn-primary', onClick: async () => {
        try { const data = await readBackupContent(await lb.read(f.name), store); if (data) { close(); await importData(store, data); } }
        catch (e) { toast('복원 실패: ' + e.message, 4000); }
      } }, '이 백업에서 불러오기')))))
      : h('div', { class: 'empty-state' }, 'PC 백업 파일이 없습니다.'));
}
