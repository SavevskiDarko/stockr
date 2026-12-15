// ═══════════════════════════════════════════════════════════════════
// ElaksInsights site Worker — static assets + push-notification cron
// - fetch: passes every request through to the static assets (the app)
// - scheduled (*/10 min): during US market hours, checks manual price alerts,
//   big watchlist moves (±5% / ±10%), the trading bot's messages and whether
//   the bot is still running, then sends encrypted web push.
// Secrets required (Worker → Settings → Variables and Secrets):
//   VAPID_PRIVATE_JWK              the private JWK JSON (provided separately)
//   WORKER_EMAIL, WORKER_PASSWORD  this Worker's own Firebase login (since v1.17). The
//                                  database rules let it read only what alerts need.
// Optional: VAPID_SUBJECT          a contact for push services (defaults to the site address)
// ═══════════════════════════════════════════════════════════════════
import { botOffline, db, encryptPayload, newBotMessages, offlineMessage, pushText, signIn, vapidJwt } from './push-lib.js';

const VAPID_PUBLIC = 'BBNxXzgIrc3nd5X76uEz8AfLd6k_kdjh1y6YV3oX-hPJ_22MKyZdhwIyjRLOvqSJudU05gk1oF9ImKEWo5iAFQk';
const VAPID_SUB_DEFAULT = 'https://elaks.ai';

export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAlertCheck(env).catch(e => console.log('cron error:', e.message)));
  },
};

// ── Quotes (Yahoo, no key needed server-side) ──
async function quote(t) {
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?interval=1d&range=1d`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) return null;
    const d = await r.json();
    const m = d?.chart?.result?.[0]?.meta;
    if (!m?.regularMarketPrice) return null;
    const c = m.regularMarketPrice, pc = m.chartPreviousClose || m.previousClose;
    return { c, dp: pc ? (c / pc - 1) * 100 : 0 };
  } catch { return null; }
}

// ── The cron job ──
async function runAlertCheck(env) {
  // Guard: US market hours-ish, Mon–Fri 13:00–21:30 UTC (the bot's evening summary included)
  const now = new Date(env.__NOW || Date.now());
  const day = now.getUTCDay(), hr = now.getUTCHours(), min = now.getUTCMinutes();
  if (day === 0 || day === 6) return;
  if (hr < 13 || hr > 21 || (hr === 21 && min > 30)) return;

  const store = db(await signIn(env));
  const users = await store.list('stockr_push_subs');
  if (!users.length) return;
  const dateKey = now.toISOString().split('T')[0];
  const fired = (await store.read('stockr_push/fired')) || {};
  if (fired._date !== dateKey) { for (const k of Object.keys(fired)) delete fired[k]; fired._date = dateKey; }
  const bot = (await store.read('stockr_push/bot')) || {};
  bot.last = bot.last || {}; bot.off = bot.off || {};
  let firedChanged = false, botChanged = false;
  const jwtCache = {};

  for (const { id: key, data: u } of users) {
    if (!u?.subs?.length) continue;
    const base = `stockr_users/${key}/data`;
    const notes = [];

    // tolerant extraction of stored shapes
    const alertsDoc = await store.read(`${base}/alerts`);
    const watchDoc  = await store.read(`${base}/watch`);
    const alerts = Array.isArray(alertsDoc) ? alertsDoc : (alertsDoc?.alerts || alertsDoc?.priceAlerts || []);
    const watch  = (Array.isArray(watchDoc) ? watchDoc : (watchDoc?.watch || watchDoc?.items || []))
                   .map(w => (typeof w === 'string' ? w : w?.ticker)).filter(Boolean);
    const tickers = [...new Set([...alerts.map(a => a.ticker), ...watch])];
    const quotes = {};
    for (const t of tickers.slice(0, 30)) quotes[t] = await quote(t);

    const priceMsgs = [];
    // 1) manual price alerts (fire once per level per day)
    for (const a of alerts) {
      const q = quotes[a.ticker]; if (!q) continue;
      const hit = a.direction === 'below' ? q.c <= a.targetPrice : q.c >= a.targetPrice;
      const k = `m:${key}:${a.ticker}:${a.direction}:${a.targetPrice}`;
      if (hit && !fired[k]) {
        fired[k] = 1; firedChanged = true;
        priceMsgs.push({ title: `🎯 ${a.ticker} alert`, body: `${a.ticker} is $${q.c.toFixed(2)} — crossed your ${a.direction || 'above'} $${a.targetPrice} alert.` });
      }
    }
    // 2) automatic big-move alerts for watchlist (±5% then ±10%, each once per day)
    if (u.moveAlerts !== false) {
      for (const t of watch) {
        const q = quotes[t]; if (!q) continue;
        for (const lvl of [10, 5]) { // check 10 first so a huge move sends the bigger headline
          const k = `v:${key}:${t}:${lvl}`;
          if (Math.abs(q.dp) >= lvl && !fired[k]) {
            fired[k] = 1; firedChanged = true;
            priceMsgs.push({ title: `${q.dp >= 0 ? '🚀' : '📉'} ${t} ${q.dp >= 0 ? '+' : ''}${q.dp.toFixed(1)}% today`, body: `${t} moved ${q.dp >= 0 ? 'up' : 'down'} more than ${lvl}% — now $${q.c.toFixed(2)}.` });
            break; // one move-notification per ticker per run
          }
        }
      }
    }
    if (priceMsgs.length === 1) notes.push({ ...priceMsgs[0], tag: 'elaks-price-alert' });
    else if (priceMsgs.length) notes.push({ title: `📈 ${priceMsgs.length} price alerts`, body: priceMsgs.map(m => m.body).join('\n'), tag: 'elaks-price-alert' });

    // 3) the trading bot: its own messages, and a warning when it goes quiet
    if (u.botAlerts !== false) {
      const status = await store.read(`stockr_users/${key}/bot/status`);
      if (status) {
        const outbox = await store.read(`stockr_users/${key}/bot/outbox`);
        const fresh = newBotMessages(outbox, bot.last[key], now.getTime());
        if (fresh.length) {
          bot.last[key] = fresh[fresh.length - 1].id; botChanged = true;
          const show = fresh.slice(-3);
          for (const m of show) notes.push({ title: m.title, body: m.body, tag: `elaks-bot-${m.id}`, url: '/?tab=bt' });
          if (fresh.length > show.length) notes.push({ title: `🤖 ${fresh.length - show.length} more bot messages`, body: 'Open the Bot tab to read them all.', tag: 'elaks-bot-more', url: '/?tab=bt' });
        } else if (bot.last[key] == null && outbox?.items?.length) {
          bot.last[key] = Math.max(...outbox.items.map(i => i.id || 0)); botChanged = true; // start here, no replay
        }
        const off = botOffline(status, now.getTime());
        if (off && bot.off[key] !== off.since) {
          bot.off[key] = off.since; botChanged = true;
          notes.push(offlineMessage(off, now.getTime()));
        }
      }
    }
    if (!notes.length) continue;

    const dead = [];
    for (const sub of u.subs) {
      for (const n of notes) {
        const status = await sendPush(sub, n, env, jwtCache);
        if (status === 404 || status === 410) { dead.push(sub.endpoint); break; }
      }
    }
    if (dead.length) {
      u.subs = u.subs.filter(s => !dead.includes(s.endpoint));
      await store.write(`stockr_push_subs/${key}`, u);
    }
  }

  if (firedChanged) await store.write('stockr_push/fired', fired);
  if (botChanged) await store.write('stockr_push/bot', bot);
}

// ── Web push with VAPID; the message travels encrypted inside the push (RFC 8291) ──
async function sendPush(sub, note, env, jwtCache) {
  try {
    const aud = new URL(sub.endpoint).origin;
    if (!jwtCache[aud]) jwtCache[aud] = await vapidJwt(aud, env.VAPID_PRIVATE_JWK, env.VAPID_SUBJECT || VAPID_SUB_DEFAULT);
    const headers = {
      'Authorization': `vapid t=${jwtCache[aud]}, k=${VAPID_PUBLIC}`,
      'TTL': '3600',
      'Urgency': note.tag === 'elaks-bot-off' ? 'high' : 'normal',
    };
    let body = null;
    if (sub.keys?.p256dh && sub.keys?.auth) {
      body = await encryptPayload(sub.keys, pushText(note));
      headers['Content-Encoding'] = 'aes128gcm';
      headers['Content-Type'] = 'application/octet-stream';
    } else {
      headers['Content-Length'] = '0'; // very old subscription without keys: generic notification
    }
    const r = await fetch(sub.endpoint, { method: 'POST', headers, body });
    console.log('push →', sub.endpoint.slice(0, 50), r.status);
    return r.status;
  } catch (e) { console.log('push failed:', e.message); return 0; }
}
