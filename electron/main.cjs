// Windows 데스크톱 앱 (Electron)
//  - 노트 목록 창 1개 + 메모마다 별도 창 (바탕화면에 붙여두는 스티커 메모)
//  - 창 위치/크기 기억, 다음 실행 때 열려 있던 메모 복원
//  - 트레이 아이콘, Windows 시작 시 자동 실행, 전역 단축키 Ctrl+Alt+N
const { app, BrowserWindow, ipcMain, protocol, net, Tray, Menu, screen, globalShortcut, shell, nativeImage, dialog, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const crypto = require('crypto');

const DEV_URL = process.env.VITE_DEV_SERVER_URL;
const DIST = path.join(__dirname, '..', 'dist');
const START_HIDDEN = process.argv.includes('--hidden');

// app:// 프로토콜: IndexedDB(오프라인 캐시, 로그인 유지)가 동작하는 안전한 출처로 앱을 제공
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

if (!app.requestSingleInstanceLock()) { app.quit(); }
app.setAppUserModelId('app.stickynote.sync');

// 예상 못 한 오류가 나도 오류 창을 띄우지 않음 (PC 를 끌 때 오류 창이 종료를 막지 않도록) → 파일에만 기록
function logError(kind, e) {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'error.log'), `[${new Date().toISOString()}] ${kind}: ${e?.stack || e}\n`); } catch {}
}
process.on('uncaughtException', (e) => logError('uncaughtException', e));
process.on('unhandledRejection', (e) => logError('unhandledRejection', e));

/* ───────── 상태 저장 (창 위치, 열린 메모, 설정) ───────── */
const STATE_FILE = () => path.join(app.getPath('userData'), 'window-state.json');
let state = { list: { bounds: null }, notes: {}, settings: { alwaysOnTop: false, launchAtStartup: true } };
function loadState() {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')) }; } catch {}
}
let saveTimer;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(STATE_FILE(), JSON.stringify(state, null, 1)); } catch (e) { console.error(e); }
  }, 300);
}

// 화면(UI)은 배포된 웹 주소에서 불러옴 → 웹을 배포하면 Windows 앱도 다시 설치 없이 새 버전.
// 오프라인이면 서비스워커가 저장해 둔 마지막 버전, 그것도 없으면 설치 파일에 들어 있는 내장 버전을 사용.
const REMOTE_URL = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'remote.json'), 'utf8')).url || null; } catch { return null; }
})();
const BUNDLED_URL = 'app://local/index.html';
let useBundled = !REMOTE_URL;
const baseUrl = () => DEV_URL || (useBundled ? BUNDLED_URL : REMOTE_URL);
const pageUrl = (hash = '') => baseUrl() + (hash ? '#' + hash : '');
const isAppUrl = (url) => url.startsWith('app://') || (DEV_URL && url.startsWith(DEV_URL)) || (REMOTE_URL && url.startsWith(new URL(REMOTE_URL).origin + '/'));

function loadPage(win, hash) {
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    // (여러 창이 동시에 실패해도 각 창이 모두 내장 버전으로 넘어가도록 useBundled 와 상관없이 처리)
    if (!isMainFrame || code === -3 /* 취소 */ || DEV_URL || !REMOTE_URL || !url.startsWith(REMOTE_URL)) return;
    console.warn('웹 주소를 불러오지 못해 내장 버전을 사용합니다:', code);
    useBundled = true;
    win.loadURL(pageUrl(hash));
  });
  win.loadURL(pageUrl(hash));
}

// 내장 버전으로 시작했어도 인터넷이 돌아오면 웹 버전으로 복귀
setInterval(async () => {
  if (!useBundled || !REMOTE_URL || DEV_URL) return;
  try {
    const r = await net.fetch(REMOTE_URL, { cache: 'no-store' });
    if (!r.ok) return;
    useBundled = false;
    const reopen = (w, hash) => w && !w.isDestroyed() && w.loadURL(pageUrl(hash));
    reopen(listWin, '');
    for (const [id, w] of noteWins) reopen(w, 'note=' + id);
  } catch {}
}, 5 * 60 * 1000);

function visibleBounds(b) {
  // 모니터 구성이 바뀌어 화면 밖으로 나간 창은 안쪽으로
  if (!b) return null;
  const d = screen.getDisplayMatching(b).workArea;
  const inside = b.x < d.x + d.width - 40 && b.x + b.width > d.x + 40 && b.y >= d.y - 10 && b.y < d.y + d.height - 40;
  return inside ? b : { ...b, x: d.x + 60, y: d.y + 60 };
}

const baseWebPrefs = {
  preload: path.join(__dirname, 'preload.cjs'),
  contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
};

function trackBounds(win, onChange) {
  // 최대화 상태의 크기는 기억하지 않음 (다시 열 때 원래 크기로)
  const save = () => { if (!win.isDestroyed() && !win.isMinimized() && !win.isMaximized()) { onChange(win.getBounds()); saveState(); } };
  win.on('maximize', () => win.webContents.send('window:maximized', true));
  win.on('focus', () => win.webContents.send('window:focus', true));
  win.on('blur', () => win.webContents.send('window:focus', false));
  win.on('unmaximize', () => win.webContents.send('window:maximized', false));
  win.on('moved', save); win.on('resized', save); win.on('move', save); win.on('resize', save);
}

function guardNavigation(win) {
  // 메모 안의 링크는 기본 브라우저로 열기
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (!isAppUrl(url)) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
}

/* ───────── 노트 목록 창 ───────── */
let listWin = null;
function openList(hash = '') {
  if (listWin && !listWin.isDestroyed()) { if (listWin.isMinimized()) listWin.restore(); listWin.show(); listWin.focus(); if (!state.list.open) { state.list.open = true; saveState(); } return listWin; }
  const b = visibleBounds(state.list.bounds) || (() => {
    const wa = screen.getPrimaryDisplay().workArea;
    return { width: 360, height: 620, x: wa.x + wa.width - 400, y: wa.y + 60 };
  })();
  listWin = new BrowserWindow({
    ...b, minWidth: 300, minHeight: 360, frame: false, show: false, title: '스티커 메모',
    backgroundColor: '#ffffff', icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: baseWebPrefs,
  });
  guardNavigation(listWin);
  loadPage(listWin, hash);
  listWin.once('ready-to-show', () => listWin.show());
  trackBounds(listWin, (bounds) => (state.list.bounds = bounds));
  watchSessionEnd(listWin);
  state.list.open = true; saveState();
  listWin.on('closed', () => {
    listWin = null;
    if (!quitting) { state.list.open = false; state.lastClosed = { type: 'list' }; saveState(); } // 사용자가 ✕로 닫음
  });
  return listWin;
}

/* ───────── 메모 창 ───────── */
const noteWins = new Map();
let quitting = false, sessionEnding = false;

function openNote(id, { isNew = false, near = null, focus = true } = {}) {
  const existing = noteWins.get(id);
  if (existing && !existing.isDestroyed()) { if (existing.isMinimized()) existing.restore(); existing.show(); existing.focus(); return existing; }

  const saved = state.notes[id]?.bounds;
  let b = visibleBounds(saved);
  if (!b) {
    const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const base = near && !near.isDestroyed() ? near.getBounds() : { x: wa.x + 80, y: wa.y + 80, width: 0 };
    b = { width: 320, height: 320, x: Math.min(base.x + 30, wa.x + wa.width - 340), y: Math.min(base.y + 30, wa.y + wa.height - 340) };
  }
  const win = new BrowserWindow({
    ...b, minWidth: 220, minHeight: 160, frame: false, show: false, title: '메모',
    alwaysOnTop: !!state.settings.alwaysOnTop, backgroundColor: '#FFF7D1',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: baseWebPrefs,
  });
  guardNavigation(win);
  loadPage(win, 'note=' + id + (isNew ? '&new=1' : ''));
  win.once('ready-to-show', () => (focus ? win.show() : win.showInactive()));
  noteWins.set(id, win);
  state.notes[id] = { ...(state.notes[id] || {}), open: true, bounds: b };
  saveState();
  trackBounds(win, (bounds) => (state.notes[id] = { ...(state.notes[id] || {}), bounds }));
  watchSessionEnd(win);
  win.on('closed', () => {
    noteWins.delete(id);
    if (quitting) return; // 앱 종료 중(트레이 종료, PC 끄기)이면 '열림' 상태 유지 → 다음 실행 때 다시 띄움
    if (win.noteMissing) { // 다른 기기에서 지워진 메모 → 기억에서 빼고, 남은 창이 없으면 목록 창
      delete state.notes[id];
      if (state.lastClosed?.id === id) state.lastClosed = null;
      saveState();
      if (!visibleWindows().length) openList();
      return;
    }
    if (state.notes[id]) { state.notes[id].open = false; state.lastClosed = { type: 'note', id }; saveState(); }
  });
  return win;
}

/* ───────── IPC ───────── */
ipcMain.on('note:new', (e) => openNote(crypto.randomUUID().replace(/-/g, ''), { isNew: true, near: BrowserWindow.fromWebContents(e.sender) }));
ipcMain.on('note:open', (_e, id) => openNote(String(id)));
ipcMain.on('note:deleted', (_e, id) => {
  const w = noteWins.get(id); if (w && !w.isDestroyed()) w.close();
  delete state.notes[id]; saveState();
});
ipcMain.on('list:open', (_e, what) => {
  if (what !== 'settings') return openList();
  // 메모 창의 설정 버튼: 목록 창을 앞으로 가져와 설정을 엶 (새로 만든 창이면 주소로 전달)
  // 목록 창이 원래 안 보이던 경우에만, 설정을 닫으면(✕) 목록 창도 같이 사라지게
  if (listWin && !listWin.isDestroyed()) {
    const wasShown = listWin.isVisible() && !listWin.isMinimized();
    openList(); listWin.webContents.send('list:settings', { closeAfter: !wasShown });
  } else openList('settings=1');
});
// 메모 창에서 연 설정을 닫음 → 목록 창을 숨김 (다음에 앱을 켤 때 목록이 다시 뜨지 않도록)
ipcMain.on('list:hide', () => {
  if (!listWin || listWin.isDestroyed()) return;
  listWin.hide(); state.list.open = false; saveState();
});
ipcMain.on('window:close', (e) => {
  BrowserWindow.fromWebContents(e.sender)?.close();
});
ipcMain.on('window:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
ipcMain.on('window:toggleMaximize', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w) (w.isMaximized() ? w.unmaximize() : w.maximize());
});
ipcMain.handle('window:isMaximized', (e) => !!BrowserWindow.fromWebContents(e.sender)?.isMaximized());
ipcMain.on('note:missing', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w) { w.noteMissing = true; w.close(); }
});
ipcMain.on('notes:closeAll', () => { for (const w of noteWins.values()) if (!w.isDestroyed()) w.close(); });
ipcMain.handle('settings:get', () => ({ ...state.settings, launchAtStartup: app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin }));
ipcMain.handle('settings:set', (_e, key, value) => {
  if (!['alwaysOnTop', 'launchAtStartup'].includes(key)) return;
  state.settings[key] = !!value; saveState();
  if (key === 'alwaysOnTop') for (const w of noteWins.values()) if (!w.isDestroyed()) w.setAlwaysOnTop(!!value);
  if (key === 'launchAtStartup') applyLoginItem();
});
function applyLoginItem() {
  if (!app.isPackaged) return; // 개발 중에는 등록하지 않음
  app.setLoginItemSettings({ openAtLogin: !!state.settings.launchAtStartup, args: ['--hidden'] });
}

/* ───────── 트레이 ───────── */
let tray = null;
function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'tray.png'));
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('스티커 메모');
  const showAll = () => { let any = false; for (const w of noteWins.values()) if (!w.isDestroyed()) { if (w.isMinimized()) w.restore(); w.show(); any = true; } if (!any) openList(); };
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '새 메모', accelerator: 'Ctrl+Alt+N', click: () => openNote(crypto.randomUUID().replace(/-/g, ''), { isNew: true }) },
    { label: '노트 목록', click: () => openList() },
    { label: '모든 메모 앞으로 가져오기', click: showAll },
    { type: 'separator' },
    { label: `업데이트 확인 (현재 v${app.getVersion()})`, click: manualCheck },
    { type: 'separator' },
    { label: '종료', click: () => quitFromTray() },
  ]));
  tray.on('click', () => openList());
}

/* ───────── 시작 ───────── */
const visibleWindows = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible());
// ✕로 창을 다 닫은 뒤 다시 켜면: 마지막으로 닫은 창 하나만 (메모 또는 목록)
function openLastClosed() {
  const last = state.lastClosed;
  if (last?.type === 'note' && state.notes[last.id]) return openNote(last.id);
  return openList();
}
// 이미 트레이에서 실행 중일 때 아이콘을 다시 누른 경우
app.on('second-instance', () => (visibleWindows().length ? openList() : openLastClosed()));
app.on('before-quit', () => { quitting = true; });
// Windows 를 끄거나 로그아웃할 때도 '종료 중'으로 처리 → 열려 있던 메모를 그대로 기억
function watchSessionEnd(win) {
  win.on('query-session-end', () => { quitting = true; sessionEnding = true; flushState(); });
  win.on('session-end', () => { quitting = true; sessionEnding = true; flushState(); });
}
function flushState() { clearTimeout(saveTimer); try { fs.writeFileSync(STATE_FILE(), JSON.stringify(state, null, 1)); } catch {} }
app.on('window-all-closed', () => { /* 트레이에 계속 상주 (종료는 트레이 메뉴에서) */ });

app.whenReady().then(() => {
  protocol.handle('app', (req) => {
    const { pathname } = new URL(req.url);
    const file = path.normalize(path.join(DIST, decodeURIComponent(pathname)));
    if (!file.startsWith(DIST)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(fs.existsSync(file) ? file : path.join(DIST, 'index.html')).toString());
  });
  Menu.setApplicationMenu(null);
  loadState();
  if (state.settings.launchAtStartup === undefined) state.settings.launchAtStartup = true;
  applyLoginItem();
  createTray();
  setupUpdater();
  setTimeout(maybeAutoBackup, 60 * 1000);           // 켜고 1분 뒤 확인
  setInterval(maybeAutoBackup, 2 * 60 * 1000);      // 그 뒤 2분마다 확인 (9시·15시가 지났는데 아직이면 백업)
  globalShortcut.register('CommandOrControl+Alt+N', () => openNote(crypto.randomUUID().replace(/-/g, ''), { isNew: true }));

  const toRestore = Object.entries(state.notes).filter(([, n]) => n.open).map(([id]) => id);
  toRestore.forEach((id) => openNote(id, { focus: false }));
  // Windows 로그인 시 자동 실행(--hidden)이면 메모만 복원하고 목록은 띄우지 않음 (트레이에 상주)
  // 마지막 상태 그대로: 목록 창은 꺼질 때 열려 있었을 때만 (열린 게 하나도 없었으면 목록 창)
  if (toRestore.length) {
    // 종료 직전 상태 그대로 (목록 창은 그때 열려 있었을 때만)
    if (!START_HIDDEN && state.list.open !== false) openList();
  } else if (state.lastClosed?.type === 'note' || !START_HIDDEN) {
    openLastClosed(); // ✕로 하나씩 닫고 꺼졌던 경우 → 마지막으로 닫은 창 하나
  }
});
app.on('will-quit', () => globalShortcut.unregisterAll());

async function manualCheck() {
  if (!updater) return dialog.showMessageBox({ type: 'info', title: '스티커 메모', message: '설치된 앱에서만 업데이트를 확인할 수 있습니다.' });
  asked = false;
  let err = null;
  const r = await updater.checkForUpdates().catch((e) => { err = e; return null; });
  if (err) dialog.showMessageBox({ type: 'warning', title: '스티커 메모', message: '업데이트를 확인하지 못했습니다. 인터넷 연결을 확인해 주세요.', detail: String(err?.message || err).slice(0, 300) });
  else if (!r?.isUpdateAvailable) dialog.showMessageBox({ type: 'info', title: '스티커 메모', message: `최신 버전입니다 (v${app.getVersion()}).` });
}
/* ───────── PC 백업 (암호화 파일) ─────────
   - 매일 오전 9시·오후 3시 자동 (그때 PC 가 꺼져 있었으면 켠 뒤 바로): 보이지 않는 창이 메모를 모아 비밀번호로 암호화해서 폴더에 저장
   - 백업 비밀번호는 이 PC 의 Windows 계정으로 잠가서 보관 (safeStorage) → 자동 백업이 비밀번호를 다시 묻지 않음
   - 폴더의 백업 파일은 최근 30개만 남김 */
const LB_KEEP = 30;
/** 가장 최근에 지난 백업 시각 (매일 오전 9시·오후 3시, PC 시계 기준). 그 뒤로 백업한 적이 없으면 지금 백업할 차례 */
function lastSlot(now = Date.now()) {
  const d = new Date(now);
  for (let back = 0; back < 3; back++) {
    for (const hr of [15, 9]) {
      const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back, hr).getTime();
      if (t <= now) return t;
    }
  }
  return 0;
}
const lbDefaults = () => ({ enabled: true, folder: path.join(app.getPath('documents'), '스티커메모 백업'), lastAt: 0, lastError: '' });
// 같은 객체를 계속 쓰도록 (새 객체로 바꾸면 다른 곳에서 고친 값이 사라짐)
const lb = () => (state.localBackup = Object.assign(state.localBackup || {}, { ...lbDefaults(), ...(state.localBackup || {}) }));
const pwFile = () => path.join(app.getPath('userData'), 'backup-password.bin');
function getBackupPassword() {
  try { return safeStorage.decryptString(fs.readFileSync(pwFile())); } catch { return null; }
}
function backupFiles() {
  try {
    return fs.readdirSync(lb().folder).filter((f) => /^sticky-note-.*\.stbak$/.test(f))
      .map((f) => ({ name: f, ...(() => { const st = fs.statSync(path.join(lb().folder, f)); return { size: st.size, at: st.mtimeMs }; })() }))
      .sort((a, b) => b.at - a.at);
  } catch { return []; }
}
let backupWin = null;
function runBackupWindow() {
  if (backupWin && !backupWin.isDestroyed()) return;
  backupWin = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: baseWebPrefs });
  loadPage(backupWin, 'backup=1');
  const kill = setTimeout(() => { if (backupWin && !backupWin.isDestroyed()) backupWin.destroy(); }, 3 * 60 * 1000);
  backupWin.on('closed', () => { clearTimeout(kill); backupWin = null; });
}
function maybeAutoBackup() {
  const c = lb();
  if (!c.enabled || (c.lastAt || 0) >= lastSlot()) return;
  // 실패(인터넷 끊김 등)했으면 20분 뒤 다시, 비밀번호가 이 PC 에 없으면 6시간 뒤 다시
  const wait = getBackupPassword() ? 20 * 60 * 1000 : 6 * 60 * 60 * 1000;
  if ((c.lastTryAt || 0) >= lastSlot() && Date.now() - c.lastTryAt < wait) return; // 이번 차례에 이미 시도함
  c.lastTryAt = Date.now(); saveState();
  runBackupWindow();
}
ipcMain.handle('lbackup:get', () => ({ ...lb(), hasPassword: !!getBackupPassword(), files: backupFiles().length, safeStorage: safeStorage.isEncryptionAvailable() }));
ipcMain.handle('lbackup:set', (_e, key, value) => { if (key === 'enabled') { lb().enabled = !!value; saveState(); } });
ipcMain.handle('lbackup:chooseFolder', async (e) => {
  const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), { title: '백업 파일을 저장할 폴더', defaultPath: lb().folder, properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  lb().folder = r.filePaths[0]; saveState(); return lb().folder;
});
ipcMain.handle('lbackup:setPassword', (_e, pw) => {
  if (typeof pw !== 'string' || pw.length < 6) return false;
  if (!safeStorage.isEncryptionAvailable()) throw new Error('이 PC에서는 비밀번호를 안전하게 보관할 수 없습니다');
  fs.writeFileSync(pwFile(), safeStorage.encryptString(pw)); return true;
});
ipcMain.handle('lbackup:getPassword', () => getBackupPassword());
ipcMain.handle('lbackup:write', (_e, content, count) => {
  const c = lb();
  try {
    fs.mkdirSync(c.folder, { recursive: true });
    const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
    const name = `sticky-note-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.stbak`;
    fs.writeFileSync(path.join(c.folder, name), content);
    backupFiles().slice(LB_KEEP).forEach((f) => { try { fs.unlinkSync(path.join(c.folder, f.name)); } catch {} }); // 최근 30개만
    c.lastAt = Date.now(); c.lastCount = count; c.lastError = ''; saveState();
    return { ok: true, name };
  } catch (err) { c.lastError = err.message; saveState(); return { ok: false, error: err.message }; }
});
ipcMain.handle('lbackup:fail', (_e, msg) => { lb().lastError = String(msg || ''); saveState(); });
ipcMain.handle('lbackup:runNow', () => { runBackupWindow(); return true; });
ipcMain.handle('lbackup:openFolder', () => { fs.mkdirSync(lb().folder, { recursive: true }); return shell.openPath(lb().folder); });
ipcMain.handle('lbackup:list', () => backupFiles());
ipcMain.handle('lbackup:read', (_e, name) => {
  if (!/^sticky-note-[\w-]+\.stbak$/.test(name)) throw new Error('잘못된 파일 이름');
  return fs.readFileSync(path.join(lb().folder, name), 'utf8');
});

/* ───────── 자동 업데이트 (GitHub 릴리스) ─────────
   켤 때와 6시간마다 새 버전 확인 → 있으면 물어봄 → [업데이트] 누르면 내려받아 설치 후 다시 켜짐
   (열려 있던 메모는 종료 직전 상태 그대로 다시 열림). [나중에] 누르면 조용히 받아 두었다가 다음 종료 때 설치 */
let updater = null, asked = false, installNow = false, readyToInstall = false;
// 트레이 [종료]: 내려받아 둔 업데이트가 있으면 이때 설치 (PC 를 끌 때는 설치하지 않음 → 설치 창이 종료를 막지 않도록)
function quitFromTray() {
  quitting = true; flushState();
  if (updater && readyToInstall && !sessionEnding) { setImmediate(() => updater.quitAndInstall(true, false)); return; }
  app.quit();
}
function setupUpdater() {
  if (!app.isPackaged) return;
  try { ({ autoUpdater: updater } = require('electron-updater')); } catch (e) { console.error(e); return; }
  updater.autoDownload = false;
  // PC 를 끄면서 앱이 닫힐 때 설치 프로그램이 돌면, 그 창이 Windows 종료를 막거나 오류를 띄울 수 있음 → 끔
  updater.autoInstallOnAppQuit = false;
  const allWins = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  updater.on('update-available', async (info) => {
    if (asked) return;
    asked = true;
    // 메모 창들 뒤에 숨지 않게 맨 앞에 띄움
    const parent = allWins().find((w) => w.isVisible()) || null;
    const wasTop = parent?.isAlwaysOnTop();
    if (parent) { parent.setAlwaysOnTop(true, 'screen-saver'); parent.focus(); } else app.focus?.({ steal: true });
    const opts = {
      type: 'info', title: '스티커 메모 업데이트', buttons: ['업데이트', '나중에'], defaultId: 0, cancelId: 1, noLink: true,
      message: `새 버전(${info.version})이 있습니다. 지금 업데이트할까요?`,
      detail: '내려받은 뒤 자동으로 설치하고 다시 켜집니다. 열려 있던 메모는 그대로 다시 열립니다.\n[나중에]를 누르면 트레이에서 [종료]할 때 설치되고, 그 전에 PC 를 끄면 다음에 켤 때 다시 물어봅니다.',
    };
    const { response } = await (parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts));
    if (parent && !parent.isDestroyed()) parent.setAlwaysOnTop(!!wasTop);
    installNow = response === 0;
    updater.downloadUpdate().catch((e) => console.error(e));
  });
  updater.on('download-progress', (p) => {
    if (!installNow) return;
    tray?.setToolTip(`스티커 메모 — 업데이트 내려받는 중 ${Math.round(p.percent)}%`);
    allWins().forEach((w) => w.setProgressBar(p.percent / 100));
  });
  updater.on('update-downloaded', () => {
    allWins().forEach((w) => w.setProgressBar(-1));
    readyToInstall = true;
    if (!installNow) { tray?.setToolTip('스티커 메모 — 트레이에서 [종료]하거나 다음에 켤 때 업데이트가 설치됩니다'); return; }
    quitting = true; flushState(); // 열려 있던 창 기억
    setImmediate(() => updater.quitAndInstall(true, true));
  });
  updater.on('error', (e) => { console.error('업데이트 오류', e?.message); allWins().forEach((w) => w.setProgressBar(-1)); tray?.setToolTip('스티커 메모'); });
  const check = () => updater.checkForUpdates().catch(() => {});
  setTimeout(check, 5000);
  setInterval(check, 30 * 60 * 1000); // 30분마다
  // 트레이에 남아 있는 상태에서 아이콘을 다시 눌러 켤 때도 확인 ([나중에]를 눌렀어도 다시 물어봄)
  app.on('second-instance', () => { if (!installNow) { asked = false; check(); } });
}
