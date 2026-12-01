// 백업
//  - 자동: 앱(휴대폰·PC 어느 창이든)이 켜져 있을 때, 마지막 백업이 12시간 넘었으면 백업 → 하루 두 번 꼴
//  - 메모마다 최신(latest) + 직전(prev) 2개 보관
//  - 내용 보호(guard): 메모가 갑자기 비거나 절반 이하로 줄면, 줄기 전 좋은 백업을 따로 지켜 둠
//  - 바뀌지 않은 메모는 다시 쓰지 않음 (DB 사용량 최소)
//  - 영구 삭제한 메모의 백업은 store.remove 에서 함께 삭제
//  - 파일로 내려받기 / 불러오기 (서버와 별도로 PC에 보관)
import { h, sanitize, htmlToText, formatTime, toast } from './util.js';
import { sheet, confirmDialog } from './ui.js';
import { newId } from './store.js';
import { findDeletions } from './lines.js';

export const BACKUP_EVERY = 12 * 60 * 60 * 1000;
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
      if (meta?.lastAt && Date.now() - meta.lastAt < BACKUP_EVERY) return;
      const held = +localStorage.getItem(LOCK) || 0;
      if (Date.now() - held < 5 * 60 * 1000) return; // 다른 창이 하는 중
      localStorage.setItem(LOCK, String(Date.now()));
      await runBackup(store);
    } catch (e) { console.warn('자동 백업 실패', e?.message); }
    finally { try { localStorage.removeItem(LOCK); } catch {} }
  };
  setTimeout(tick, 15000 + Math.random() * 15000);
  setInterval(tick, 30 * 60 * 1000);
}

/* ───────── 설정 화면의 '백업' 칸 ───────── */
export function backupSection(store, { onClose } = {}) {
  const cloud = typeof store.listBackups === 'function';
  const status = h('span', { class: 'muted small' }, cloud ? '확인 중...' : '로그인하면 서버 자동 백업이 켜집니다');
  const refresh = async () => {
    if (!cloud) return;
    try {
      const m = await store.getBackupMeta();
      status.textContent = m?.lastAt ? `마지막 백업: ${formatTime(m.lastAt)} · 메모 ${m.count ?? '-'}개 · 하루 두 번 자동` : '아직 백업 전 (곧 자동으로 시작)';
    } catch (e) { status.textContent = e.code === 'permission-denied' ? 'Firebase 보안 규칙을 새로 게시해야 백업됩니다' : '백업 정보를 불러오지 못했습니다'; }
  };
  refresh();
  const btn = (label, onClick, cls = 'btn') => h('button', { class: cls, onClick }, label);
  return h('div', { class: 'backup-box' },
    h('div', { class: 'set-row' }, status),
    h('div', { class: 'backup-btns' },
      cloud ? btn('지금 백업', async (e) => {
        e.currentTarget.disabled = true;
        try { const r = await runBackup(store); toast(`백업했습니다 (바뀐 메모 ${r.changed}개 / 전체 ${r.total}개)`); refresh(); }
        catch (err) { toast('백업 실패: ' + (err.code === 'permission-denied' ? 'Firebase 보안 규칙을 새로 게시하세요' : err.message), 4000); }
        e.currentTarget.disabled = false;
      }) : null,
      cloud ? btn('백업에서 복원', () => { onClose?.(); openRestore(store); }, 'btn btn-primary') : null),
    h('div', { class: 'backup-btns' },
      btn('파일로 내려받기', () => exportFile(store)),
      btn('파일에서 불러오기', () => importFile(store))));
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
          h('div', { class: 'hi-top' }, h('span', { class: 'hi-tag' }, SLOTS[b.slot] || b.slot), h('span', { class: 'muted' }, `${formatTime(b.at)} 백업`),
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
    const notes = await store.getAllNotes(true);
    const data = { app: 'sticky-note', version: 1, exportedAt: Date.now(), notes };
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
    const d = new Date();
    const a = h('a', { href: URL.createObjectURL(blob), download: `sticky-note-backup-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}.json` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`메모 ${notes.length}개를 파일로 내려받았습니다`);
  } catch (e) { toast('내려받기 실패: ' + e.message); }
}

function importFile(store) {
  const input = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
  input.addEventListener('change', async () => {
    const f = input.files?.[0]; input.remove();
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data?.app !== 'sticky-note' || !Array.isArray(data.notes)) throw new Error('스티커 메모 백업 파일이 아닙니다');
      const existing = new Map((await store.getAllNotes(true)).map((n) => [n.id, n]));
      const toAdd = data.notes.filter((n) => !existing.has(n.id) || existing.get(n.id).html !== n.html);
      if (!toAdd.length) return toast('불러올 새 내용이 없습니다 (이미 모두 같음)');
      if (!(await confirmDialog(`파일의 메모 ${data.notes.length}개 중 ${toAdd.length}개를 불러올까요?\n지금 메모는 그대로 두고, 없거나 내용이 다른 메모만 새로 추가합니다.`, { ok: '불러오기', danger: false }))) return;
      for (const n of toAdd) {
        const id = existing.has(n.id) ? newId() : n.id; // 같은 메모가 이미 있으면 새 메모로
        await store.create(id, { html: sanitize(n.html || ''), text: n.text || htmlToText(n.html), color: n.color || 'yellow', pinned: !!n.pinned, createdAt: n.createdAt || Date.now(), deletedAt: n.deletedAt || null });
      }
      toast(`메모 ${toAdd.length}개를 불러왔습니다`);
    } catch (e) { toast('불러오기 실패: ' + e.message, 4000); }
  });
  document.body.append(input);
  input.click();
}
