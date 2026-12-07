// 아직 서버에 확실히 안 들어간 메모 내용을 이 기기에 먼저 보관 (인터넷이 끊기거나 불안정할 때 내용을 잃지 않도록)
//  - 저장할 때마다 먼저 여기에 적고, 서버 저장(버전 확인·합치기)이 끝나면 지움
//  - 창이나 앱을 닫아도 남아 있다가, 다음에 연결되면 자동으로 서버에 보냄 (그사이 다른 기기 내용과 합침)
//  - 옛 내용으로 다른 기기의 새 내용을 덮어쓰지 않음 (무조건 덮어쓰는 저장은 하지 않음)
import { merge3 } from './lines.js';

const KEY = 'sticky.unsynced.v1';
const read = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };
const write = (m) => { try { Object.keys(m).length ? localStorage.setItem(KEY, JSON.stringify(m)) : localStorage.removeItem(KEY); } catch {} };

export const pending = {
  KEY,
  all: read,
  get: (id) => read()[id] || null,
  /** { html: 보낼 내용, base: 이 내용의 기준이 된 서버 내용, baseRev } */
  put(id, e) { const m = read(); m[id] = { ...e, at: Date.now() }; write(m); },
  /** 서버에 들어갔으면 지움 (그사이 더 새 내용이 적혔으면 그대로 둠) */
  done(id, html) { const m = read(); if (m[id] && m[id].html === html) { delete m[id]; write(m); } },
  drop(id) { const m = read(); delete m[id]; write(m); },
  /** 화면에 띄울 내용: 서버 내용 + 아직 못 보낸 내용 합침 */
  mergeInto(id, serverHtml) {
    const p = read()[id];
    if (!p || p.html === serverHtml) return null;
    return p.base === serverHtml ? p.html : merge3(p.base ?? serverHtml, p.html, serverHtml);
  },
};

/** 못 보낸 내용을 서버에 보냄. 시작할 때, 인터넷이 다시 연결될 때, 다른 창이 닫힐 때, 1분마다 */
export function startPendingSync(store) {
  if (store.kind !== 'cloud' || !store.saveNote) return;
  let running = false;
  const flush = async () => {
    if (running || !navigator.onLine) return;
    running = true;
    try {
      for (const [id, e] of Object.entries(read())) {
        if (Date.now() - (e.at || 0) < 3000) continue; // 편집 중인 창이 곧 직접 보냄
        try {
          const r = await store.saveNote(id, e.html, e.base ?? e.html, e.baseRev || 0);
          const now = read()[id];
          if (now && now.at === e.at) { // 그사이 더 고친 게 없으면 끝
            if (r.missing) pending.drop(id); // 메모가 영구 삭제됨
            else pending.done(id, e.html);
          }
        } catch { break; } // 아직 연결이 안 좋음 → 다음에 다시
      }
    } finally { running = false; }
  };
  setTimeout(flush, 4000);
  setInterval(flush, 60_000);
  window.addEventListener('online', () => setTimeout(flush, 2000));
  window.addEventListener('storage', (ev) => { if (ev.key === KEY && ev.newValue) setTimeout(flush, 4000); });
}
