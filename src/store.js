// 메모 저장소: Firebase(실시간 동기화) 또는 로컬(이 기기만) 두 가지 구현이 같은 인터페이스를 가집니다.
//   subscribe(cb) -> unsubscribe   cb(notes: Note[])
//   create(id?, data) -> id
//   update(id, patch)
//   remove(id)            영구 삭제
//   trash(id) / restore(id)  휴지통으로 이동 / 복원 (deletedAt 표시만 하므로 모든 기기에 동기화됨)
// Note = { id, html, text, color, pinned, createdAt, updatedAt, deletedAt? }
// 지운 내용 기록: 기간 제한 없음. 1명당 약 200MB 를 넘으면 가장 오래된 기록부터 삭제
export const DELETION_CAP_BYTES = 200 * 1024 * 1024;
const LOCAL_DELETION_CAP = 1.5 * 1024 * 1024; // 로그인 없이 쓸 때(브라우저 저장 공간 한도)
const sizeOf = (o) => new Blob([JSON.stringify(o)]).size;
import { firebaseConfig } from './firebase-config.js';
import { merge3 } from './lines.js';
import { htmlToText } from './util.js';

export const newId = () =>
  (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/-/g, '');

export function blankNote(data = {}) {
  const now = Date.now();
  return { html: '', text: '', color: 'yellow', pinned: false, createdAt: now, updatedAt: now, ...data };
}

/* ───────────────────────── 로컬 저장소 ───────────────────────── */
const LOCAL_KEY = 'sticky.notes.v1';

export class LocalStore {
  constructor() {
    this.kind = 'local';
    this.listeners = new Set();
    this.channel = 'BroadcastChannel' in window ? new BroadcastChannel('sticky-notes') : null;
    // 다른 창(Electron 메모 창, 다른 탭)에서 바뀐 내용 반영
    this.channel?.addEventListener('message', () => this.emit());
    window.addEventListener('storage', (e) => e.key === LOCAL_KEY && this.emit());
  }
  read() {
    try { return JSON.parse(localStorage.getItem(LOCAL_KEY)) || {}; } catch { return {}; }
  }
  write(map) {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(map));
    this.channel?.postMessage('changed');
    this.emit();
  }
  emit() {
    const list = Object.entries(this.read()).map(([id, n]) => ({ id, ...n }));
    this.listeners.forEach((cb) => cb(list));
  }
  subscribe(cb) {
    this.listeners.add(cb);
    queueMicrotask(() => this.emit());
    return () => this.listeners.delete(cb);
  }
  async create(id = newId(), data = {}) {
    const map = this.read();
    if (!map[id]) { map[id] = blankNote(data); this.write(map); }
    return id;
  }
  async update(id, patch) {
    const map = this.read();
    if (!map[id]) return;
    map[id] = { ...map[id], ...patch, updatedAt: patch.updatedAt ?? Date.now() };
    this.write(map);
  }
  async remove(id) {
    const map = this.read();
    delete map[id];
    this.write(map); // 지운 내용 기록은 남김 (모든 메모의 지운 내용에서 볼 수 있도록)
  }
  // 빈 메모 정리용: 메모만 치우고 기록·백업은 남김
  async discard(id) { const map = this.read(); delete map[id]; this.write(map); }
  /* 지운 내용 기록 (이 기기에만) — 오래된 것이 뒤쪽 */
  readDeletions() { try { return JSON.parse(localStorage.getItem(LOCAL_KEY + '.deletions')) || []; } catch { return []; } }
  writeDeletions(list) {
    while (list.length && sizeOf(list) > LOCAL_DELETION_CAP) list.pop(); // 한도를 넘으면 가장 오래된 것부터
    try { localStorage.setItem(LOCAL_KEY + '.deletions', JSON.stringify(list)); } catch {}
  }
  async addDeletion(rec, id = newId()) {
    const list = this.readDeletions();
    if (list.some((r) => r.id === id)) return; // 이미 저장됨 (재시도)
    this.writeDeletions([{ id, ...rec }, ...list]);
  }
  async listDeletions(noteId) { return this.readDeletions().filter((r) => r.noteId === noteId); }
  async listAllDeletions() { return this.readDeletions().sort((a, b) => b.savedAt - a.savedAt); }

  async trash(id) { this.mark(id, { deletedAt: Date.now() }); }
  async restore(id) { this.mark(id, { deletedAt: null }); }
  mark(id, patch) { // 수정 시각은 바꾸지 않음
    const map = this.read();
    if (map[id]) { map[id] = { ...map[id], ...patch }; this.write(map); }
  }
  async getAllNotes(includeTrash = false) { return this.all().filter((n) => includeTrash || !n.deletedAt); }
  /** 버전 확인 저장: 서버 버전이 내가 기준으로 삼은 버전과 다르면 최신 내용과 합쳐서 저장 */
  async saveNote(id, html, baseHtml, baseRev) {
    const map = this.read(); const cur = map[id];
    if (!cur) return { missing: true };
    const curRev = cur.rev || 0;
    const out = curRev !== baseRev && cur.html !== baseHtml ? merge3(baseHtml, html, cur.html) : html;
    map[id] = { ...cur, html: out, text: htmlToText(out), updatedAt: Date.now(), rev: curRev + 1 };
    this.write(map);
    return { rev: curRev + 1, html: out, merged: out !== html };
  }
  count() { return Object.keys(this.read()).length; }
  all() { return Object.entries(this.read()).map(([id, n]) => ({ id, ...n })); }
  clear() { this.write({}); }
}

/* ───────────────────────── Firebase ───────────────────────── */
export const cloudConfigured = () => Boolean(firebaseConfig.apiKey && firebaseConfig.projectId);

let fb = null; // { auth, db, api }
export async function initFirebase() {
  if (fb || !cloudConfigured()) return fb;
  const [{ initializeApp }, authMod, fsMod] = await Promise.all([
    import('firebase/app'),
    import('firebase/auth'),
    import('firebase/firestore'),
  ]);
  const app = initializeApp(firebaseConfig);
  const auth = authMod.initializeAuth(app, {
    persistence: [authMod.indexedDBLocalPersistence, authMod.browserLocalPersistence],
  });
  let db;
  try {
    // 오프라인에서도 동작 + 여러 창(Electron 메모 창들)이 캐시를 공유
    db = fsMod.initializeFirestore(app, {
      localCache: fsMod.persistentLocalCache({ tabManager: fsMod.persistentMultipleTabManager() }),
    });
  } catch {
    db = fsMod.getFirestore(app);
  }
  fb = { auth, db, authMod, fsMod };
  return fb;
}

export class CloudStore {
  constructor({ db, fsMod }, uid) {
    this.kind = 'cloud';
    this.fs = fsMod;
    this.col = fsMod.collection(db, 'users', uid, 'notes');
  }
  subscribe(cb, onError) {
    return this.fs.onSnapshot(
      this.col,
      (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
      (err) => { console.error(err); onError?.(err); },
    );
  }
  async create(id = newId(), data = {}) {
    // await 하지 않음: 오프라인이어도 즉시 로컬 캐시에 반영되고 나중에 서버로 전송됨
    this.fs.setDoc(this.fs.doc(this.col, id), blankNote(data)).catch(console.error);
    return id;
  }
  async update(id, patch) {
    this.fs.updateDoc(this.fs.doc(this.col, id), { ...patch, updatedAt: patch.updatedAt ?? Date.now() })
      .catch((e) => { if (e.code !== 'not-found') console.error(e); });
  }
  // 빈 메모 정리용: 메모만 치우고 지운 내용 기록·백업은 남김 (만에 하나 잘못 지워져도 되살릴 수 있게)
  async discard(id) { this.fs.deleteDoc(this.fs.doc(this.col, id)).catch(console.error); }
  // 사용자가 '영구 삭제'·'휴지통 비우기' 했을 때만
  async remove(id) {
    this.fs.deleteDoc(this.fs.doc(this.col, id)).catch(console.error);
    this.removeBackups(id); // 영구 삭제하면 백업도 삭제 (지운 내용 기록은 남김)
  }
  async listAllDeletions(max = 1000) {
    const { query, orderBy, limit, getDocs } = this.fs;
    const snap = await getDocs(query(this.deletions, orderBy('savedAt', 'desc'), limit(max)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }
  /** 버전 확인 저장 (트랜잭션): 그사이 다른 기기가 저장했으면 최신 내용과 합쳐서 저장 → 옛 내용이 새 내용을 덮어쓰지 못함.
   *  인터넷이 끊기거나 너무 느리면 실패로 끝냄 → 내용은 이 기기(pending.js)에 남아 있다가 연결되면 다시 보냄.
   *  (무조건 덮어쓰는 저장은 하지 않음: 오래된 화면의 내용이 다른 기기의 새 내용을 지울 수 있기 때문) */
  async saveNote(id, html, baseHtml, baseRev) {
    const { runTransaction, doc } = this.fs;
    const ref = doc(this.col, id);
    const tx = runTransaction(this.col.firestore, async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists()) return { missing: true };
      const cur = snap.data(); const curRev = cur.rev || 0;
      const out = curRev !== baseRev && cur.html !== baseHtml ? merge3(baseHtml, html, cur.html) : html;
      t.update(ref, { html: out, text: htmlToText(out), updatedAt: Date.now(), rev: curRev + 1 });
      return { rev: curRev + 1, html: out, merged: out !== html };
    }, { maxAttempts: 5 });
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 20_000); });
    try { return await Promise.race([tx, timeout]); }
    finally { clearTimeout(timer); tx.catch(() => {}); }
  }

  /* 백업: users/{uid}/backups/{메모id~latest|prev|guard}, 마지막 백업: users/{uid}/meta/backup */
  async getAllNotes(includeTrash = false) {
    const snap = await this.fs.getDocs(this.col);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((n) => includeTrash || !n.deletedAt);
  }
  get backups() { return this.fs.collection(this.col.parent, 'backups'); }
  async listBackups() {
    const snap = await this.fs.getDocs(this.backups);
    return snap.docs.map((d) => d.data());
  }
  putBackup(noteId, slot, data) {
    const { id, ...rest } = data; // 메모 id 는 noteId 로 저장
    void id;
    return this.fs.setDoc(this.fs.doc(this.backups, noteId + '~' + slot), { ...rest, noteId, slot });
  }
  /* 사용자 설정(모든 기기 공통): users/{uid}/meta/prefs — 예: { bullet: 'dash' } */
  async getPrefs() { return (await this.fs.getDoc(this.fs.doc(this.col.parent, 'meta', 'prefs'))).data() || {}; }
  setPrefs(p) { return this.fs.setDoc(this.fs.doc(this.col.parent, 'meta', 'prefs'), p, { merge: true }); }
  async getBackupMeta() { return (await this.fs.getDoc(this.fs.doc(this.col.parent, 'meta', 'backup'))).data() || null; }
  setBackupMeta(m) { return this.fs.setDoc(this.fs.doc(this.col.parent, 'meta', 'backup'), m, { merge: true }); }
  /* PC 백업 비밀번호: users/{uid}/meta/pcbackup = { pw, setAt, old:[예전 비밀번호] } — 같은 계정의 모든 PC 가 함께 씀 */
  async getPcBackupKey() { return (await this.fs.getDoc(this.fs.doc(this.col.parent, 'meta', 'pcbackup'))).data() || null; }
  async setPcBackupKey(pw) {
    const cur = await this.getPcBackupKey().catch(() => null);
    const old = [...new Set([...(cur?.old || []), ...(cur?.pw && cur.pw !== pw ? [cur.pw] : [])])].filter((p) => p !== pw).slice(-10);
    await this.fs.setDoc(this.fs.doc(this.col.parent, 'meta', 'pcbackup'), { pw, setAt: Date.now(), old });
  }
  removeBackups(noteId) {
    ['latest', 'prev', 'guard'].forEach((slot) => this.fs.deleteDoc(this.fs.doc(this.backups, noteId + '~' + slot)).catch(() => {}));
  }

  /* 지운 내용 기록: users/{uid}/deletions/{id} = { noteId, savedAt, items, bytes }
     사용량: users/{uid}/meta/usage = { deletionBytes } */
  get deletions() { return this.fs.collection(this.col.parent, 'deletions'); }
  get usageDoc() { return this.fs.doc(this.col.parent, 'meta', 'usage'); }
  async deleteDocs(docs) {
    for (let i = 0; i < docs.length; i += 400) {
      const batch = this.fs.writeBatch(this.col.firestore);
      docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  }
  async purgeDeletions(docs) {
    if (!docs.length) return;
    const bytes = docs.reduce((t, d) => t + (d.data().bytes || 0), 0);
    await this.deleteDocs(docs);
    await this.fs.setDoc(this.usageDoc, { deletionBytes: this.fs.increment(-bytes) }, { merge: true });
    if (this.usage != null) this.usage -= bytes;
  }
  // id 를 정해서 저장 → 같은 기록을 다시 보내도 하나만 남음 (창이 닫혀 끊긴 기록을 다음에 다시 보낼 때)
  addDeletion(rec, id) {
    const { doc, setDoc, increment } = this.fs;
    const bytes = sizeOf(rec) + 200; // 저장 공간 추정 (색인 포함 대략)
    const ref = id ? doc(this.deletions, id) : doc(this.deletions);
    const write = setDoc(ref, { ...rec, bytes });
    if (!this.counted?.has(ref.id)) {
      (this.counted ??= new Set()).add(ref.id);
      setDoc(this.usageDoc, { deletionBytes: increment(bytes) }, { merge: true }).catch(() => {});
      this.checkUsage(bytes).catch(() => {});
    }
    return write;
  }
  async checkUsage(bytes) {
    if (this.usage == null) {
      try { this.usage = (await this.fs.getDoc(this.usageDoc)).data()?.deletionBytes ?? bytes; } catch { return; }
    } else this.usage += bytes;
    if (this.usage > DELETION_CAP_BYTES) await this.trimOldest();
  }
  async trimOldest() {
    const { query, orderBy, limit, getDocs } = this.fs;
    while (this.usage > DELETION_CAP_BYTES * 0.95) { // 한도의 95% 까지 오래된 것부터 지움
      const snap = await getDocs(query(this.deletions, orderBy('savedAt', 'asc'), limit(200)));
      if (snap.empty) break;
      await this.purgeDeletions(snap.docs);
    }
  }
  async listDeletions(noteId) {
    const { query, where, getDocs } = this.fs;
    const snap = await getDocs(query(this.deletions, where('noteId', '==', noteId)));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => b.savedAt - a.savedAt);
  }
  async trash(id) { this.mark(id, { deletedAt: Date.now() }); }
  async restore(id) { this.mark(id, { deletedAt: null }); }
  mark(id, patch) { // 수정 시각은 바꾸지 않음
    this.fs.updateDoc(this.fs.doc(this.col, id), patch).catch((e) => { if (e.code !== 'not-found') console.error(e); });
  }
  async importMany(notes) {
    for (let i = 0; i < notes.length; i += 400) { // 배치당 최대 500건 제한
      const batch = this.fs.writeBatch(this.col.firestore);
      notes.slice(i, i + 400).forEach(({ id, ...n }) => batch.set(this.fs.doc(this.col, id), n));
      await batch.commit();
    }
  }
}
