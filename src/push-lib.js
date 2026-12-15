// ═══════════════════════════════════════════════════════════════════
// Helpers for the site Worker (push-worker.js). Kept apart so they can be tested in Node.
// ═══════════════════════════════════════════════════════════════════

export const FB_PID = 'stockr-app-65c0e';
export const FB_KEY = 'AIzaSyBOgX2B9euy64XMO7gBfHWvWctN74Wt2Tc';
const FS = `https://firestore.googleapis.com/v1/projects/${FB_PID}/databases/(default)/documents`;
const SITE = { Referer: 'https://elaks.ai/' };

// ── Sign in as the Worker's own Firebase user (Authentication → Users) ──
export async function signIn(env, fetchFn = fetch) {
  if (!env.WORKER_EMAIL || !env.WORKER_PASSWORD) throw new Error('WORKER_EMAIL / WORKER_PASSWORD secrets are missing');
  const r = await fetchFn(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...SITE },
    body: JSON.stringify({ email: env.WORKER_EMAIL, password: env.WORKER_PASSWORD, returnSecureToken: true }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.idToken) throw new Error('Worker sign-in failed: ' + (d?.error?.message || r.status));
  return d.idToken;
}

// ── Firestore, the app's {fields:{d:{stringValue: JSON}}} convention, with the Worker's token ──
export function db(token, fetchFn = fetch) {
  const h = { Authorization: `Bearer ${token}`, ...SITE };
  const decode = (doc) => {
    const raw = doc?.fields?.d?.stringValue;
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
  };
  return {
    async read(path) {
      const r = await fetchFn(`${FS}/${path}?key=${FB_KEY}`, { headers: h });
      if (!r.ok) return null;
      return decode(await r.json());
    },
    async write(path, obj) {
      const r = await fetchFn(`${FS}/${path}?key=${FB_KEY}`, {
        method: 'PATCH',
        headers: { ...h, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { d: { stringValue: JSON.stringify(obj) } } }),
      });
      return r.ok;
    },
    async list(collection) {
      const out = [];
      let page = '';
      for (let i = 0; i < 20; i++) {
        const r = await fetchFn(`${FS}/${collection}?key=${FB_KEY}&pageSize=100${page ? '&pageToken=' + encodeURIComponent(page) : ''}`, { headers: h });
        if (!r.ok) break;
        const d = await r.json();
        for (const doc of d.documents || []) out.push({ id: doc.name.split('/').pop(), data: decode(doc) });
        page = d.nextPageToken || '';
        if (!page) break;
      }
      return out;
    },
  };
}

// ── Trading bot: is it quiet when it should be running? ──
export const BOT_SILENT_MS = 15 * 60e3;   // running, but no heartbeat for 15 min
export const BOT_LATE_MS = 30 * 60e3;     // should have started 30 min ago

export function botOffline(status, now) {
  if (!status || !status.ts) return null;
  if (status.state === 'running') {
    const last = status.heartbeat || status.ts;
    return now - last > BOT_SILENT_MS ? { since: last, kind: 'silent' } : null;
  }
  if (status.state === 'stopped' && status.next_start && now - status.next_start > BOT_LATE_MS) {
    return { since: status.next_start, kind: 'not_started' };
  }
  return null;
}

export function offlineMessage(off, now) {
  const mins = Math.max(1, Math.round((now - off.since) / 60e3));
  const ago = mins < 90 ? `${mins} min` : `${Math.round(mins / 60)} h`;
  if (off.kind === 'silent') {
    return { title: '🤖 Trading bot is offline', tag: 'elaks-bot-off', url: '/?tab=bt',
      body: `No sign of life for ${ago}. The bot window may be closed or the PC asleep. Open positions keep their stop orders at Trading 212.` };
  }
  return { title: '🤖 Trading bot didn\'t start', tag: 'elaks-bot-off', url: '/?tab=bt',
    body: `It should have started ${ago} ago. Check that the PC is on and awake. Open positions keep their stop orders at Trading 212.` };
}

// New bot messages since the last one pushed. The first time, only the last 30 minutes count,
// so turning alerts on never replays old news.
export function newBotMessages(outbox, lastSent, now) {
  const items = (outbox?.items || []).filter((i) => i && typeof i.id === 'number');
  const fresh = lastSent == null
    ? items.filter((i) => now - (i.ts || i.id) < 30 * 60e3)
    : items.filter((i) => i.id > lastSent);
  return fresh.sort((a, b) => a.id - b.id);
}

// ── Web Push message encryption, RFC 8291 (aes128gcm), with Web Crypto ──
const te = new TextEncoder();
export const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = (s) => {
  const p = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(p + '='.repeat((4 - (p.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

export async function encryptPayload(subKeys, plaintext, testing = {}) {
  const uaPublic = unb64u(subKeys.p256dh);          // the browser's public key (65 bytes)
  const authSecret = unb64u(subKeys.auth);          // 16 bytes
  const local = testing.keyPair || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(te.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = testing.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const record = concat(typeof plaintext === 'string' ? te.encode(plaintext) : plaintext, new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, record));
  const header = new Uint8Array(21 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, ct);
}

// Keep a push under the ~4 KB limit push services accept.
export function pushText(msg) {
  const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
  return JSON.stringify({ title: clip(msg.title, 90), body: clip(msg.body, 900), tag: msg.tag || 'elaks-alert', url: msg.url || '/' });
}

// ── VAPID ──
export async function vapidJwt(audience, privateJwk, subject) {
  const jwk = typeof privateJwk === 'string' ? JSON.parse(privateJwk) : privateJwk;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u(te.encode(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64u(sig)}`;
}
