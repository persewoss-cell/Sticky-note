// 백업 파일 암호화: 비밀번호 → PBKDF2(SHA-256, 31만 번) → AES-256-GCM
// 비밀번호만 알면 어느 기기에서든 복원 가능, 비밀번호를 모르면 아무도 열 수 없음
const te = new TextEncoder(), td = new TextDecoder();
const ITER = 310_000;

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64) {
  const s = atob(b64); const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** 객체 → 암호화된 백업 파일 내용(문자열) */
export async function encryptBackup(obj, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, ITER);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj))));
  return JSON.stringify({ app: 'sticky-note-backup', v: 1, enc: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', iter: ITER,
    salt: toB64(salt), iv: toB64(iv), createdAt: Date.now(), data: toB64(data) });
}

export const isEncryptedBackup = (o) => o?.app === 'sticky-note-backup' && o.enc === 'AES-256-GCM';

/** 암호화된 백업 → 객체 (비밀번호가 틀리면 '비밀번호가 틀렸습니다' 오류) */
export async function decryptBackup(fileObj, password) {
  const key = await deriveKey(password, fromB64(fileObj.salt), fileObj.iter || ITER);
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(fileObj.iv) }, key, fromB64(fileObj.data));
    return JSON.parse(td.decode(plain));
  } catch { throw new Error('비밀번호가 틀렸거나 파일이 손상되었습니다'); }
}
