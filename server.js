// Rewards Mini App backend (Express API). Deploy on Vercel, DB on Neon.
// The bot itself (/start, ads) is built in Telebot Creator - this server does NOT set a webhook.
// ENV: DATABASE_URL, BOT_TOKEN, BOT_USERNAME (without @), APP_URL (https://your-app.vercel.app), ADMIN_IDS (comma separated Telegram IDs), BOT_SECRET (long random text, the same value goes in Telebot Creator), OWNER_USERNAME (optional, default abdu_your_owner)
const express = require('express'), crypto = require('crypto'), path = require('path'), { Pool } = require('pg');
const app = express();
app.use(express.json({ limit: '6mb' }));
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 });
const q = (t, p) => pool.query(t, p);
const BOT = process.env.BOT_TOKEN;
const OWNER = (process.env.OWNER_USERNAME || 'abdu_your_owner').replace(/^@/, '');
const BOT_SECRET = process.env.BOT_SECRET || '';
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const ADMINS = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const tg = (m, b) => fetch(`https://api.telegram.org/bot${BOT}/${m}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json()).catch(() => ({}));
const wrap = f => (req, res) => f(req, res).catch(e => res.status(500).json({ error: e.message }));
const fail = (res, msg, code = 400) => res.status(code).json({ error: msg });

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id BIGINT PRIMARY KEY, name TEXT, username TEXT, points INT NOT NULL DEFAULT 0, invited_by BIGINT, created_at TIMESTAMPTZ DEFAULT now());
ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_paid BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE users ALTER COLUMN ref_paid SET DEFAULT false;
CREATE TABLE IF NOT EXISTS images(id SERIAL PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ad_views(token TEXT PRIMARY KEY, user_id BIGINT, ad_id INT, started TIMESTAMPTZ DEFAULT now(), done BOOL DEFAULT false);
CREATE TABLE IF NOT EXISTS rewards(id SERIAL PRIMARY KEY, title TEXT, body TEXT, image_id INT, cost INT, active BOOL DEFAULT true);
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS min_invites INT NOT NULL DEFAULT 0;
ALTER TABLE ad_views ADD COLUMN IF NOT EXISTS confirmed BOOL NOT NULL DEFAULT false;
ALTER TABLE ad_views ADD COLUMN IF NOT EXISTS shown TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS claims(id SERIAL PRIMARY KEY, user_id BIGINT, reward_id INT, title TEXT, cost INT, status TEXT DEFAULT 'pending', created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS tasks(id SERIAL PRIMARY KEY, type TEXT, title TEXT, body TEXT, image_id INT, channel TEXT, link TEXT, points INT, active BOOL DEFAULT true);
CREATE TABLE IF NOT EXISTS task_done(user_id BIGINT, task_id INT, PRIMARY KEY(user_id, task_id));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
ALTER TABLE users ADD COLUMN IF NOT EXISTS streak INT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_checkin DATE;
CREATE TABLE IF NOT EXISTS promos(id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, points INT NOT NULL, max_uses INT NOT NULL DEFAULT 0, used INT NOT NULL DEFAULT 0, expires_at TIMESTAMPTZ, active BOOL DEFAULT true, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS promo_uses(promo_id INT, user_id BIGINT, created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(promo_id, user_id));
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS owner_id BIGINT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS slots INT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS cost_each INT;
UPDATE tasks SET active=false WHERE type<>'join' AND active;
CREATE TABLE IF NOT EXISTS required(id SERIAL PRIMARY KEY, channel TEXT UNIQUE NOT NULL, title TEXT);
CREATE TABLE IF NOT EXISTS task_open(user_id BIGINT, task_id INT, already BOOL NOT NULL, PRIMARY KEY(user_id, task_id));
CREATE TABLE IF NOT EXISTS bans(id BIGINT PRIMARY KEY, reason TEXT, created_at TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS broadcasts(id SERIAL PRIMARY KEY, text TEXT, with_button BOOL DEFAULT true, total INT DEFAULT 0, sent INT DEFAULT 0, failed INT DEFAULT 0, last_id BIGINT DEFAULT 0, status TEXT DEFAULT 'sending', created_at TIMESTAMPTZ DEFAULT now());
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS image TEXT;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS min_points INT NOT NULL DEFAULT 0;
ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS button TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS lang TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS invites INT NOT NULL DEFAULT 0;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS needs_review BOOL NOT NULL DEFAULT false;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS proof_n INT NOT NULL DEFAULT 0;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS point_log(id SERIAL PRIMARY KEY, user_id BIGINT, admin_id BIGINT, delta INT, created_at TIMESTAMPTZ DEFAULT now());`;
let ready; const init = () => ready || (ready = q(SCHEMA));
app.use((req, res, next) => init().then(() => next(), next));

const DEF = { emoji_anim: 25, ad_points: 1, ad_seconds: 5, invite_points: 5, daily_ad_limit: 100, checkin_base: 1, checkin_step: 1, checkin_max: 7, maintenance: 0, user_task_min: 500, user_task_points: 1, user_task_cost: 10, post_tasks: 1, post_promos: 1 };
const DEF_MSG = 'The app is under maintenance. Please come back soon.';
const EMOJI_DEF = { check: '6267008582294705964', ban: '6264989883241076562' };
const emojis = async () => { const r = (await q("SELECT value FROM settings WHERE key='emojis'")).rows[0]; try { return r ? JSON.parse(r.value) : EMOJI_DEF; } catch (e) { return EMOJI_DEF; } };
const banOf = async id => (await q('SELECT reason FROM bans WHERE id=$1', [id])).rows[0];
const settings = async () => { const s = { ...DEF, maintenance_msg: DEF_MSG }; (await q('SELECT * FROM settings')).rows.forEach(r => { if (r.key !== 'emojis') s[r.key] = r.key === 'maintenance_msg' ? r.value : Number(r.value); }); return s; };

process.env.BOT_USERNAME = (process.env.BOT_USERNAME || '').trim().replace(/^https?:\/\/t\.me\/|^@/, '');
// ---- Telegram initData verification ----
function verify(initData) {
  if (!initData) return null;
  const p = new URLSearchParams(initData), hash = p.get('hash'); p.delete('hash');
  const str = [...p].map(([k, v]) => k + '=' + v).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(BOT).digest();
  if (crypto.createHmac('sha256', key).update(str).digest('hex') !== hash) return null;
  return JSON.parse(p.get('user'));
}
// ---- Invite points: paid only after the friend joined the required channels AND passed the verification bot ----
const STATUS_URL = (process.env.STATUS_URL || 'https://mrabdubot.vercel.app').replace(/\/$/, '');
const asked = new Map();
async function isVerified(id) {
  if (!process.env.STATUS_KEY) return false;
  try {
    const r = await fetch(`${STATUS_URL}/api/status?id=${id}&key=${encodeURIComponent(process.env.STATUS_KEY)}`, { signal: AbortSignal.timeout(5000) });
    const j = await r.json(), st = String(j.status || '').toLowerCase();
    if (st === 'banned') return false;
    const good = j.verified === true || ['verified', 'ok', 'approved', 'active', 'allowed', 'clean'].includes(st);
    if (!good) console.log('verification status for', id, JSON.stringify(j));
    return good;
  } catch (e) { console.log('verification check failed', e.message); return false; }
}
async function settleInvite(id) {
  const u = (await q('SELECT name,invited_by FROM users WHERE id=$1 AND NOT ref_paid AND invited_by IS NOT NULL', [id])).rows[0];
  if (!u || asked.get(id) > Date.now()) return;
  asked.set(id, Date.now() + 15000);
  if ((await missingChannels(id)).length || await banOf(id) || !await isVerified(id)) return;
  const s = await settings();
  const paid = await q('UPDATE users SET ref_paid=true WHERE id=$1 AND NOT ref_paid RETURNING 1', [id]);
  if (!paid.rowCount) return;
  await q('UPDATE users SET points=points+$1 WHERE id=$2', [s.invite_points, u.invited_by]);
  await tg('sendMessage', { chat_id: u.invited_by, text: `${u.name || 'Someone'} joined and verified with your link. +${s.invite_points} points!` });
}

// Creates/updates a user. If the user is new and came from an invite link, the inviter gets points. Used by the app AND by the bot (Telebot Creator).
async function touchUser(id, name, username, ref) {
  const ins = await q("INSERT INTO users(id,name,username) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET name=COALESCE(NULLIF($2,''),users.name), username=COALESCE($3,users.username) RETURNING (xmax=0) AS fresh", [id, name || '', username || null]);
  const fresh = ins.rows[0].fresh;
  if (fresh && ref && ref !== id) {
    const inv = await q('SELECT 1 FROM users WHERE id=$1', [ref]);
    if (inv.rowCount) {
      await q('UPDATE users SET invited_by=$1 WHERE id=$2', [ref, id]);
    }
  }
  return fresh;
}
// Required channels: users (not admins) must join all of them. A passed check is remembered for 60 seconds.
const passed = new Map();
async function missingChannels(uid) {
  if (passed.get(uid) > Date.now()) return [];
  const rows = (await q('SELECT channel,title FROM required ORDER BY id')).rows;
  const miss = (await Promise.all(rows.map(async c => {
    const r = (await tg('getChatMember', { chat_id: c.channel, user_id: uid })).result;
    // if Telegram cannot check (bot removed from the channel), nobody gets locked out
    return r && (r.status === 'left' || r.status === 'kicked' || (r.status === 'restricted' && !r.is_member)) ? c : null;
  }))).filter(Boolean);
  if (!miss.length) passed.set(uid, Date.now() + 60000);
  return miss;
}
const cleanName = v => String(v || '').trim().replace(/^https?:\/\/t\.me\/|^@/, '');
// Checks a channel/group, that the bot is admin there, and saves its logo.
async function chatInfo(input, withLogo = true) {
  const name = cleanName(input);
  if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(name)) return { error: 'Enter a valid username.' };
  const ch = '@' + name, chat = (await tg('getChat', { chat_id: ch })).result;
  if (!chat || !['channel', 'supergroup', 'group'].includes(chat.type)) return { error: 'Channel or group not found.' };
  const me = (await tg('getChatMember', { chat_id: ch, user_id: Number(BOT.split(':')[0]) })).result;
  if (!me || me.status !== 'administrator') return { error: 'Make the bot an admin there first.' };
  let image = null;
  if (withLogo && chat.photo) {
    const f = (await tg('getFile', { file_id: chat.photo.small_file_id })).result;
    const r = f && await fetch(`https://api.telegram.org/file/bot${BOT}/${f.file_path}`);
    if (r && r.ok) image = (await q('INSERT INTO images(data) VALUES($1) RETURNING id', [Buffer.from(await r.arrayBuffer()).toString('base64')])).rows[0].id;
  }
  return { ch, name, title: chat.title || ch, image, link: 'https://t.me/' + name };
}
// Turns a task off and gives the owner back the points for subscribers not yet received.
async function closeTask(id, owner) {
  const t = (await q('UPDATE tasks SET active=false WHERE id=$1 AND active AND ($2::bigint IS NULL OR owner_id=$2) RETURNING owner_id,slots,cost_each', [id, owner])).rows[0];
  if (!t || !t.owner_id || !t.slots) return 0;
  const done = Number((await q('SELECT count(*) FROM task_done WHERE task_id=$1', [id])).rows[0].count);
  const back = Math.max(0, t.slots - done) * t.cost_each;
  if (back) await q('UPDATE users SET points=points+$1 WHERE id=$2', [back, t.owner_id]);
  return back;
}
// ---- Posts to the required channels, with premium emoji ----
const escH = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pe = (e, key, ch) => e[key] ? `<tg-emoji emoji-id="${e[key]}">${ch}</tg-emoji>` : ch;
const btn = (e, key, text, extra) => ({ text, ...(e[key] ? { icon_custom_emoji_id: e[key] } : {}), ...extra });
const botLink = () => `https://t.me/${process.env.BOT_USERNAME}?start=channel`;
// Sends to one chat. If Telegram refuses the premium emoji, sends again with normal emoji.
async function send(chat_id, text, keyboard) {
  const body = { chat_id, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } };
  let r = await tg('sendMessage', body);
  if (!r.ok) r = await tg('sendMessage', { ...body, text: text.replace(/<\/?tg-emoji[^>]*>/g, ''), reply_markup: { inline_keyboard: keyboard.map(row => row.map(({ icon_custom_emoji_id, ...b }) => b)) } });
  return r;
}
// Premium emoji posts: the bot first sends the post to the main admin's private chat (premium emoji work there),
// then forwards that message to the required channels.
const hasPremium = m => (m.entities || []).some(x => x.type === 'custom_emoji');
async function announce(text, keyboard) {
  const rows = (await q('SELECT channel FROM required ORDER BY id')).rows;
  const admin = ADMINS[0];
  if (!rows.length || !admin) return { posted: 0, channels: rows.length, lost: false };
  const src = await send(admin, text, keyboard);
  let posted = 0, lost = false;
  for (const c of rows) {
    let r = src.ok ? await tg('forwardMessage', { chat_id: c.channel, from_chat_id: admin, message_id: src.result.message_id }) : {};
    if (!r.ok) r = await send(c.channel, text, keyboard);
    else if (keyboard.length && !r.result.reply_markup) await tg('sendMessage', { chat_id: c.channel, text: '👇', reply_markup: { inline_keyboard: keyboard } });
    if (!r.ok) continue;
    posted++;
    if (text.includes('<tg-emoji') && !hasPremium(r.result)) lost = true;
  }
  // keep the private copy only when it is still needed for forwarding by hand
  if (src.ok && posted && !lost) await tg('deleteMessage', { chat_id: admin, message_id: src.result.message_id });
  return { posted, channels: rows.length, lost };
}
async function announceTask(title, channel, points) {
  if (!(await settings()).post_tasks) return;
  const e = await emojis();
  await announce(`${pe(e, 'tasks', '📋')} <b>New task!</b>\n\n${pe(e, 'send', '📢')} ${escH(title)} (${escH(channel)})\n${pe(e, 'star', '⭐')} Reward: <b>+${points}</b> points`,
    [[btn(e, 'play', 'Do the task', { url: botLink() })]]);
}

// ---- Language of bot messages: the app sends x-lang (en | am) and it is saved in users.lang ----
const langOf = async id => { const r = (await q('SELECT lang FROM users WHERE id=$1', [id])).rows[0]; return r && r.lang === 'am' ? 'am' : 'en'; };
const M = {
  claimWait: (l, t) => l === 'am'
    ? `ለ"${t}" ያቀረቡት የሽልማት ጥያቄ ደርሶናል። አድሚኑ ይመለከተዋል፤ ውሳኔውን እዚሁ ይላክልዎታል።\nሽልማትዎን ለመቀበል አድሚኑን ያነጋግሩ፦ @${OWNER}`
    : `Your claim for "${t}" was received. The admin will review it and you will get the decision here.\nTo get your reward, contact the admin: @${OWNER}`,
  approved: (l, t) => l === 'am'
    ? `✅ "${t}" የሽልማት ጥያቄዎ ጸድቋል!\nሽልማትዎን ለመቀበል አድሚኑን ያነጋግሩ፦ @${OWNER}`
    : `✅ Your claim for "${t}" was approved!\nTo get your reward, contact the admin: @${OWNER}`,
  rejected: (l, t, cost, why) => l === 'am'
    ? `❌ "${t}" የሽልማት ጥያቄዎ ተቀባይነት አላገኘም። ${cost} ነጥቦችዎ ተመልሰውልዎታል።${why ? '\nምክንያት፦ ' + why : ''}`
    : `❌ Your claim for "${t}" was rejected. Your ${cost} points were returned.${why ? '\nReason: ' + why : ''}`,
  points: (l, d, now) => l === 'am'
    ? (d > 0 ? `➕ አድሚኑ ${d} ነጥብ ጨምሮልዎታል።` : `➖ አድሚኑ ${-d} ነጥብ ቀንሶብዎታል።`) + `\nአዲሱ ሒሳብዎ፦ ${now} ነጥብ።`
    : (d > 0 ? `➕ The admin added ${d} points to your balance.` : `➖ The admin removed ${-d} points from your balance.`) + `\nNew balance: ${now} points.`,
  adminNew: (l, id, t, cost, who, uid, inv) => l === 'am'
    ? `🎁 <b>አዲስ የሽልማት ጥያቄ #${id}</b>\n\nሽልማት፦ <b>${t}</b> (${cost} ነጥብ)\nተጠቃሚ፦ ${who} (ID ${uid})\nግብዣዎች፦ ${inv}\n\nአድሚን → ጥያቄዎች ይክፈቱ፣ ከ1 እስከ 3 የማረጋገጫ ፎቶዎች ያክሉ፣ ከዚያ ያጽድቁ ወይም ውድቅ ያድርጉ።`
    : `🎁 <b>New reward claim #${id}</b>\n\nReward: <b>${t}</b> (${cost} pts)\nUser: ${who} (ID ${uid})\nInvites: ${inv}\n\nOpen Admin → Claims, add 1 to 3 proof photos, then approve or reject.`
};

// ---- Reward post with proof photos: bot sends it to the main admin's private chat first (premium emoji work there), then forwards it to the required channels ----
async function sendPhotos(chat, photos, caption, keyboard) {
  const form = body => {
    const f = new FormData();
    Object.entries(body).forEach(([k, v]) => f.append(k, typeof v === 'string' ? v : JSON.stringify(v)));
    photos.forEach((b, i) => f.append(photos.length === 1 ? 'photo' : 'p' + i, new Blob([Buffer.from(b, 'base64')], { type: 'image/jpeg' }), `proof${i}.jpg`));
    return f;
  };
  const call = (m, body) => fetch(`https://api.telegram.org/bot${BOT}/${m}`, { method: 'POST', body: form(body) }).then(r => r.json()).catch(() => ({}));
  const go = (cap, kb) => photos.length === 1
    ? call('sendPhoto', { chat_id: String(chat), caption: cap, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } })
    : call('sendMediaGroup', { chat_id: String(chat), media: photos.map((_, i) => ({ type: 'photo', media: 'attach://p' + i, ...(i ? {} : { caption: cap, parse_mode: 'HTML' }) })) });
  let r = await go(caption, keyboard);
  if (!r.ok) r = await go(caption.replace(/<\/?tg-emoji[^>]*>/g, ''), keyboard.map(row => row.map(({ icon_custom_emoji_id, ...b }) => b)));
  return r.ok ? (Array.isArray(r.result) ? r.result : [r.result]) : null;
}
async function announcePhotos(text, keyboard, photos) {
  const rows = (await q('SELECT channel FROM required ORDER BY id')).rows, admin = ADMINS[0];
  if (!rows.length || !admin) return { posted: 0, channels: rows.length, lost: false };
  const src = await sendPhotos(admin, photos, text, keyboard), album = photos.length > 1;
  const more = chat => keyboard.length ? tg('sendMessage', { chat_id: chat, text: '👇', reply_markup: { inline_keyboard: keyboard } }) : null;
  let posted = 0, lost = false;
  for (const c of rows) {
    let ok = false;
    if (src && album) {
      ok = !!(await tg('forwardMessages', { chat_id: c.channel, from_chat_id: admin, message_ids: src.map(m => m.message_id) })).ok;
      if (ok) await more(c.channel);
    } else if (src) {
      const r = await tg('forwardMessage', { chat_id: c.channel, from_chat_id: admin, message_id: src[0].message_id });
      ok = !!r.ok;
      if (ok && !r.result.reply_markup) await more(c.channel);
    }
    if (!ok) {
      const m = await sendPhotos(c.channel, photos, text, keyboard);
      if (m) { ok = true; if (album) await more(c.channel); if (text.includes('<tg-emoji') && !(m[0].caption_entities || []).some(x => x.type === 'custom_emoji')) lost = true; }
    }
    if (ok) posted++;
  }
  if (src && posted && !lost) for (const m of src) await tg('deleteMessage', { chat_id: admin, message_id: m.message_id });
  return { posted, channels: rows.length, lost };
}
const whoIs = u => u.username ? '@' + escH(u.username) : `<a href="tg://user?id=${u.id}">${escH(u.name || 'User')}</a>`;
async function announceClaim(c, u, photos) {
  const e = await emojis();
  const text = `${pe(e, 'gift', '🎁')} <b>Reward delivered! · ሽልማት ተሰጥቷል!</b>\n\n` +
    `${pe(e, 'user', '👤')} User · ተጠቃሚ: ${whoIs(u)}${u.username && u.name ? ' (' + escH(String(u.name).slice(0, 60)) + ')' : ''}\n` +
    `${pe(e, 'gift', '🎁')} Reward · ሽልማት: <b>${escH(String(c.title).slice(0, 150))}</b>\n` +
    `${pe(e, 'star', '⭐')} Points · ነጥብ: <b>${c.cost}</b>\n` +
    `${pe(e, 'users', '👥')} Invites · ግብዣዎች: <b>${c.invites}</b>`;
  return announcePhotos(text, [[btn(e, 'star', 'Join and earn · ተቀላቅለው ያግኙ', { url: botLink() })]], photos);
}

const auth = async (req, res, next) => {
  try {
    const u = verify(req.headers['x-init']);
    if (!u) return fail(res, 'Open this app from Telegram', 401);
    const ban = !ADMINS.includes(String(u.id)) && await banOf(u.id);
    if (ban) return res.status(403).json({ error: ban.reason, banned: true, emojis: await emojis() });
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ');
    await touchUser(u.id, name, u.username, Number(req.headers['x-ref']) || 0);
    req.u = u; req.admin = ADMINS.includes(String(u.id));
    const lg = req.headers['x-lang']; if (lg === 'en' || lg === 'am') await q('UPDATE users SET lang=$1 WHERE id=$2 AND lang IS DISTINCT FROM $1', [lg, u.id]);
    if (!req.admin) { const s = await settings(); if (s.maintenance) return res.status(503).json({ error: s.maintenance_msg, maintenance: true });
      const miss = await missingChannels(u.id);
      if (miss.length) return res.status(403).json({ error: 'Join our channels to continue.', need_join: miss, emojis: await emojis() }); }
    await settleInvite(u.id).catch(e => console.log('invite', e.message));
    next();
  } catch (e) { fail(res, e.message, 500); }
};
const adminOnly = (req, res, next) => req.admin ? next() : fail(res, 'Admins only', 403);

// ---- Public ----
app.get('/img/:id', wrap(async (req, res) => {
  const r = await q('SELECT data FROM images WHERE id=$1', [Number(req.params.id) || 0]);
  if (!r.rowCount) return res.status(404).end();
  res.set('Content-Type', 'image/jpeg').set('Cache-Control', 'public,max-age=31536000').send(Buffer.from(r.rows[0].data, 'base64'));
}));

// ---- User API ----
const AD_WINDOW = "30 minutes";
const invitesOf = async id => Number((await q('SELECT count(*) FROM users WHERE invited_by=$1 AND ref_paid', [id])).rows[0].count);
const adsToday = async id => Number((await q("SELECT count(*) FROM ad_views WHERE user_id=$1 AND done AND started>now()-interval '24 hours'", [id])).rows[0].count);

// ---- Daily check-in (day changes at midnight Ethiopia time) ----
const TZ = 'Africa/Addis_Ababa';
const ckPoints = (s, n) => s.checkin_base + (Math.min(n, Math.max(1, s.checkin_max)) - 1) * s.checkin_step;
async function checkinState(id, s) {
  const r = (await q(`SELECT u.streak, COALESCE(u.last_checkin = t.d, false) AS done_today, COALESCE(u.last_checkin >= t.d - 1, false) AS alive FROM users u, (SELECT (now() AT TIME ZONE '${TZ}')::date AS d) t WHERE u.id=$1`, [id])).rows[0];
  return { streak: r.alive ? r.streak : 0, done_today: r.done_today, base: s.checkin_base, step: s.checkin_step, max: Math.max(1, s.checkin_max) };
}

app.get('/api/home', auth, wrap(async (req, res) => {
  const s = await settings();
  const [me, rewards, tasks, inv, today, pend, topP, topI, ck] = await Promise.all([
    q('SELECT points FROM users WHERE id=$1', [req.u.id]),
    q('SELECT id,title,body,image_id,image,cost,min_invites,min_points FROM rewards WHERE active ORDER BY cost'),
    q('SELECT t.id,t.type,t.title,t.body,t.image_id,t.channel,t.link,t.points,(d.user_id IS NOT NULL) AS done,(SELECT o.already FROM task_open o WHERE o.task_id=t.id AND o.user_id=$1) AS already,COALESCE(t.owner_id=$1,false) AS mine,t.slots,(SELECT count(*)::int FROM task_done x WHERE x.task_id=t.id) AS joined FROM tasks t LEFT JOIN task_done d ON d.task_id=t.id AND d.user_id=$1 WHERE t.active ORDER BY t.id DESC', [req.u.id]),
    invitesOf(req.u.id), adsToday(req.u.id),
    q(`SELECT 1 FROM ad_views WHERE user_id=$1 AND confirmed AND NOT done AND started>now()-interval '${AD_WINDOW}' LIMIT 1`, [req.u.id]),
    q('SELECT id,name,points FROM users WHERE points>0 AND id NOT IN (SELECT id FROM bans) ORDER BY points DESC, id LIMIT 10'),
    q('SELECT u.id,u.name,count(*)::int AS invites FROM users u JOIN users i ON i.invited_by=u.id AND i.ref_paid GROUP BY u.id,u.name ORDER BY invites DESC, u.id LIMIT 10'),
    checkinState(req.u.id, s)]);
  res.json({ user_task: { min: s.user_task_min, cost: Math.max(1, s.user_task_cost), reward: s.user_task_points }, emojis: await emojis(), checkin: ck, maintenance: req.admin ? s.maintenance : 0, top_points: topP.rows, top_invites: topI.rows, me: req.u.id, admin: req.admin, bot: process.env.BOT_USERNAME, owner: OWNER, points: me.rows[0].points, invites: inv, rewards: rewards.rows, tasks: tasks.rows,
    invite_points: s.invite_points, ad_limit: s.daily_ad_limit, ad_points: Math.max(1, s.ad_points), anim: s.emoji_anim, ads_today: today, ad_pending: pend.rowCount > 0, adsgram: !!ADSGRAM, ad_started: (await q(`SELECT 1 FROM ad_views WHERE user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' LIMIT 1`, [req.u.id])).rowCount > 0 });
}));

app.get('/api/profile', auth, wrap(async (req, res) => {
  const id = req.u.id;
  const [u, inv, today, total, tdone, claims, rp] = await Promise.all([
    q('SELECT u.id,u.name,u.username,u.points,u.created_at,i.name AS invited_by_name FROM users u LEFT JOIN users i ON i.id=u.invited_by WHERE u.id=$1', [id]),
    invitesOf(id), adsToday(id),
    q('SELECT count(*) FROM ad_views WHERE user_id=$1 AND done', [id]),
    q('SELECT count(*) FROM task_done WHERE user_id=$1', [id]),
    q('SELECT title,cost,status,needs_review,reason,created_at FROM claims WHERE user_id=$1 ORDER BY id DESC LIMIT 10', [id]),
    q('SELECT count(*)+1 AS r FROM users WHERE points > (SELECT points FROM users WHERE id=$1)', [id])]);
  const ri = await q('SELECT count(*)+1 AS r FROM (SELECT invited_by FROM users WHERE invited_by IS NOT NULL AND ref_paid GROUP BY invited_by HAVING count(*) > $1) t', [inv]);
  res.json({ ...u.rows[0], invites: inv, ads_today: today, ads_total: Number(total.rows[0].count), tasks_done: Number(tdone.rows[0].count),
    claims: claims.rows, rank_points: Number(rp.rows[0].r), rank_invites: Number(ri.rows[0].r) });
}));

// ---- Bot (Telebot Creator) API: protected by the BOT_SECRET env variable. Send it in header x-bot-key (or ?key=). ----
const botAuth = (req, res, next) => {
  const k = req.headers['x-bot-key'] || req.query.key || '';
  if (!BOT_SECRET || !same(k, BOT_SECRET)) return fail(res, 'Forbidden', 403);
  next();
};
const botData = req => ({ ...req.query, ...(req.body || {}) });
// Called by the bot's /start: registers the user and credits the inviter (ref = inviter's Telegram ID, "ref_123" also works).
app.all('/api/bot/start', botAuth, wrap(async (req, res) => {
  const b = botData(req), id = Number(b.user_id);
  if (!id) return fail(res, 'user_id is required');
  const ban = await banOf(id);
  if (ban) return res.json({ ok: true, status: 'banned', reason: ban.reason });
  const fresh = await touchUser(id, String(b.name || ''), b.username || null, Number(String(b.ref || '').replace('ref_', '')) || 0);
  res.json({ ok: true, fresh });
}));
// Called by the bot when the user finished the ad in Telebot Creator.
app.all('/api/bot/ad', botAuth, wrap(async (req, res) => {
  const b = botData(req), id = Number(b.user_id), token = String(b.token || '').replace(/^ad_/, '');
  // info=1: the bot asks how many points one ad gives (admin setting), so the text is never hard-coded.
  if (b.info) return res.json({ ok: true, points: Math.max(1, (await settings()).ad_points) });
  if (!id || (!token && !b.credit && !b.check)) return fail(res, 'user_id and token are required');
  // check=1: is this ad view still open (not rewarded yet)? Used by /ad_check to send the "watch the ad again" warning.
  if (b.check) {
    const o = await q(`SELECT 1 FROM ad_views WHERE user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' AND ($2='' OR token=$2) LIMIT 1`, [id, token]);
    return res.json({ ok: true, open: o.rowCount > 0 });
  }
  // credit=1: called by /ad_watched (the tbcads 'then' command) right after libs.tbcads.claim() was True.
  // Gives the points straight into this database, once. Token is optional: without it the user's latest open ad view is used.
  if (b.credit) {
    const s = await settings();
    if (await banOf(id)) return res.json({ ok: true, found: false });
    if (await adsToday(id) >= s.daily_ad_limit) return res.json({ ok: true, found: false, limit: true });
    const c = await q(`UPDATE ad_views SET confirmed=true, done=true WHERE NOT done AND token=(SELECT token FROM ad_views WHERE user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' AND ($2='' OR token=$2) ORDER BY started DESC LIMIT 1) RETURNING 1`, [id, token]);
    if (!c.rowCount) return res.json({ ok: true, found: false });
    const pts = Math.max(1, s.ad_points);
    await q('UPDATE users SET points=points+$1 WHERE id=$2', [pts, id]);
    return res.json({ ok: true, found: true, points: pts });
  }
  // shown=1: the bot has just put the ad on the user's screen. The clock for the minimum watch time starts here (only once per token).
  if (b.shown) {
    const r0 = await q(`UPDATE ad_views SET shown=COALESCE(shown, now()) WHERE token=$2 AND user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' RETURNING 1`, [id, token]);
    return res.json({ ok: true, found: r0.rowCount > 0 });
  }
  // collect=1: points only if the ad was confirmed by /ad_watched (tbcads 'then' command, which runs claim()), or shown=1 was sent 10+ seconds ago (Watch Ad / Done flow). Points are given once per token, and only 10+ seconds after the bot showed the ad (shown=1).
  if (b.collect) {
    const s = await settings();
    if (await banOf(id)) return res.json({ ok: true, found: false });
    if (await adsToday(id) >= s.daily_ad_limit) return res.json({ ok: true, found: false, limit: true });
    const c = await q(`UPDATE ad_views SET done=true WHERE token=$2 AND user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' AND (confirmed OR (shown IS NOT NULL AND shown<now()-make_interval(secs => $3))) RETURNING 1`, [id, token, Math.max(10, s.ad_seconds)]);
    if (!c.rowCount) return res.json({ ok: true, found: false });
    const pts = Math.max(1, s.ad_points);
    await q('UPDATE users SET points=points+$1 WHERE id=$2', [pts, id]);
    return res.json({ ok: true, found: true, points: pts });
  }
  // The token was created for this exact user when they tapped "Watch an ad", so it cannot be confirmed for someone else or reused.
  const r = await q(`UPDATE ad_views SET confirmed=true WHERE token=$2 AND user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' RETURNING 1`, [id, token]);
  res.json({ ok: true, found: r.rowCount > 0 });
}));

// Adsgram calls this only after the ad was really watched. Reward URL: <APP_URL>/api/adsgram?userid=[userId]&key=BOT_SECRET
const ADSGRAM = (process.env.ADSGRAM_BLOCK_ID || '').trim();
app.get('/api/adsgram', botAuth, wrap(async (req, res) => {
  await q(`UPDATE ad_views SET confirmed=true WHERE token=(SELECT token FROM ad_views WHERE user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' ORDER BY started DESC LIMIT 1)`, [Number(req.query.userid) || 0]);
  res.json({ ok: true });
}));

// Reward photo saved as a Telegram file_id (only the id is stored in the database).
// Turns a link (direct image, web page with a preview image, or public t.me post) or a file_id into the picture itself.
async function photoOf(src) {
  const get = u => fetch(u, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  try {
    if (!/^https:/i.test(src)) {
      const f = (await tg('getFile', { file_id: src })).result;
      const r = f && await get(`https://api.telegram.org/file/bot${BOT}/${f.file_path}`);
      return r && r.ok ? { type: 'image/jpeg', buf: Buffer.from(await r.arrayBuffer()) } : null;
    }
    const post = /^https:\/\/t\.me\/[A-Za-z0-9_]+\/\d+/i.test(src);
    let r = await get(post ? src.split('?')[0] + '?embed=1&mode=tme' : src);
    if (r.ok && (r.headers.get('content-type') || '').includes('text/html')) {
      const page = await r.text();
      const m = post ? page.match(/tgme_widget_message_photo_wrap[^>]*background-image:url\('([^']+)'\)/)
        : page.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)/i) || page.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image/i);
      if (!m) return null;
      r = await get(new URL(m[1].replace(/&amp;/g, '&'), src).href);
    }
    const type = r.headers.get('content-type') || '';
    return r.ok && type.startsWith('image/') ? { type, buf: Buffer.from(await r.arrayBuffer()) } : null;
  } catch (e) { return null; }
}
app.get('/rimg/:id', wrap(async (req, res) => {
  const row = (await q('SELECT image FROM rewards WHERE id=$1', [Number(req.params.id) || 0])).rows[0];
  const p = row && row.image && await photoOf(row.image);
  if (!p) return res.status(404).end();
  res.set('Content-Type', p.type).set('Cache-Control', 'public,max-age=3600').send(p.buf);
}));

// /ban and /unban from the Telebot bot. admin_id must be listed in ADMIN_IDS.
// ---- Main menu of the bot: the bot asks for ready-made text (plain text, Telegram HTML) and just sends it. ----
// GET /api/bot/menu?key=SECRET&user_id=ID&view=balance|leaderboard|tasks|invite|watch
// For view=watch the first line is "TOKEN:<ad token>" when an ad can start (the bot saves it, then runs Wach_ads).
app.all('/api/bot/menu', botAuth, wrap(async (req, res) => {
  const b = botData(req), id = Number(b.user_id), view = String(b.view || '');
  const out = t => res.type('text/plain').send(t);
  if (!id) return out('Something went wrong. Send /start and try again.');
  if (view === 'name') return out(escH(((await q('SELECT name FROM users WHERE id=$1', [id])).rows[0] || {}).name || ''));
  const ban = await banOf(id);
  if (ban) return out(`🚫 <b>You are banned</b>\n\nReason: ${escH(ban.reason || 'Account banned.')}`);
  const s = await settings();
  const me = (await q('SELECT name,points FROM users WHERE id=$1', [id])).rows[0];
  if (!me) return out('Send /start first.');
  const bot = process.env.BOT_USERNAME;
  if (view === 'balance') {
    const [rk, inv, today, td] = await Promise.all([
      q('SELECT count(*)+1 AS r FROM users WHERE points>$1 AND id NOT IN (SELECT id FROM bans)', [me.points]),
      invitesOf(id), adsToday(id), q('SELECT count(*) FROM task_done WHERE user_id=$1', [id])]);
    return out(`💰 <b>Your balance</b>\n\nPoints: <b>${me.points}</b>\nRank: <b>#${rk.rows[0].r}</b>\nInvited friends: <b>${inv}</b>\nAds today: <b>${today}/${s.daily_ad_limit}</b>\nTasks done: <b>${td.rows[0].count}</b>`);
  }
  if (view === 'leaderboard') {
    const top = (await q('SELECT id,name,points FROM users WHERE points>0 AND id NOT IN (SELECT id FROM bans) ORDER BY points DESC, id LIMIT 10')).rows;
    const medal = ['🥇', '🥈', '🥉'];
    const lines = top.map((u, i) => `${medal[i] || (i + 1) + '.'} ${escH(u.name || 'User')} — <b>${u.points}</b>${u.id === id ? ' (you)' : ''}`);
    const rk = (await q('SELECT count(*)+1 AS r FROM users WHERE points>$1 AND id NOT IN (SELECT id FROM bans)', [me.points])).rows[0].r;
    return out(`🏆 <b>Leaderboard</b>\n\n${lines.join('\n') || 'No one yet.'}\n\nYour rank: <b>#${rk}</b> (${me.points} points)`);
  }
  if (view === 'tasks') {
    const t = (await q('SELECT t.title,t.points,(d.user_id IS NOT NULL) AS done FROM tasks t LEFT JOIN task_done d ON d.task_id=t.id AND d.user_id=$1 WHERE t.active ORDER BY t.id DESC LIMIT 12', [id])).rows;
    const lines = t.map(x => `${x.done ? '✅' : '⬜'} ${escH(x.title)} — <b>+${x.points}</b>`);
    return out(`📋 <b>Tasks</b>\n\n${lines.join('\n') || 'No tasks right now.'}\n\nOpen the app to complete a task.`);
  }
  if (view === 'invite') {
    const inv = await invitesOf(id);
    return out(`👥 <b>Invite friends</b>\n\nYou get <b>+${s.invite_points}</b> points for every friend who joins and verifies with your link.\n\nYour link:\nhttps://t.me/${escH(bot)}?start=ref_${id}\n\nInvited so far: <b>${inv}</b>`);
  }
  if (view === 'watch') {
    const today = await adsToday(id);
    if (today >= s.daily_ad_limit) return out(`📺 <b>Daily ad limit reached</b> (${today}/${s.daily_ad_limit}).\n\nCome back tomorrow.`);
    await q('DELETE FROM ad_views WHERE user_id=$1 AND NOT done', [id]);
    const token = crypto.randomBytes(12).toString('hex');
    await q('INSERT INTO ad_views(token,user_id,ad_id) VALUES($1,$2,0)', [token, id]);
    return out(`TOKEN:${token}`);
  }
  out('Unknown menu.');
}));

app.all('/api/bot/:action(ban|unban)', botAuth, wrap(async (req, res) => {
  const b = botData(req), id = Number(b.user_id);
  if (!ADMINS.includes(String(b.admin_id))) return fail(res, 'Admins only', 403);
  if (!id || ADMINS.includes(String(id))) return fail(res, 'Invalid user ID');
  if (req.params.action === 'ban') await q('INSERT INTO bans(id,reason) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET reason=$2', [id, String(b.reason || 'Banned by admin.').slice(0, 300)]);
  else await q('DELETE FROM bans WHERE id=$1', [id]);
  res.json({ ok: true, result: req.params.action === 'ban' ? 'banned' : 'unbanned' });
}));

// Bot name and logo for the app header.
app.get('/api/brand', wrap(async (req, res) => {
  const me = (await tg('getMe', {})).result;
  res.set('Cache-Control', 'public,max-age=3600').json({ name: me ? me.first_name : '' });
}));
app.get('/bot-logo', wrap(async (req, res) => {
  const p = (await tg('getUserProfilePhotos', { user_id: Number(BOT.split(':')[0]), limit: 1 })).result;
  const size = p && p.photos[0] && p.photos[0][0];
  const f = size && (await tg('getFile', { file_id: size.file_id })).result;
  const r = f && await fetch(`https://api.telegram.org/file/bot${BOT}/${f.file_path}`);
  if (!r || !r.ok) return res.status(404).end();
  res.set('Content-Type', 'image/jpeg').set('Cache-Control', 'public,max-age=3600').send(Buffer.from(await r.arrayBuffer()));
}));

// Premium (custom) emoji files, fetched through the bot so the token stays secret.
app.get('/emoji/:id', wrap(async (req, res) => {
  const id = String(req.params.id);
  if (!Object.values(await emojis()).includes(id)) return res.status(404).end();
  const st = ((await tg('getCustomEmojiStickers', { custom_emoji_ids: [id] })).result || [])[0];
  if (!st) return res.status(404).end();
  const thumb = req.query.thumb && st.thumbnail;
  const f = (await tg('getFile', { file_id: thumb ? st.thumbnail.file_id : st.file_id })).result;
  if (!f) return res.status(404).end();
  const r = await fetch(`https://api.telegram.org/file/bot${BOT}/${f.file_path}`);
  if (!r.ok) return res.status(502).end();
  const type = !thumb && st.is_animated ? 'application/x-tgsticker' : !thumb && st.is_video ? 'video/webm' : 'image/webp';
  res.set('Content-Type', type).set('Cache-Control', 'public,max-age=86400').send(Buffer.from(await r.arrayBuffer()));
}));

// Ads are shown by the Telebot Creator bot. The app only opens the bot link (start=ad), the bot runs its ads command,
// then the user returns and collects the point after the minimum watch time.
app.post('/api/ad/start', auth, wrap(async (req, res) => {
  const s = await settings();
  if (!ADSGRAM && !process.env.BOT_USERNAME) return fail(res, 'BOT_USERNAME is not set on the server.');
  if (await adsToday(req.u.id) >= s.daily_ad_limit) return fail(res, 'Daily ad limit reached. Come back tomorrow.');
  await q('DELETE FROM ad_views WHERE user_id=$1 AND NOT done', [req.u.id]);
  const token = crypto.randomBytes(12).toString('hex');
  await q('INSERT INTO ad_views(token,user_id,ad_id) VALUES($1,$2,0)', [token, req.u.id]);
  res.json({ ok: true, block: ADSGRAM || null, link: `https://t.me/${process.env.BOT_USERNAME}?start=ad_${token}`, seconds: s.ad_seconds });
}));

app.post('/api/ad/collect-link', auth, wrap(async (req, res) => {
  const v = (await q(`SELECT token FROM ad_views WHERE user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' ORDER BY started DESC LIMIT 1`, [req.u.id])).rows[0];
  if (!v) return fail(res, 'Tap "Watch an ad" first.');
  res.json({ ok: true, link: `https://t.me/${process.env.BOT_USERNAME}?start=ad_${v.token}` });
}));
app.post('/api/ad/done', auth, wrap(async (req, res) => {
  const s = await settings();
  if (await adsToday(req.u.id) >= s.daily_ad_limit) return fail(res, 'Daily ad limit reached. Come back tomorrow.');
  const v = (await q(`SELECT token, confirmed, GREATEST(0, CEIL($2 - extract(epoch from now()-started))) AS left FROM ad_views WHERE user_id=$1 AND NOT done AND started>now()-interval '${AD_WINDOW}' ORDER BY started DESC LIMIT 1`, [req.u.id, s.ad_seconds])).rows[0];
  if (!v) return fail(res, 'Tap "Watch an ad" first.');
  if (!v.confirmed) return fail(res, 'Finish watching the ad in the bot first.');
  const r = await q('UPDATE ad_views SET done=true WHERE token=$1 AND NOT done RETURNING 1', [v.token]);
  if (!r.rowCount) return fail(res, 'Tap "Watch an ad" first.');
  const pts = Math.max(1, s.ad_points);
  await q('UPDATE users SET points=points+$1 WHERE id=$2', [pts, req.u.id]);
  res.json({ ok: true, points: pts });
}));

// A user buys subscribers with points: cost = subscribers x price (set by the admin).
app.post('/api/mytask', auth, wrap(async (req, res) => {
  const s = await settings(), uid = req.u.id, each = Math.max(1, s.user_task_cost), n = Math.floor(Number(req.body.count) || 0);
  if (n < 1) return fail(res, 'Enter how many subscribers you want.');
  if ((await q('SELECT points FROM users WHERE id=$1', [uid])).rows[0].points < Math.max(s.user_task_min, n * each)) return fail(res, 'Not enough points.');
  const c = await chatInfo(req.body.username);
  if (c.error) return fail(res, c.error);
  const role = (await tg('getChatMember', { chat_id: c.ch, user_id: uid })).result;
  if (!role || !['creator', 'administrator'].includes(role.status)) return fail(res, 'Only an admin of that channel can add it.');
  if ((await q('SELECT 1 FROM tasks WHERE active AND lower(channel)=lower($1)', [c.ch])).rowCount) return fail(res, 'This channel already has a task.');
  const paid = await q('UPDATE users SET points=points-$1 WHERE id=$2 AND points>=$1 RETURNING 1', [n * each, uid]);
  if (!paid.rowCount) return fail(res, 'Not enough points.');
  await q("INSERT INTO tasks(type,title,body,image_id,channel,link,points,owner_id,slots,cost_each) VALUES('join',$1,'',$2,$3,$4,$5,$6,$7,$8)", [c.title, c.image, c.ch, c.link, Math.max(1, s.user_task_points), uid, n, each]);
  await announceTask(c.title, c.ch, Math.max(1, s.user_task_points));
  res.json({ ok: true });
}));
app.delete('/api/mytask/:id', auth, wrap(async (req, res) => {
  res.json({ ok: true, refund: await closeTask(Number(req.params.id) || 0, req.u.id) });
}));

// Called when the user taps Join: remembers if they were already a member BEFORE joining.
app.post('/api/task/:id/open', auth, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const t = (await q('SELECT channel FROM tasks WHERE id=$1 AND active', [id])).rows[0];
  if (!t) return fail(res, 'This task is finished.', 404);
  let row = (await q('SELECT already FROM task_open WHERE user_id=$1 AND task_id=$2', [req.u.id, id])).rows[0];
  if (!row) {
    const m = (await tg('getChatMember', { chat_id: t.channel, user_id: req.u.id })).result;
    if (!m) return fail(res, 'Could not check the channel. Try again.');
    const already = ['member', 'administrator', 'creator'].includes(m.status) || (m.status === 'restricted' && m.is_member);
    await q('INSERT INTO task_open VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [req.u.id, id, already]);
    row = { already };
  }
  res.json({ already: row.already });
}));

app.post('/api/task/:id', auth, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const t = (await q('SELECT * FROM tasks WHERE id=$1 AND active', [id])).rows[0];
  if (!t) return fail(res, 'This task is finished.', 404);
  if (String(t.owner_id) === String(req.u.id)) return fail(res, 'This is your own task.');
  const r = (await tg('getChatMember', { chat_id: t.channel, user_id: req.u.id })).result;
  if (!r || !['member', 'administrator', 'creator'].includes(r.status)) return fail(res, 'Join first, then tap Verify.');
  const seen = (await q('SELECT already FROM task_open WHERE user_id=$1 AND task_id=$2', [req.u.id, id])).rows[0];
  if (!seen) return fail(res, 'Tap Join first, then Verify.');
  if (seen.already) return fail(res, 'You had already joined before, so no points.');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const live = (await c.query('SELECT slots FROM tasks WHERE id=$1 AND active FOR UPDATE', [id])).rows[0];
    const stop = async msg => { await c.query('ROLLBACK'); return fail(res, msg); };
    if (!live) return await stop('This task is finished.');
    const ins = await c.query('INSERT INTO task_done VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING 1', [req.u.id, id]);
    if (!ins.rowCount) return await stop('You already completed this task.');
    await c.query('UPDATE users SET points=points+$1 WHERE id=$2', [t.points, req.u.id]);
    if (live.slots) await c.query('UPDATE tasks SET active=false WHERE id=$1 AND (SELECT count(*) FROM task_done WHERE task_id=$1)>=slots', [id]);
    await c.query('COMMIT');
    res.json({ ok: true, points: t.points });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}));

app.post('/api/checkin', auth, wrap(async (req, res) => {
  const s = await settings();
  const r = await q(`WITH d AS (SELECT (now() AT TIME ZONE '${TZ}')::date AS today)
    UPDATE users u SET streak = CASE WHEN u.last_checkin = d.today - 1 THEN u.streak + 1 ELSE 1 END, last_checkin = d.today
    FROM d WHERE u.id=$1 AND (u.last_checkin IS NULL OR u.last_checkin < d.today) RETURNING u.streak`, [req.u.id]);
  if (!r.rowCount) return fail(res, 'You already checked in today. Come back tomorrow!');
  const streak = r.rows[0].streak, pts = ckPoints(s, streak);
  await q('UPDATE users SET points=points+$1 WHERE id=$2', [pts, req.u.id]);
  res.json({ ok: true, streak, points: pts });
}));

// Promo code: one use per user, optional max uses and expiry.
app.post('/api/promo', auth, wrap(async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  if (!code) return fail(res, 'Enter a code first.');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const p = (await c.query('SELECT * FROM promos WHERE code=$1 AND active FOR UPDATE', [code])).rows[0];
    const stop = async msg => { await c.query('ROLLBACK'); return fail(res, msg); };
    if (!p) return await stop('Invalid code.');
    if (p.expires_at && new Date(p.expires_at) < new Date()) return await stop('This code has expired.');
    if ((await c.query('SELECT 1 FROM promo_uses WHERE promo_id=$1 AND user_id=$2', [p.id, req.u.id])).rowCount) return await stop('You already used this code.');
    if (p.max_uses > 0 && p.used >= p.max_uses) return await stop('This code has reached its limit.');
    const ins = await c.query('INSERT INTO promo_uses(promo_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING 1', [p.id, req.u.id]);
    if (!ins.rowCount) return await stop('You already used this code.');
    await c.query('UPDATE promos SET used=used+1 WHERE id=$1', [p.id]);
    await c.query('UPDATE users SET points=points+$1 WHERE id=$2', [p.points, req.u.id]);
    await c.query('COMMIT');
    res.json({ ok: true, points: p.points });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}));

// A reward needs BOTH enough points AND enough invited friends. After a claim the user must contact the owner.
app.post('/api/reward/:id/claim', auth, wrap(async (req, res) => {
  const r = (await q('SELECT * FROM rewards WHERE id=$1 AND active', [Number(req.params.id)])).rows[0];
  if (!r) return fail(res, 'Reward not found', 404);
  const inv = await invitesOf(req.u.id);
  if (inv < r.min_invites) return fail(res, `You need ${r.min_invites} invited friends (you have ${inv}).`);
  const u = await q('UPDATE users SET points=points-$1 WHERE id=$2 AND points>=$3 RETURNING points', [r.cost, req.u.id, Math.max(r.cost, r.min_points)]);
  if (!u.rowCount) return fail(res, 'Not enough points yet.');
  const cl = (await q('INSERT INTO claims(user_id,reward_id,title,cost,invites,needs_review) VALUES($1,$2,$3,$4,$5,true) RETURNING id', [req.u.id, r.id, r.title, r.cost, inv])).rows[0];
  // Nothing is posted to the channel yet: the admins get the claim and must approve it (with proof photos) or reject it in the Admin panel.
  const who = whoIs({ id: req.u.id, username: req.u.username, name: req.u.first_name }), url = (process.env.APP_URL || '').replace(/\/$/, ''), e = await emojis();
  await Promise.all([
    ...ADMINS.map(async a => { const l = await langOf(a); await send(a, M.adminNew(l, cl.id, escH(r.title), r.cost, who, req.u.id, inv), url ? [[btn(e, 'shield', l === 'am' ? 'አድሚን ክፈት' : 'Open Admin', { web_app: { url: url + '?tab=claims' } })]] : []); }),
    tg('sendMessage', { chat_id: req.u.id, text: M.claimWait(await langOf(req.u.id), r.title) })]);
  res.json({ ok: true, owner: OWNER });
}));

// ---- Admin API ----
const ad = [auth, adminOnly];
app.post('/api/admin/image', ad, wrap(async (req, res) => {
  const r = await q('INSERT INTO images(data) VALUES($1) RETURNING id', [String(req.body.data || '')]);
  res.json({ id: r.rows[0].id });
}));
app.get('/api/admin/data', ad, wrap(async (req, res) => {
  const [rewards, tasks, users, s, promos, broadcasts, required, claims, claimsDone] = await Promise.all([
    q('SELECT * FROM rewards WHERE active ORDER BY id DESC'),
    q('SELECT *,(SELECT count(*)::int FROM task_done d WHERE d.task_id=tasks.id) AS joined FROM tasks WHERE active ORDER BY id DESC'),
    q('SELECT count(*) FROM users'), settings(),
    q('SELECT id,code,points,max_uses,used,expires_at FROM promos ORDER BY id DESC LIMIT 50'),
    q('SELECT id,total,sent,failed,status,created_at FROM broadcasts ORDER BY id DESC LIMIT 5'),
    q('SELECT id,title,channel FROM required ORDER BY id'),
    q("SELECT c.id,c.title,c.cost,c.invites,c.created_at,u.id AS user_id,u.name,u.username,u.points FROM claims c LEFT JOIN users u ON u.id=c.user_id WHERE c.status='pending' AND c.needs_review ORDER BY c.id"),
    q("SELECT c.id,c.title,c.status,c.created_at,u.name,u.username FROM claims c LEFT JOIN users u ON u.id=c.user_id WHERE c.needs_review AND c.status IN ('approved','rejected') ORDER BY c.decided_at DESC NULLS LAST, c.id DESC LIMIT 8")]);
  res.json({ rewards: rewards.rows, tasks: tasks.rows, users: Number(users.rows[0].count), settings: s, promos: promos.rows, broadcasts: broadcasts.rows, required: required.rows, claims: claims.rows, claims_done: claimsDone.rows });
}));
app.post('/api/admin/reward', ad, wrap(async (req, res) => {
  const b = req.body, photo = String(b.image || '').trim();
  if (photo && !await photoOf(photo)) return fail(res, 'No picture found at that link. Use a direct image link, a public t.me photo post, or a file_id.');
  await q('INSERT INTO rewards(title,body,image,cost,min_invites,min_points) VALUES($1,$2,$3,$4,$5,$6)', [b.title, b.body, photo || null, Number(b.cost) || 1, Math.max(0, Number(b.min_invites) || 0), Math.max(0, Math.floor(Number(b.min_points) || 0))]); res.json({ ok: true });
}));
app.post('/api/admin/task', ad, wrap(async (req, res) => {
  const slots = Math.floor(Number(req.body.slots) || 0);
  if (slots < 1) return fail(res, 'Enter how many subscribers are needed.');
  const c = await chatInfo(req.body.channel);
  if (c.error) return fail(res, c.error);
  await q("INSERT INTO tasks(type,title,body,image_id,channel,link,points,slots) VALUES('join',$1,'',$2,$3,$4,$5,$6)", [c.title, c.image, c.ch, c.link, Math.max(1, Math.floor(Number(req.body.points) || 1)), slots]);
  await announceTask(c.title, c.ch, Math.max(1, Math.floor(Number(req.body.points) || 1)));
  res.json({ ok: true });
}));
app.post('/api/admin/post-top', ad, wrap(async (req, res) => {
  const [watch, inv] = await Promise.all([
    q('SELECT u.name,count(*)::int AS n FROM ad_views a JOIN users u ON u.id=a.user_id WHERE a.done AND u.id NOT IN (SELECT id FROM bans) GROUP BY u.id,u.name ORDER BY n DESC, u.id LIMIT 3'),
    q('SELECT u.name,count(*)::int AS n FROM users u JOIN users i ON i.invited_by=u.id AND i.ref_paid WHERE u.id NOT IN (SELECT id FROM bans) GROUP BY u.id,u.name ORDER BY n DESC, u.id LIMIT 3')]);
  if (!watch.rowCount && !inv.rowCount) return fail(res, 'Nothing to post yet.');
  const e = await emojis(), medals = ['🥇', '🥈', '🥉'];
  const list = (rows, unit) => rows.map((u, i) => `${pe(e, 'medal' + (i + 1), medals[i])} ${escH(u.name || 'User')} <b>${u.n}</b> ${unit}`).join('\n') || 'No one yet';
  res.json(await announce(`${pe(e, 'play', '▶️')} <b>Top 3 ad watchers</b>\n${list(watch.rows, 'ads')}\n\n${pe(e, 'users', '👥')} <b>Top 3 inviters</b>\n${list(inv.rows, 'invites')}`,
    [[btn(e, 'star', 'Join and earn', { url: botLink() })]]));
}));
app.post('/api/admin/required', ad, wrap(async (req, res) => {
  const c = await chatInfo(req.body.channel, false);
  if (c.error) return fail(res, c.error);
  await q('INSERT INTO required(channel,title) VALUES($1,$2) ON CONFLICT(channel) DO UPDATE SET title=$2', [c.ch, c.title]);
  passed.clear(); res.json({ ok: true });
}));
app.delete('/api/admin/required/:id', ad, wrap(async (req, res) => {
  await q('DELETE FROM required WHERE id=$1', [Number(req.params.id) || 0]); passed.clear(); res.json({ ok: true });
}));
app.post('/api/admin/promo', ad, wrap(async (req, res) => {
  const b = req.body; let code = String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!code) code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const pts = Math.floor(Number(b.points) || 0); if (pts < 1) return fail(res, 'Points must be 1 or more.');
  const max = Math.max(0, Math.floor(Number(b.max_uses) || 0)), hrs = Math.max(0, Number(b.hours) || 0);
  try { await q("INSERT INTO promos(code,points,max_uses,expires_at) VALUES($1,$2,$3, CASE WHEN $4::float > 0 THEN now() + $4::float * interval '1 hour' END)", [code, pts, max, hrs]); }
  catch (e) { if (e.code === '23505') return fail(res, 'This code already exists.'); throw e; }
  let post = null;
  if ((await settings()).post_promos) {
    const e = await emojis();
    post = await announce(`${pe(e, 'gift', '🎁')} <b>New promo code!</b>\n\n<code>${code}</code>\n${pe(e, 'star', '⭐')} <b>+${pts}</b> points` +
      (max ? `\n${pe(e, 'users', '👥')} First ${max} users only` : '') + (hrs ? `\n${pe(e, 'fire', '🔥')} Ends in ${hrs} hours` : ''),
      [[btn(e, 'copy', code, { copy_text: { text: code } })], [btn(e, 'gift', 'Redeem now', { url: botLink() })]]);
  }
  res.json({ ok: true, code, post });
}));
app.delete('/api/admin/promo/:id', ad, wrap(async (req, res) => {
  const id = Number(req.params.id);
  await q('DELETE FROM promo_uses WHERE promo_id=$1', [id]); await q('DELETE FROM promos WHERE id=$1', [id]); res.json({ ok: true });
}));

// Broadcast: the admin page calls /step again and again; each step sends to the next 25 users (stays under Telegram limits and Vercel time limits).
app.post('/api/admin/broadcast', ad, wrap(async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) return fail(res, 'Write a message first.');
  if (text.length > 3500) return fail(res, 'Message is too long.');
  const x = req.body.button || {}, label = String(x.text || '').trim().slice(0, 60), link = String(x.url || '').trim(), emoji = String(x.emoji || '').trim();
  if (link && !/^(https|tg):\/\/\S+$/i.test(link)) return fail(res, 'Button link must start with https://');
  if (emoji && !/^\d{5,25}$/.test(emoji)) return fail(res, 'Emoji ID must be numbers only.');
  const toChannel = req.body.target === 'channel';
  const b = label ? { text: label, ...(['primary', 'success', 'danger'].includes(x.style) ? { style: x.style } : {}), ...(emoji ? { icon_custom_emoji_id: emoji } : {}),
    ...(link ? { url: link } : toChannel ? { url: botLink() } : { web_app: { url: process.env.APP_URL } }) } : null;
  if (toChannel) return res.json({ ok: true, channel: await announce(escH(text), b ? [[b]] : []) });
  const total = Number((await q('SELECT count(*) FROM users')).rows[0].count);
  const r = await q('INSERT INTO broadcasts(text,with_button,total,button) VALUES($1,$2,$3,$4) RETURNING id', [text, !!b, total, b ? JSON.stringify(b) : null]);
  res.json({ ok: true, id: r.rows[0].id, total });
}));
app.post('/api/admin/broadcast/:id/step', ad, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const b = (await q('SELECT * FROM broadcasts WHERE id=$1', [id])).rows[0];
  if (!b) return fail(res, 'Broadcast not found', 404);
  if (b.status === 'done') return res.json(b);
  const users = (await q('SELECT id FROM users WHERE id>$1 ORDER BY id LIMIT 25', [b.last_id])).rows;
  if (!users.length) return res.json((await q("UPDATE broadcasts SET status='done' WHERE id=$1 RETURNING *", [id])).rows[0]);
  const bt = b.button ? JSON.parse(b.button) : null;
  const rs = await Promise.all(users.map(async u => {
    const body = { chat_id: u.id, text: b.text, reply_markup: bt ? { inline_keyboard: [[bt]] } : undefined };
    const r = await tg('sendMessage', body);
    if (r.ok || r.error_code !== 400 || !bt || !bt.icon_custom_emoji_id) return r;
    const { icon_custom_emoji_id, ...plain } = bt;
    return tg('sendMessage', { ...body, reply_markup: { inline_keyboard: [[plain]] } });
  }));
  const rl = rs.findIndex(r => r && r.error_code === 429), upto = rl === -1 ? users.length : rl;
  if (upto === 0) return res.json({ ...b, wait: (rs[0].parameters && rs[0].parameters.retry_after) || 2 });
  const ok = rs.slice(0, upto).filter(r => r && r.ok).length;
  res.json((await q('UPDATE broadcasts SET sent=sent+$1, failed=failed+$2, last_id=$3 WHERE id=$4 RETURNING *', [ok, upto - ok, users[upto - 1].id, id])).rows[0]);
}));

// ---- Reward claims: the admin adds 1-3 proof photos and approves (the bot then posts to the required channels) or rejects (points go back) ----
app.post('/api/admin/claim/:id/approve', ad, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const photos = (Array.isArray(req.body.photos) ? req.body.photos : []).map(p => String(p || '').replace(/^data:image\/\w+;base64,/, ''));
  if (photos.length < 1 || photos.length > 3) return fail(res, 'Add 1 to 3 proof photos.');
  if (photos.some(p => p.length > 3000000 || Buffer.from(p.slice(0, 8), 'base64')[0] !== 0xFF)) return fail(res, 'The proof must be 1 to 3 pictures (JPEG, not too big).');
  const c = (await q("UPDATE claims SET status='approving' WHERE id=$1 AND status='pending' AND needs_review RETURNING *", [id])).rows[0];
  if (!c) return fail(res, 'This claim was already handled.', 409);
  try {
    const u = (await q('SELECT id,name,username FROM users WHERE id=$1', [c.user_id])).rows[0] || { id: c.user_id };
    const post = await announceClaim(c, u, photos);
    if (post.channels && !post.posted) throw new Error('Could not post to the channel. Check that the bot is admin there and try again.');
    await q("UPDATE claims SET status='approved', proof_n=$2, decided_at=now() WHERE id=$1", [id, photos.length]);
    await tg('sendMessage', { chat_id: c.user_id, text: M.approved(await langOf(c.user_id), c.title) });
    res.json({ ok: true, post });
  } catch (e) { await q("UPDATE claims SET status='pending' WHERE id=$1 AND status='approving'", [id]); throw e; }
}));
app.post('/api/admin/claim/:id/reject', ad, wrap(async (req, res) => {
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  const c = (await q("WITH c AS (UPDATE claims SET status='rejected', reason=$2, decided_at=now() WHERE id=$1 AND status='pending' AND needs_review RETURNING *) UPDATE users SET points=points+c.cost FROM c WHERE users.id=c.user_id RETURNING c.title, c.cost, c.user_id", [Number(req.params.id) || 0, reason || null])).rows[0];
  if (!c) return fail(res, 'This claim was already handled.', 409);
  await tg('sendMessage', { chat_id: c.user_id, text: M.rejected(await langOf(c.user_id), c.title, c.cost, reason) });
  res.json({ ok: true });
}));

// ---- Admin: add or subtract points of any user (by Telegram ID or @username) ----
app.get('/api/admin/user', ad, wrap(async (req, res) => {
  const k = cleanName(req.query.q);
  if (!k) return fail(res, 'Enter a user ID or @username.');
  const u = (await q(/^\d{1,15}$/.test(k) ? 'SELECT id,name,username,points FROM users WHERE id=$1' : 'SELECT id,name,username,points FROM users WHERE lower(username)=lower($1) ORDER BY id LIMIT 1', [k])).rows[0];
  if (!u) return fail(res, 'User not found. They must have opened the bot at least once.', 404);
  res.json({ user: { ...u, invites: await invitesOf(u.id) } });
}));
app.post('/api/admin/points', ad, wrap(async (req, res) => {
  const id = Number(req.body.user_id), n = Math.floor(Number(req.body.amount)), sign = req.body.mode === 'sub' ? -1 : 1;
  if (!id) return fail(res, 'Find a user first.');
  if (!(n >= 1) || n > 1000000) return fail(res, 'Enter how many points (1 to 1000000).');
  const r = (await q('WITH o AS (SELECT points FROM users WHERE id=$2 FOR UPDATE) UPDATE users u SET points=GREATEST(0, u.points+$1) FROM o WHERE u.id=$2 RETURNING u.name, u.points, o.points AS before', [sign * n, id])).rows[0];
  if (!r) return fail(res, 'User not found.', 404);
  const delta = r.points - r.before;
  if (delta) {
    await q('INSERT INTO point_log(user_id,admin_id,delta) VALUES($1,$2,$3)', [id, req.u.id, delta]);
    await tg('sendMessage', { chat_id: id, text: M.points(await langOf(id), delta, r.points) });
  }
  res.json({ ok: true, name: r.name, points: r.points, delta });
}));

app.delete('/api/admin/:kind/:id', ad, wrap(async (req, res) => {
  const t = { reward: 'rewards', task: 'tasks' }[req.params.kind];
  if (!t) return fail(res, 'Unknown item');
  if (t === 'tasks') await closeTask(Number(req.params.id) || 0, null);
  else await q(`UPDATE ${t} SET active=false WHERE id=$1`, [Number(req.params.id)]);
  res.json({ ok: true });
}));
app.post('/api/admin/settings', ad, wrap(async (req, res) => {
  for (const k of Object.keys(DEF)) if (req.body[k] !== undefined) await q('INSERT INTO settings VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2', [k, String(Math.min(k === 'emoji_anim' ? 100 : Infinity, Math.max(0, Number(req.body[k]) || 0)))]);
  if (req.body.emojis) {
    const e = {}; for (const [k, v] of Object.entries(req.body.emojis)) if (/^\d{5,25}$/.test(String(v))) e[k] = String(v);
    await q('INSERT INTO settings VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2', ['emojis', JSON.stringify(e)]);
  }
  if (req.body.maintenance_msg !== undefined) await q('INSERT INTO settings VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2', ['maintenance_msg', String(req.body.maintenance_msg).trim().slice(0, 300) || DEF_MSG]);
  res.json({ ok: true });
}));


// Open <APP_URL>/api/setup once after deploying: it sets the Open-app menu button and shows what is missing.
// It does NOT touch the webhook, because the bot runs on Telebot Creator.
app.get('/api/setup', wrap(async (req, res) => {
  const env = { DATABASE_URL: !!process.env.DATABASE_URL, BOT_TOKEN: !!BOT, BOT_USERNAME: !!process.env.BOT_USERNAME, APP_URL: process.env.APP_URL || null, ADMIN_IDS: ADMINS.length, BOT_SECRET: !!BOT_SECRET, OWNER };
  if (!BOT || !process.env.APP_URL) return res.json({ ok: false, env, hint: 'Set BOT_TOKEN and APP_URL in Vercel, then Redeploy.' });
  const url = process.env.APP_URL.replace(/\/$/, '');
  const menu = await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Open app', web_app: { url } } });
  const info = await tg('getWebhookInfo', {});
  let db = 'ok'; try { await q('SELECT 1'); } catch (e) { db = e.message; }
  res.json({ ok: menu.ok, env, db, menu: menu.ok, webhook_info: info.result });
}));
const PAGE = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<title>Rewards</title>\n<link href=\"https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@500;700;800&display=swap\" rel=\"stylesheet\">\n<script src=\"https://telegram.org/js/telegram-web-app.js\"></script>\n<style>\n:root{color-scheme:dark;--bg:#101010;--card:#202020;--solid:#202020;--ink:#fff;--mut:#b8b8b8;--line:#333;--v:#ff8a24;--v2:#ffc46b;--tint:#ff8a2421;--mint:#4cd497;--sun:#ffc46b;--pk:#ff8a24;--red:#ff7575;--r:20px;--sh:0 1px 2px #0006,0 12px 28px -18px #000;--ease:cubic-bezier(.22,1,.36,1)}\n*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\nbody{margin:0;min-height:100vh;color:var(--ink);font:500 15px/1.5 -apple-system,BlinkMacSystemFont,\"SF Pro Text\",\"Segoe UI\",Roboto,sans-serif;background:var(--bg);padding-bottom:calc(104px + env(safe-area-inset-bottom))}\n.wrap{max-width:560px;margin:auto;padding:16px}\nsvg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:none}\nh1,h2,h3{margin:0}h2{font-size:19px;line-height:1.3;font-weight:700;letter-spacing:-.3px;margin:28px 0 12px;display:flex;align-items:center;gap:8px}\n.top,.thead{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:4px 0 16px}\n.top b{display:block;font-size:30px;line-height:1.15;letter-spacing:-.7px}.top span{display:block;color:var(--mut);font-size:13px}\n.thead h2{margin:0}\n.card,.hero,.invite,.win,nav{background:var(--card);border:1px solid var(--line);box-shadow:var(--sh);backdrop-filter:blur(22px) saturate(160%);-webkit-backdrop-filter:blur(22px) saturate(160%)}\n.card,.invite{border-radius:var(--r);padding:16px;margin-bottom:12px}\n.hero{border-radius:28px;padding:24px 20px 18px;text-align:center}\n.hero small{display:flex;justify-content:center;align-items:center;gap:6px;color:var(--mut);font-weight:600}\n.hero .n{font-size:64px;font-weight:750;letter-spacing:-2.5px;line-height:1;color:var(--v);margin:8px 0 18px;font-variant-numeric:tabular-nums}\n.hero>div:last-child{border-top:1px solid var(--line);padding-top:12px;color:var(--mut)}\n.row{display:flex;gap:10px;align-items:center;justify-content:space-between}\n.head{display:flex;gap:12px;align-items:center}\n.card .ph{display:block;width:100%;height:160px;object-fit:cover;border-radius:14px;margin-bottom:12px}\n.noimg{height:112px;border-radius:14px;margin-bottom:12px;display:grid;place-items:center;background:var(--tint)}.noimg svg{width:40px;height:40px}\n.ico{width:40px;height:40px;display:grid;place-items:center;flex:none;color:var(--v)}\n.ico:empty,.slot:empty{display:none}\n.big{width:72px;height:72px;margin:0 auto 16px;font-size:40px}\n.logo{width:48px;height:48px;border-radius:50%;object-fit:cover;flex:none}\n.letter{display:grid;place-items:center;background:var(--v);color:#fff;font-size:20px;font-weight:700}\n.pe{display:inline-grid;place-items:center;width:1.45em;height:1.45em;flex:none;vertical-align:middle;line-height:1}\n.pe>*{width:100%!important;height:100%!important;object-fit:contain}\n.pe svg:not([viewBox=\"0 0 24 24\"]){fill:initial;stroke:none;stroke-width:1}\n.ico .pe{width:32px;height:32px}nav .pe{width:26px;height:26px}\n.slot{width:34px;font-size:22px;display:grid;place-items:center}\n.mut{color:var(--mut);font-size:13px;white-space:pre-wrap}\nbutton{font:inherit;font-weight:600;min-height:44px;padding:10px 18px;border:1px solid transparent;border-radius:14px;background:var(--v);color:#fff;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px;transition:transform .18s var(--ease),filter .18s,background-color .18s,box-shadow .18s}\nbutton:active{transform:scale(.97)}button:disabled{opacity:.55;cursor:default}\n@media(hover:hover){button:not(:disabled):hover{filter:brightness(1.07)}}\nbutton.full{width:100%}button.ok{background:var(--mint)}\nbutton.soft,.thead button,.hero button:not(.w){background:var(--tint)!important;color:var(--v)!important;border-color:#ff8a2440}\n.hero button:not(.w){width:100%;margin-top:8px}\nbutton.w{background:var(--v);color:#fff}.hero button.w{width:100%}\nbutton.bad{background:#c6283912;color:var(--red);border-color:#c6283926}\n:focus-visible{outline:3px solid var(--v2);outline-offset:2px}\n.pill{display:inline-flex;align-items:center;gap:4px;padding:4px 11px;border-radius:99px;background:var(--tint);color:var(--v2);font-size:13px;font-weight:700;white-space:nowrap}\n.pill svg{width:14px;height:14px}\n.st{display:inline-flex;align-items:center;gap:4px;padding:4px 11px;border-radius:99px;font-size:12px;font-weight:700}\n.st.pending{background:#ffb02026;color:var(--v2)}.st.approved{background:#0b7f5518;color:var(--mint)}.st.rejected{background:#c6283914;color:var(--red)}\n.done{opacity:.72}\n.bar{height:8px;margin:10px 0 12px;border-radius:9px;background:var(--line);overflow:hidden}.bar i{display:block;height:100%;width:0;border-radius:9px;background:linear-gradient(90deg,var(--v),var(--v2));transition:width .6s var(--ease)}\n.quota{display:flex;align-items:center;gap:14px;padding:14px 16px;margin-bottom:12px;border-radius:14px;background:var(--tint);font-size:13px}.quota b{font-size:36px;line-height:1;color:var(--v)}\nlabel{display:block;font-size:13px;font-weight:600;color:var(--mut)}\ninput,select,textarea{width:100%;font:inherit;font-size:16px;padding:12px 14px;margin:5px 0 12px;border:1px solid #444;border-radius:14px;background:var(--solid);color:var(--ink);transition:border-color .18s,box-shadow .18s}\ninput:focus,select:focus,textarea:focus{border-color:var(--v2);box-shadow:0 0 0 4px #ff8a2433;outline:0}\n.seg{display:flex;gap:4px;margin:16px 0 0;padding:4px;border-radius:16px;background:#ffffff0f}\n.seg button{flex:1;min-height:38px;padding:7px;background:none;color:var(--mut);border-radius:12px}.seg button.on{background:var(--solid);color:var(--ink);box-shadow:var(--sh)}\nsection[hidden]{display:none}\ninput[type=range]{padding:0;height:32px;margin:14px 0 4px;border:0;background:transparent;accent-color:var(--v);cursor:pointer}\ninput[type=range]:focus{box-shadow:none}\nnav{position:fixed;left:12px;right:12px;bottom:calc(10px + env(safe-area-inset-bottom));max-width:536px;margin:auto;display:flex;gap:4px;padding:6px;border-radius:24px;background:#202020f2;z-index:5}\nnav:empty{display:none}\nnav button{position:relative;flex:1;min-width:0;min-height:52px;flex-direction:column;gap:2px;padding:6px 2px;font-size:11px;border-radius:18px;background:none;color:var(--mut)}\nnav button.on{background:var(--tint);color:var(--v)}\n.badge{position:absolute;top:2px;right:8px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--red);color:#fff;font:700 11px/18px sans-serif}\n.empty{text-align:center;color:var(--mut);padding:32px 12px}.empty .ico{margin:0 auto 10px;width:54px;height:54px}\n.center{min-height:100vh;display:grid;place-items:center;text-align:center;padding:30px}\n#ov{position:fixed;inset:0;z-index:9;display:none;overflow:auto;background:var(--bg)}\n#ov.pop{place-items:center;padding:28px;background:#000000b3;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}\n.win{width:100%;max-width:320px;padding:28px 22px 20px;border-radius:28px;background:var(--solid);text-align:center;animation:up .4s var(--ease)}\n.win h2{justify-content:center;margin:0 0 4px}.win p{margin:0 0 18px}\n.coin{width:104px;height:104px;margin:8px auto 30px;border-radius:50%;display:grid;place-items:center;font-size:34px;font-weight:700;color:#fff;background:linear-gradient(var(--v2),var(--v));box-shadow:0 0 0 10px #ff8a2433,0 0 0 20px #ff8a2415}\n#toast{position:fixed;left:50%;top:calc(14px + env(safe-area-inset-top));transform:translateX(-50%);width:max-content;max-width:90%;display:none;z-index:20;padding:11px 18px;border-radius:16px;background:var(--ink);color:#fff;text-align:center;font-weight:600;box-shadow:var(--sh);animation:drop .3s var(--ease)}\n.enter>*{animation:up .4s var(--ease) both}.enter>:nth-child(2){animation-delay:.04s}.enter>:nth-child(3){animation-delay:.08s}.enter>:nth-child(n+4){animation-delay:.12s}\n@keyframes up{from{opacity:0;transform:translateY(12px)}}\n@keyframes drop{from{opacity:0;margin-top:-8px}}\n@media(min-width:700px){.wrap{max-width:680px;padding:24px}nav{max-width:600px;bottom:18px}.card,.invite{padding:20px}}\n@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}\nbutton,button.w,.letter,.coin,.badge{color:#101010}\nbutton.ok{color:#101010}\nnav button{color:var(--mut)}nav button.on,button.soft{color:var(--v)}\n.seg button{color:var(--mut)}.seg button.on{background:var(--v);color:#101010}\ninput,select,textarea{background:#161616}\n#toast{background:var(--v2);color:#101010}\n.brand{display:flex;align-items:center;gap:10px;max-width:560px;margin:auto;padding:14px 16px 0}\n.brand[hidden]{display:none}\n.brand img,.brand .letter{width:40px;height:40px;border-radius:50%;object-fit:cover}\n.brand b{font-size:17px;font-weight:700}\n@media(min-width:700px){.brand{max-width:680px;padding-inline:24px}}\n.hero2{position:relative;overflow:hidden;border-radius:30px;padding:26px 20px 20px;margin-bottom:20px;text-align:center;color:#101010;background:linear-gradient(145deg,#ffa347 0%,#ff7a1f 52%,#e0560f 100%);box-shadow:0 20px 44px -18px #ff7a1fcc}\n.hero2::before{content:\"\";position:absolute;width:230px;height:230px;right:-80px;top:-100px;border-radius:50%;background:#ffffff2e}\n.hero2::after{content:\"\";position:absolute;width:200px;height:200px;left:-70px;bottom:-110px;border-radius:50%;background:#00000020}\n.hero2>*{position:relative;z-index:1}\n.hero2 small{display:flex;justify-content:center;align-items:center;gap:6px;font-weight:700;color:#101010b3}\n.hero2 .n{font-size:72px;font-weight:800;letter-spacing:-3px;line-height:1;color:#fff;margin:8px 0 20px;text-shadow:0 4px 18px #0003;font-variant-numeric:tabular-nums}\n.hero2 .btns{display:flex;gap:8px}.hero2 .btns button{flex:1}\n.hero2 button.dark{background:#101010;color:#fff;box-shadow:0 10px 22px -10px #000a}\n.hero2 button.light{background:#fff;color:#101010}\n.hero2 .meter{height:8px;margin:18px 0 8px;border-radius:9px;background:#00000030;overflow:hidden}\n.hero2 .meter i{display:block;height:100%;border-radius:9px;background:#fff;transition:width .6s var(--ease)}\n.hero2 .meta{display:flex;justify-content:space-between;font-size:12px;font-weight:600;color:#101010b3}.hero2 .meta b{color:#101010}\n.ck{padding:18px 16px;margin-bottom:8px}\n.days{display:grid;grid-template-columns:repeat(7,1fr);gap:6px;margin:18px 0 16px}\n.day{text-align:center}\n.day .dot{aspect-ratio:1;border-radius:14px;display:grid;place-items:center;font-weight:800;font-size:13px;background:#161616;border:1.5px solid var(--line);color:var(--mut)}\n.day span{display:block;font-size:10px;margin-top:6px;color:var(--mut)}\n.day.done .dot{background:linear-gradient(160deg,#7ff0bc,#2fbf7f);border-color:transparent;color:#101010}\n.day.now .dot{background:linear-gradient(160deg,var(--v2),var(--v));border-color:transparent;color:#101010;box-shadow:0 0 0 3px #ff8a2433}\n.day.now span{color:var(--v2)}\n.brand{flex-direction:column;gap:8px;padding-top:18px}.brand img,.brand .letter{width:76px;height:76px;border:3px solid var(--v);box-shadow:0 0 0 6px #ff8a2426}.brand b{font-size:22px;font-weight:800}\n.th .n{display:flex;justify-content:center;align-items:center;gap:10px;font-size:34px;letter-spacing:-1px}.th .n .pe{width:40px;height:40px}\n.brand,.bar2{flex-direction:row;justify-content:flex-start;align-items:center;gap:12px;background:#202020;border-bottom:2px solid var(--v);border-radius:0 0 24px 24px;padding:calc(14px + env(safe-area-inset-top)) 18px 14px}\n.brand img,.brand .letter{width:46px;height:46px;border-width:2px;box-shadow:none}.brand b{font-size:19px}\n.bar2{display:flex;min-height:76px;margin:-16px -16px 18px}.bar2 b{flex:1;display:flex;align-items:center;gap:8px;font-size:22px;font-weight:800}.bar2 .pe{width:34px;height:34px}\n.inv{text-align:center;padding:22px 16px;border-color:#ff8a2455;background:radial-gradient(circle at 50% 0,#ff8a2430,transparent 65%),var(--card)}\n.inv .num{font-size:56px;font-weight:800;line-height:1.1;color:var(--v)}\n.step{display:flex;gap:12px;align-items:center;padding:10px 0}.step i{width:30px;height:30px;flex:none;border-radius:50%;display:grid;place-items:center;background:var(--tint);color:var(--v2);font-style:normal;font-weight:800}\n.link{padding:12px;margin-bottom:10px;border:1.5px dashed #ff8a2466;border-radius:14px;word-break:break-all;font-size:13px;color:var(--v2)}\ndetails{margin-bottom:10px;border:1px solid var(--line);border-radius:18px;background:var(--card);padding:0 12px}\nsummary{display:flex;align-items:center;gap:8px;min-height:58px;font-weight:700;font-size:16px;cursor:pointer;list-style:none}summary::after{content:\"+\";margin-left:auto;font-size:22px;color:var(--v)}details[open]>summary::after{content:\"\\2212\"}\ndetails .card{box-shadow:none;background:#181818}\n.sw{display:flex;align-items:center;justify-content:space-between;gap:12px}\n.sw input{appearance:none;-webkit-appearance:none;width:52px;height:32px;flex:none;margin:0;padding:0;border:0;border-radius:20px;background:#48484a;position:relative;cursor:pointer;transition:background .25s}\n.sw input::after{content:\"\";position:absolute;top:2px;left:2px;width:28px;height:28px;border-radius:50%;background:#fff;box-shadow:0 2px 5px #0006;transition:transform .25s}\n.sw input:checked{background:#34c759}.sw input:checked::after{transform:translateX(20px)}\n.brand,.bar2{background:#202020;border-bottom:2px solid var(--v);box-shadow:0 14px 30px -22px var(--v)}\n.brand img,.brand .letter{border-color:var(--v)}.bar2 button{background:var(--v)!important;color:#101010!important;border:0}\nsection[data-s=manage]>details{padding:0;overflow:hidden;border-radius:20px}\nsummary{padding:0 16px;min-height:64px}summary .ico{width:38px;height:38px;border-radius:12px;background:var(--tint)}summary .ico .pe{width:24px;height:24px}\ndetails[open]>summary{border-bottom:1px solid var(--line);margin-bottom:12px}\ndetails>:not(summary){margin-left:12px;margin-right:12px}details>.card{border-radius:16px}\n.sw{margin-bottom:14px}\n.li{display:flex;align-items:center;gap:12px;padding:10px 12px;margin-bottom:8px;border:1px solid var(--line);border-radius:16px;background:#181818}\n.li .t{flex:1;min-width:0}.li .t b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.li .t .mut{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.li .ico{width:42px;height:42px;border-radius:12px;background:var(--tint)}\n.li button{width:42px;min-height:42px;padding:0;flex:none}\n\n.brand,.bar2{position:relative;overflow:hidden;color:#101010;background:linear-gradient(135deg,#ffb066 0%,#ff8a24 52%,#e0560f 100%);border-bottom:0;box-shadow:0 16px 34px -18px #ff8a24;animation:hdr .5s var(--ease) both}\n.brand::before,.bar2::before{content:\"\";position:absolute;width:190px;height:190px;right:-60px;top:-110px;border-radius:50%;background:#ffffff33;animation:float 7s ease-in-out infinite}\n.brand::after,.bar2::after{content:\"\";position:absolute;width:120px;height:120px;left:30%;bottom:-90px;border-radius:50%;background:#00000018}\n.brand>*,.bar2>*{position:relative;z-index:1}\n.brand b,.bar2 b,.brand .tt b{color:#101010}.tt{flex:1;min-width:0}.tt b{display:flex;align-items:center;gap:8px;font-size:21px;font-weight:800;line-height:1.2}.tt small{display:block;font-size:12px;font-weight:600;color:#101010b3;margin-top:1px}\n.brand .tt b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.brand img,.brand .letter{border-color:#101010;background:#101010}\n.brand .pill,.bar2 .pill{background:#10101026;color:#101010;font-size:14px}\n.bar2 button{background:#101010!important;color:#fff!important;border:0;min-height:40px;padding:8px 14px}\n.bar2 b{flex:none}\n.card .ph{height:auto;max-height:420px;object-fit:contain;background:#181818}\n.st3{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.mini{text-align:center;margin:0;padding:14px 6px}.mini b{display:block;font-size:26px;color:var(--v);line-height:1.1}.mini span{font-size:12px;color:var(--mut)}\n.grp{margin:20px 0 10px;padding-top:14px;border-top:1px solid var(--line);color:var(--v2);font-weight:800;font-size:14px}\n.card .ph,.card{transition:transform .2s var(--ease)}\n.coin{animation:pulse 2s ease-in-out infinite}\n@keyframes hdr{from{opacity:0;transform:translateY(-14px)}}\n@keyframes float{50%{transform:translate(-14px,12px)}}\n@keyframes pulse{50%{box-shadow:0 0 0 14px #ff8a2433,0 0 0 28px #ff8a2410}}\n\n#sp{display:none;position:fixed;inset:0;z-index:50;align-items:center;justify-content:center;text-align:center;padding:30px;background:radial-gradient(circle at 50% 38%,#ff8a2440,transparent 60%),#101010;transition:opacity .45s,visibility .45s}\n#sp.show{display:flex}#sp.out{opacity:0;visibility:hidden}\n.sp-in{width:100%;max-width:320px}\n.sp-logo{position:relative;width:112px;height:112px;margin:0 auto 26px;animation:spin1 .8s var(--ease) both}\n.sp-logo img{position:relative;width:100%;height:100%;border-radius:50%;object-fit:cover;border:3px solid var(--v);background:#202020}\n.sp-logo i{position:absolute;inset:0;border-radius:50%;border:2px solid var(--v);opacity:0;animation:ring 2s ease-out infinite}.sp-logo i+i{animation-delay:1s}\n.sp-hi{font-size:16px;font-weight:700;color:var(--v2);letter-spacing:.5px;animation:up .6s .3s var(--ease) both}\n.sp-name{margin:6px 0 4px;font-size:30px;line-height:1.2;font-weight:800;letter-spacing:-.5px;overflow-wrap:anywhere;animation:up .6s .45s var(--ease) both}\n.sp-sub{margin-top:18px;font-size:13px;color:var(--mut);animation:up .6s .6s var(--ease) both}\n.sp-bar{height:6px;margin:12px auto 0;max-width:220px;border-radius:9px;background:#ffffff14;overflow:hidden;animation:up .6s .6s var(--ease) both}\n.sp-bar em{display:block;height:100%;width:0;border-radius:9px;background:linear-gradient(90deg,var(--v),var(--v2));animation:fill 1.9s .4s var(--ease) forwards}\n@keyframes spin1{from{opacity:0;transform:scale(.5) rotate(-20deg)}}\n@keyframes ring{0%{opacity:.7;transform:scale(1)}100%{opacity:0;transform:scale(1.9)}}\n@keyframes fill{to{width:100%}}\n\n.seg{margin:16px 0 18px}\nsection[data-s]{padding-top:2px}section[data-s]>:first-child{margin-top:0}\nsection[data-s] label{margin-top:6px}section[data-s] .card{margin-bottom:14px}\nsection[data-s] .card>button.full{margin-top:6px}\nsection[data-s] .card>input,section[data-s] .card>select,section[data-s] .card>textarea{margin-bottom:14px}\nsection[data-s]>h2{margin:24px 0 14px}\ndetails{margin-bottom:12px}details>.card,details>.li{margin-top:0}details>.card:last-child,details>.li:last-child{margin-bottom:14px}\n.sw{padding:4px 2px}.sw .mut{margin-top:2px}\n.grp{margin:22px 0 12px}\n</style></head><body>\n<header class=\"brand\" id=\"brand\" hidden></header><div class=\"wrap\" id=\"app\"></div><div id=\"ov\"></div><div id=\"toast\"></div>\n<div id=\"sp\"><div class=\"sp-in\"><div class=\"sp-logo\"><i></i><i></i><img src=\"/bot-logo\" alt=\"\" onerror=\"this.remove()\"></div>\n<div class=\"sp-hi\">Welcome</div><div class=\"sp-name\" id=\"spn\"></div><div class=\"sp-sub\" id=\"sps\">Checking channels...</div><div class=\"sp-bar\"><em></em></div></div></div><nav id=\"nav\"></nav>\n<script>\nfetch('/api/brand').then(r=>r.json()).then(b=>{const el=document.getElementById('brand');if(!b.name)return;\n  const name=document.createElement('div');name.className='tt';name.innerHTML='<b></b><small>Watch ads, earn points</small>';name.firstChild.textContent=b.name;\n  const img=document.createElement('img');img.alt='';img.src='/bot-logo';\n  img.onerror=()=>{const l=document.createElement('span');l.className='letter';l.textContent=b.name.charAt(0);img.replaceWith(l)};\n  const pt=document.createElement('span');pt.className='pill';pt.id='bpts';el.append(img,name,pt);el.hidden=false;if(typeof S!=='undefined'&&S.points!=null)pt.textContent='★ '+S.points}).catch(()=>{});\nconst tg=window.Telegram&&window.Telegram.WebApp;\nconst P={home:'<path d=\"M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z\"/>',tasks:'<path d=\"M9 11l3 3 8-8\"/><path d=\"M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9\"/>',\nshield:'<path d=\"M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z\"/><path d=\"M9 12l2 2 4-4\"/>',play:'<path d=\"M7 4l13 8-13 8z\" fill=\"currentColor\"/>',\ngift:'<rect x=\"3\" y=\"8\" width=\"18\" height=\"4\" rx=\"1\"/><path d=\"M12 8v13M5 12v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-8M7.5 8a2.5 2.5 0 1 1 0-5C10 3 12 8 12 8s2-5 4.5-5a2.5 2.5 0 1 1 0 5\"/>',\nusers:'<circle cx=\"9\" cy=\"8\" r=\"3.5\"/><path d=\"M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6\"/><circle cx=\"17.5\" cy=\"9\" r=\"2.5\"/><path d=\"M17 14c2.7 0 4.5 1.8 4.5 4.5\"/>',\nsend:'<path d=\"M21 3L3 10.5l6.5 2.5L12 20z\"/><path d=\"M9.5 13L21 3\"/>',bot:'<rect x=\"4\" y=\"8\" width=\"16\" height=\"12\" rx=\"3\"/><path d=\"M12 4v4M9 14h.01M15 14h.01\"/>',\nshare:'<circle cx=\"18\" cy=\"5\" r=\"3\"/><circle cx=\"6\" cy=\"12\" r=\"3\"/><circle cx=\"18\" cy=\"19\" r=\"3\"/><path d=\"M8.6 10.5l6.8-4M8.6 13.5l6.8 4\"/>',copy:'<rect x=\"9\" y=\"9\" width=\"11\" height=\"11\" rx=\"2\"/><path d=\"M5 15V6a2 2 0 0 1 2-2h9\"/>',\nplus:'<path d=\"M12 5v14M5 12h14\"/>',trash:'<path d=\"M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3\"/>',\nfire:'<path d=\"M12 3c1 4 6 5 6 11a6 6 0 0 1-12 0c0-2 1-4 3-5 0 2 1 3 2 3 1-3-1-5 1-9z\"/>',\nstar:'<path d=\"M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z\" fill=\"currentColor\"/>',check:'<path d=\"M5 12.5l4.5 4.5L19 7\"/>',\nx:'<path d=\"M6 6l12 12M18 6L6 18\"/>',ad:'<path d=\"M3 11v2a1 1 0 0 0 1 1h3l7 4V6L7 10H4a1 1 0 0 0-1 1z\"/><path d=\"M18 9a4 4 0 0 1 0 6\"/>',\nset:'<path d=\"M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0\"/><circle cx=\"16\" cy=\"6\" r=\"2\"/><circle cx=\"10\" cy=\"12\" r=\"2\"/><circle cx=\"18\" cy=\"18\" r=\"2\"/>',\nout:'<path d=\"M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5\"/>',user:'<circle cx=\"12\" cy=\"8\" r=\"4\"/><path d=\"M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7\"/>',inbox:'<path d=\"M4 13l2-8h12l2 8v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z\"/><path d=\"M4 13h5a3 3 0 0 0 6 0h5\"/>'};\nlet E={};\nconst ic=n=>E[n]?`<span class=\"pe\" data-e=\"${E[n]}\"></span>`:'';\nconst EC={};\nconst normLvl=v=>{v=Number(v);if(!isFinite(v)||v<0)return 0;return v===1?100:Math.min(100,Math.round(v))};\nconst devAnim=()=>{try{const v=localStorage.getItem('emoji_anim');return v===null?null:normLvl(v)}catch(e){return null}};\nconst animLvl=()=>{const d=devAnim();return d===null?normLvl(S&&S.anim):d};\nconst animOn=()=>animLvl()>0;\nconst animSpeed=()=>0.2+0.8*animLvl()/100;\nconst lvlName=l=>l<=0?'Off (still)':l<=25?'Slight':l<=60?'Medium':'Full';\nconst setDevAnim=v=>{try{v===null?localStorage.removeItem('emoji_anim'):localStorage.setItem('emoji_anim',String(normLvl(v)))}catch(e){}toast(v===null?'Following the global setting':'Emoji animation: '+lvlName(normLvl(v))+' (this device)');render()};\nconst lottieLib=()=>window.lottieP||(window.lottieP=new Promise((ok,no)=>{const s=document.createElement('script');s.src='https://cdnjs.cloudflare.com/ajax/libs/lottie-web/5.12.2/lottie_light.min.js';s.onload=ok;s.onerror=no;document.head.appendChild(s)}));\nconst ios=/iPhone|iPad|iPod/.test(navigator.userAgent);\nfunction getEmoji(id,anim){const k=id+(anim?'a':'');return EC[k]||(EC[k]=(async()=>{const u='/emoji/'+id;let r=await fetch(anim?u:u+'?thumb=1');if(!r.ok)throw 0;let t=r.headers.get('content-type')||'';\n  if(t.includes('webm')&&ios){r=await fetch(u+'?thumb=1');t=r.headers.get('content-type')||''}\n  if(t.includes('tgsticker')){await lottieLib();return {json:await new Response((await r.blob()).stream().pipeThrough(new DecompressionStream('gzip'))).text()}}\n  return {url:URL.createObjectURL(await r.blob()),video:t.includes('webm')}})())}\nfunction paint(el){if(el.dataset.done)return;el.dataset.done=1;const anim=animOn()?1:0;el.dataset.m=animLvl();const sp=animSpeed();\n  getEmoji(el.dataset.e,anim).then(d=>{el.textContent='';\n    if(d.json){el.anim=lottie.loadAnimation({container:el,renderer:'svg',loop:true,autoplay:true,animationData:JSON.parse(d.json)});el.anim.setSpeed(sp);return}\n    const m=document.createElement(d.video?'video':'img');if(d.video){m.muted=m.loop=m.autoplay=m.playsInline=true;m.defaultPlaybackRate=m.playbackRate=sp}m.src=d.url;el.appendChild(m)}).catch(()=>{})}\nnew MutationObserver(()=>document.querySelectorAll('.pe:not([data-done])').forEach(paint)).observe(document.body,{childList:true,subtree:true});\nconst tile=(n,g)=>`<span class=\"ico ${g}\">${ic(n)}</span>`;\nconst $=s=>document.querySelector(s);\nconst esc=s=>String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\n// ---------- Language (English / Amharic) ----------\nlet LANG=(()=>{try{const l=localStorage.getItem('lang');if(l==='en'||l==='am')return l}catch(e){}const u=(window.Telegram&&Telegram.WebApp&&Telegram.WebApp.initDataUnsafe&&Telegram.WebApp.initDataUnsafe.user)||{};return u.language_code==='am'?'am':'en'})();\nconst AM={\n'Home':'መነሻ','Tasks':'ተግባራት','Invite':'ጋብዝ','Profile':'መገለጫ','Admin':'አድሚን','Welcome':'እንኳን ደህና መጡ','Checking channels...':'ቻናሎች በመፈተሽ ላይ...','Ready':'ዝግጁ',\n'One step left':'አንድ ደረጃ ቀርቷል','Join to open the app.':'መተግበሪያውን ለመክፈት ይቀላቀሉ።','I joined':'ተቀላቅያለሁ','Join all channels first':'መጀመሪያ ሁሉንም ቻናሎች ይቀላቀሉ','You are banned':'ታግደዋል','Under maintenance':'በጥገና ላይ','Try again':'እንደገና ይሞክሩ','Could not load':'መጫን አልተቻለም','Open this app in Telegram':'ይህንን መተግበሪያ በቴሌግራም ይክፈቱ','Something went wrong':'የሆነ ችግር ተፈጥሯል','Loading...':'በመጫን ላይ...',\n'Continue':'ቀጥል','Point earned':'ነጥብ አግኝተዋል','Points earned':'ነጥብ አግኝተዋል','Task completed. Thank you for joining!':'ተግባሩ ተጠናቋል። ስለተቀላቀሉ እናመሰግናለን!','Thanks for watching the ad.':'ማስታወቂያውን ስለተመለከቱ እናመሰግናለን።','Promo code redeemed.':'የፕሮሞ ኮዱ ተቀብሏል።',\n'Maintenance mode is ON':'የጥገና ሁነታ በርቷል','Only admins can use the app right now.':'አሁን አድሚኖች ብቻ መተግበሪያውን መጠቀም ይችላሉ።','Your points':'የእርስዎ ነጥቦች','Open ad again':'ማስታወቂያውን እንደገና ክፈት','Ads today':'የዛሬ ማስታወቂያዎች','Daily check-in':'ዕለታዊ ተመዝግቦ መግባት','Come back every day for more':'ተጨማሪ ለማግኘት በየቀኑ ይመለሱ','Rewards':'ሽልማቶች','Claim reward':'ሽልማት ጠይቅ','No rewards yet.':'እስካሁን ሽልማት የለም።','Check back soon.':'በቅርቡ ይመለሱ።','Top points':'ከፍተኛ ነጥብ','No one yet.':'እስካሁን ማንም የለም።','Be the first!':'የመጀመሪያው ይሁኑ!',\n'Promo code':'የፕሮሞ ኮድ','Got a code from our channel? Enter it here.':'ከቻናላችን ኮድ አግኝተዋል? እዚህ ያስገቡ።','Redeem':'ተጠቀም','Enter a code first.':'መጀመሪያ ኮድ ያስገቡ።','Invalid code.':'ልክ ያልሆነ ኮድ።','This code has expired.':'ይህ ኮድ ጊዜው አልፏል።','You already used this code.':'ይህንን ኮድ ቀድሞ ተጠቅመዋል።','This code has reached its limit.':'ይህ ኮድ ገደቡ ላይ ደርሷል።',\n'Friends you invited':'የጋበዟቸው ጓደኞች','Share with friends':'ለጓደኞች አጋራ','Copy link':'ሊንኩን ቅዳ','Link copied':'ሊንኩ ተቀድቷል','Copied':'ተቀድቷል','Send your link to a friend':'ሊንክዎን ለጓደኛ ይላኩ','Your friend joins our channels and passes verification':'ጓደኛዎ ቻናሎቻችንን ተቀላቅሎ ማረጋገጫውን ያልፋል','Top inviters':'ከፍተኛ ጋባዦች',\n'+ Add task':'+ ተግባር ጨምር','subscribers you can get':'ማግኘት የሚችሉት ተመዝጋቢዎች','Channel or group username':'የቻናል ወይም ግሩፕ ተጠቃሚ ስም','How many subscribers?':'ስንት ተመዝጋቢዎች?','Total:':'ጠቅላላ፦','Next':'ቀጣይ','I added it':'ጨምሬዋለሁ','Cancel':'ሰርዝ','Join':'ተቀላቀል','Verify':'አረጋግጥ','Completed':'ተጠናቋል','Your task':'የእርስዎ ተግባር','Delete':'አጥፋ','No tasks yet.':'እስካሁን ተግባር የለም።','You had already joined. No points.':'ቀደም ብለው ተቀላቅለዋል። ነጥብ የለም።','Enter a valid username':'ትክክለኛ ተጠቃሚ ስም ያስገቡ','Task added':'ተግባር ተጨምሯል','Removed':'ተወግዷል','Saved':'ተቀምጧል',\n'Join first, then tap Verify.':'መጀመሪያ ይቀላቀሉ፣ ከዚያ አረጋግጥን ይጫኑ።','Tap Join first, then Verify.':'መጀመሪያ ተቀላቀልን ይጫኑ፣ ከዚያ አረጋግጥን።','This task is finished.':'ይህ ተግባር ተጠናቋል።','You already completed this task.':'ይህንን ተግባር ቀድሞ ጨርሰዋል።','This is your own task.':'ይህ የእርስዎ ተግባር ነው።',\n'Daily ad limit reached. Come back tomorrow.':'የዕለቱ የማስታወቂያ ገደብ ደርሷል። ነገ ይመለሱ።','Tap \"Watch an ad\" first.':'መጀመሪያ \"ማስታወቂያ ይመልከቱ\" ን ይጫኑ።','Finish watching the ad in the bot first.':'መጀመሪያ ማስታወቂያውን በቦቱ ውስጥ ይጨርሱ።','You already checked in today. Come back tomorrow!':'ዛሬ ተመዝግበዋል። ነገ ይመለሱ!','Watch the full ad to earn points.':'ነጥብ ለማግኘት ማስታወቂያውን ሙሉ ይመልከቱ።','Ad could not load. Try again.':'ማስታወቂያው አልተጫነም። እንደገና ይሞክሩ።',\n'Not enough points yet.':'ነጥብዎ በቂ አይደለም።','Not enough points.':'ነጥብዎ በቂ አይደለም።','Reward not found':'ሽልማቱ አልተገኘም','Open this app from Telegram':'ይህንን መተግበሪያ ከቴሌግራም ይክፈቱ','Join our channels to continue.':'ለመቀጠል ቻናሎቻችንን ይቀላቀሉ።','Admins only':'አድሚኖች ብቻ','The app is under maintenance. Please come back soon.':'መተግበሪያው በጥገና ላይ ነው። በቅርቡ ይመለሱ።',\n'My account':'የእኔ አካውንት','No username':'ተጠቃሚ ስም የለም','Points':'ነጥቦች','Invites':'ግብዣዎች','Ads watched':'የታዩ ማስታወቂያዎች','Name':'ስም','Username':'ተጠቃሚ ስም','Telegram ID':'የቴሌግራም መታወቂያ','Joined':'የተቀላቀሉበት','Points rank':'የነጥብ ደረጃ','Invites rank':'የግብዣ ደረጃ','Ads watched (total)':'የታዩ ማስታወቂያዎች (ጠቅላላ)','Tasks completed':'የተጠናቀቁ ተግባራት','Invited by':'የጋበዘዎት','My claims':'የእኔ ጥያቄዎች','Sent to admin':'ለአድሚን ተልኳል','No claims yet.':'እስካሁን ጥያቄ የለም።','Waiting for approval':'ማረጋገጫ በመጠበቅ ላይ','Approved':'ጸድቋል','Rejected':'ውድቅ ተደርጓል','Language':'ቋንቋ',\n'Claim sent!':'ጥያቄው ተልኳል!','The admin will review your claim. You will get the decision from the bot.':'አድሚኑ ጥያቄዎን ይመለከታል። ውሳኔውን ከቦቱ ያገኛሉ።','To receive your reward, contact the admin:':'ሽልማትዎን ለመቀበል አድሚኑን ያነጋግሩ፦','Close':'ዝጋ',\n'Control center':'መቆጣጠሪያ','Users':'ተጠቃሚዎች','Manage':'አስተዳድር','Emoji':'ኢሞጂ','Settings':'ቅንብሮች','Claims':'ጥያቄዎች',\n'Add reward':'ሽልማት ጨምር','Title':'ርዕስ','Description':'መግለጫ','Points price (minimum)':'የነጥብ ዋጋ (ዝቅተኛ)','Points a user must reach to claim (optional)':'ለመጠየቅ ተጠቃሚው ሊደርስበት የሚገባ ነጥብ (አማራጭ)','Invites needed (0 = no invites needed)':'የሚያስፈልግ ግብዣ (0 = ግብዣ አያስፈልግም)','Photo link (https) or Telegram file_id':'የፎቶ ሊንክ (https) ወይም የቴሌግራም file_id','Save reward':'ሽልማቱን አስቀምጥ',\n'Required channels':'አስገዳጅ ቻናሎች','Channel or group username (bot must be admin)':'የቻናል ወይም ግሩፕ ተጠቃሚ ስም (ቦቱ አድሚን መሆን አለበት)','Add required channel':'አስገዳጅ ቻናል ጨምር','Post Top 3 to channel':'ምርጥ 3ቱን ለቻናል ለጥፍ','Add task':'ተግባር ጨምር','How many subscribers are needed?':'ስንት ተመዝጋቢዎች ያስፈልጋሉ?','Save task':'ተግባሩን አስቀምጥ',\n'Broadcast':'ለሁሉም መልእክት','Bot':'ቦት','Channel':'ቻናል','Message':'መልእክት','Button text (empty = no button)':'የአዝራር ጽሑፍ (ባዶ = አዝራር የለም)','Button style':'የአዝራር ዘይቤ','Button custom emoji ID':'የአዝራር ብጁ ኢሞጂ መታወቂያ','Button link (empty = open the app)':'የአዝራር ሊንክ (ባዶ = መተግበሪያውን ክፈት)','Send':'ላክ','success (green)':'ስኬት (አረንጓዴ)','primary (blue)':'ዋና (ሰማያዊ)','danger (red)':'አደጋ (ቀይ)','default':'መደበኛ','Send this message to ALL bot users?':'ይህ መልእክት ለሁሉም የቦት ተጠቃሚዎች ይላክ?','Post this to the channels?':'ይህ ለቻናሎቹ ይለጠፍ?','Write a message first':'መጀመሪያ መልእክት ይጻፉ',\n'Promo codes':'የፕሮሞ ኮዶች','Code (leave empty for a random one)':'ኮድ (ለዘፈቀደ ባዶ ይተዉ)','Max uses (0 = unlimited)':'ከፍተኛ አጠቃቀም (0 = ገደብ የለም)','Expires after hours (0 = never)':'ከሰዓታት በኋላ ያበቃል (0 = በጭራሽ)','Create code':'ኮድ ፍጠር',\n'Emoji animation':'የኢሞጂ እንቅስቃሴ','Applies to all users. 0 = still, higher = faster':'ለሁሉም ተጠቃሚዎች ይሠራል። 0 = ቋሚ፣ ከፍ ሲል = ፈጣን','Premium emoji':'ፕሪሚየም ኢሞጂ','Send /emojiid with a premium emoji to the bot, then paste the number here. Empty = no icon.':'/emojiid ን ከፕሪሚየም ኢሞጂ ጋር ለቦቱ ይላኩ፣ ከዚያ ቁጥሩን እዚህ ይለጥፉ። ባዶ = አዶ የለም።','Save emoji':'ኢሞጂ አስቀምጥ','An emoji ID must be numbers only':'የኢሞጂ መታወቂያ ቁጥር ብቻ መሆን አለበት',\n'Reward':'ሽልማት','Watch ad':'ማስታወቂያ ተመልከት','Done':'ተጠናቋል','Streak':'ተከታታይ','Banned':'የታገደ','1st place':'1ኛ ደረጃ','2nd place':'2ኛ ደረጃ','3rd place':'3ኛ ደረጃ','Bot task':'የቦት ተግባር','Share':'አጋራ','Copy':'ቅዳ','Add':'ጨምር','Open link':'ሊንክ ክፈት',\n'Ads':'ማስታወቂያዎች','Points for one ad':'ለአንድ ማስታወቂያ ነጥብ','Points for each invited friend':'ለእያንዳንዱ ለተጋበዘ ጓደኛ ነጥብ','Max ads per user per day':'በቀን ለአንድ ተጠቃሚ ከፍተኛ ማስታወቂያ','Check-in: points for day 1':'ተመዝግቦ መግባት፦ ለ1ኛ ቀን ነጥብ','Check-in: extra points for each next day':'ተመዝግቦ መግባት፦ ለእያንዳንዱ ቀጣይ ቀን ተጨማሪ ነጥብ','Check-in: bonus stops growing after day':'ተመዝግቦ መግባት፦ ጉርሻ ማደግ የሚያቆመው ከቀን በኋላ','User tasks':'የተጠቃሚ ተግባራት','Points needed to add a task':'ተግባር ለመጨመር የሚያስፈልግ ነጥብ','Price of 1 subscriber (points)':'የ1 ተመዝጋቢ ዋጋ (ነጥብ)','Points a user earns per join (user tasks)':'ተጠቃሚ ለእያንዳንዱ መቀላቀል የሚያገኘው ነጥብ (የተጠቃሚ ተግባራት)','Channel posts':'የቻናል ልጥፎች','Post new tasks to channel':'አዲስ ተግባራትን ለቻናል ለጥፍ','Post new promo codes to channel':'አዲስ የፕሮሞ ኮዶችን ለቻናል ለጥፍ','App':'መተግበሪያ','Maintenance mode':'የጥገና ሁነታ','ON = only admins can open the app':'በርቷል = አድሚኖች ብቻ መክፈት ይችላሉ','Maintenance message':'የጥገና መልእክት','Save settings':'ቅንብሮችን አስቀምጥ',\n'Add / subtract points':'ነጥብ ጨምር / ቀንስ','User ID or @username':'የተጠቃሚ መታወቂያ ወይም @ተጠቃሚስም','Find user':'ተጠቃሚ ፈልግ','Points to add or subtract':'የሚጨመር ወይም የሚቀነስ ነጥብ','+ Add':'+ ጨምር','- Subtract':'- ቀንስ','Enter how many points':'ስንት ነጥብ እንደሆነ ያስገቡ','Enter a user ID or @username.':'የተጠቃሚ መታወቂያ ወይም @ተጠቃሚስም ያስገቡ።','User not found. They must have opened the bot at least once.':'ተጠቃሚው አልተገኘም። ቦቱን ቢያንስ አንድ ጊዜ ከፍተው መሆን አለበት።','Find a user first.':'መጀመሪያ ተጠቃሚ ይፈልጉ።','Enter how many points (1 to 1000000).':'ስንት ነጥብ እንደሆነ ያስገቡ (ከ1 እስከ 1000000)።',\n'Pending claims':'በመጠባበቅ ላይ ያሉ ጥያቄዎች','No pending claims.':'በመጠባበቅ ላይ ያለ ጥያቄ የለም።','Proof photos (1 to 3)':'የማረጋገጫ ፎቶዎች (ከ1 እስከ 3)','Reason (only if you reject)':'ምክንያት (ውድቅ ካደረጉ ብቻ)','✓ Approve':'✓ አጽድቅ','✕ Reject':'✕ ውድቅ አድርግ','Recent decisions':'የቅርብ ውሳኔዎች','Add 1 to 3 proof photos first':'መጀመሪያ ከ1 እስከ 3 የማረጋገጫ ፎቶዎች ያክሉ','Add 1 to 3 proof photos.':'ከ1 እስከ 3 የማረጋገጫ ፎቶዎች ያክሉ።','Max 3 photos':'ቢበዛ 3 ፎቶዎች','Could not read that picture':'ይህን ሥዕል ማንበብ አልተቻለም','Off (still)':'ጠፍቷል (ቋሚ)','Slight':'ትንሽ','Medium':'መካከለኛ','Full':'ሙሉ','Approve and post to the channel?':'አጽድቀው ለቻናሉ ይለጥፉ?','Reject this claim and return the points?':'ይህን ጥያቄ ውድቅ አድርገው ነጥቡን ይመልሱ?','Claim rejected. Points returned.':'ጥያቄው ውድቅ ተደርጓል። ነጥቡ ተመልሷል።','This claim was already handled.':'ይህ ጥያቄ ቀደም ብሎ ተስተናግዷል።','Could not post to the channel. Check that the bot is admin there and try again.':'ወደ ቻናሉ መለጠፍ አልተቻለም። ቦቱ እዚያ አድሚን መሆኑን ያረጋግጡ እና እንደገና ይሞክሩ።','Add a required channel first':'መጀመሪያ አስገዳጅ ቻናል ያክሉ','Approved. No channel to post to.':'ጸድቋል። ለመለጠፍ ቻናል የለም።','The proof must be 1 to 3 pictures (JPEG, not too big).':'ማስረጃው ከ1 እስከ 3 ሥዕሎች (JPEG፣ በጣም ትልቅ ያልሆነ) መሆን አለበት።'\n};\nconst AMP=[\n[/^(Point|Points) earned$/,()=>'ነጥብ አግኝተዋል'],\n[/^(\\d+) day streak\\. Come back tomorrow!$/,m=>`${m[1]} ቀን ተከታታይ። ነገ ይመለሱ!`],\n[/^Collect (\\d+) points?$/,m=>`${m[1]} ነጥብ ሰብስብ`],\n[/^Watch an ad, get (\\d+) points?$/,m=>`ማስታወቂያ ይመልከቱ፣ ${m[1]} ነጥብ ያግኙ`],\n[/^Come back tomorrow for \\+(\\d+)$/,m=>`ለ +${m[1]} ነገ ይመለሱ`],\n[/^Check in \\+(\\d+)$/,m=>`ተመዝገብ +${m[1]}`],\n[/^Day (\\d+)$/,m=>`ቀን ${m[1]}`],\n[/^Join (.+)$/,m=>`${m[1]} ይቀላቀሉ`],\n[/^Contact (@.+)$/,m=>`${m[1]} ን ያነጋግሩ`],\n[/^(?:(\\d+) more points?)?(?: \\+ )?(?:(\\d+) more invites?)? needed$/,m=>[m[1]?`${m[1]} ተጨማሪ ነጥብ`:'',m[2]?`${m[2]} ተጨማሪ ግብዣ`:''].filter(Boolean).join(' + ')+' ያስፈልጋል'],\n[/^Points (\\d+) \\/ (\\d+)$/,m=>`ነጥብ ${m[1]} / ${m[2]}`],\n[/^Invites (\\d+) \\/ (\\d+)$/,m=>`ግብዣዎች ${m[1]} / ${m[2]}`],\n[/^(\\d+) pts$/,m=>`${m[1]} ነጥብ`],\n[/^(.*) \\(you\\)$/,m=>`${m[1]} (እርስዎ)`],\n[/^Earn (\\d+) points per friend$/,m=>`ለእያንዳንዱ ጓደኛ ${m[1]} ነጥብ ያግኙ`],\n[/^\\+(\\d+) points per friend$/,m=>`+${m[1]} ነጥብ ለእያንዳንዱ ጓደኛ`],\n[/^You get (\\d+) points$/,m=>`${m[1]} ነጥብ ያገኛሉ`],\n[/^(\\d+) invites$/,m=>`${m[1]} ግብዣዎች`],\n[/^(\\d+) open now$/,m=>`አሁን ${m[1]} ክፍት`],\n[/^1 subscriber = (\\d+) points$/,m=>`1 ተመዝጋቢ = ${m[1]} ነጥብ`],\n[/^of your (\\d+) points$/,m=>`ከእርስዎ ${m[1]} ነጥብ`],\n[/^Make @(.+) an admin$/,m=>`@${m[1]} ን አድሚን ያድርጉ`],\n[/^Add the bot as admin in (.+), then tap below\\. (\\d+) subscribers for (\\d+) points\\.$/,m=>`ቦቱን በ${m[1]} ላይ አድሚን አድርገው ይጨምሩት፣ ከዚያ ከታች ይጫኑ። ${m[2]} ተመዝጋቢዎች ለ ${m[3]} ነጥብ።`],\n[/^(\\d+) \\/ (\\d+) subscribers$/,m=>`${m[1]} / ${m[2]} ተመዝጋቢዎች`],\n[/^You need (\\d+)\\+ points to add a task$/,m=>`ተግባር ለመጨመር ${m[1]}+ ነጥብ ያስፈልግዎታል`],\n[/^Choose 1 to (\\d+) subscribers$/,m=>`ከ1 እስከ ${m[1]} ተመዝጋቢዎች ይምረጡ`],\n[/^(\\d+) points returned$/,m=>`${m[1]} ነጥብ ተመልሷል`],\n[/^You need (\\d+) invited friends \\(you have (\\d+)\\)\\.$/,m=>`${m[1]} የተጋበዙ ጓደኞች ያስፈልግዎታል (ያሉዎት ${m[2]})።`],\n[/^(\\d+) users$/,m=>`${m[1]} ተጠቃሚዎች`],\n[/^(\\d+) points(?: · (\\d+) invites)?$/,m=>`${m[1]} ነጥብ`+(m[2]?` · ${m[2]} ግብዣዎች`:'')],\n[/^\\+(\\d+) points · (\\d+) \\/ (\\S+) joined$/,m=>`+${m[1]} ነጥብ · ${m[2]} / ${m[3]} ተቀላቅለዋል`],\n[/^Claims \\((\\d+)\\)$/,m=>`ጥያቄዎች (${m[1]})`],\n[/^Points: (\\d+)$/,m=>`ነጥብ፦ ${m[1]}`],\n[/^(\\d+) \\/ 3 photos$/,m=>`${m[1]} / 3 ፎቶዎች`],\n[/^Invites: (\\d+) · Balance now: (\\d+)$/,m=>`ግብዣዎች፦ ${m[1]} · አሁን ያለው ሒሳብ፦ ${m[2]}`],\n[/^Done\\. (.*) now has (\\d+) points$/,m=>`ተጠናቋል። የ${m[1]} ሒሳብ አሁን ${m[2]} ነጥብ ነው`],\n[/^Posted to (\\d+) of (\\d+) channels$/,m=>`ከ${m[2]} ቻናሎች ውስጥ ለ${m[1]} ተለጥፏል`]\n];\nfunction tr(s){if(LANG!=='am'||!s)return s;const k=s.trim();if(!k)return s;let r=AM[k];if(r===undefined)for(const[re,f]of AMP){const m=k.match(re);if(m){r=f(m);break}}return r===undefined?s:s.replace(k,()=>r)}\nfunction trNode(x){if(LANG!=='am')return;if(x.nodeType===3){const r=tr(x.data);if(r!==x.data)x.data=r;return}if(x.nodeType!==1||/^(SCRIPT|STYLE|TEXTAREA)$/.test(x.tagName))return;\n  const w=document.createTreeWalker(x,NodeFilter.SHOW_TEXT),a=[];let t;while(t=w.nextNode())a.push(t);a.forEach(t=>{if(t.parentNode&&/^(SCRIPT|STYLE|TEXTAREA)$/.test(t.parentNode.tagName))return;const r=tr(t.data);if(r!==t.data)t.data=r});\n  (x.matches&&x.matches('[placeholder]')?[x]:[]).concat([...x.querySelectorAll('[placeholder]')]).forEach(i=>{const p=i.getAttribute('placeholder'),r=tr(p);if(r!==p)i.setAttribute('placeholder',r)})}\nnew MutationObserver(ms=>{if(LANG!=='am')return;ms.forEach(m=>{if(m.type==='characterData')trNode(m.target);else m.addedNodes.forEach(trNode)})}).observe(document.body,{childList:true,subtree:true,characterData:true});\ndocument.documentElement.lang=LANG;trNode(document.body);\nfunction setLang(l){LANG=l;try{localStorage.setItem('lang',l)}catch(e){}document.documentElement.lang=l;render();trNode(document.body);run(load)}\nconst langBox=()=>`<div class=\"card\"><div class=\"row\"><b>Language</b><div class=\"seg\" style=\"margin:0;min-width:190px\"><button class=\"${LANG==='en'?'on':''}\" onclick=\"setLang('en')\">English</button><button class=\"${LANG==='am'?'on':''}\" onclick=\"setLang('am')\">አማርኛ</button></div></div></div>`;\n\nif(!tg||!tg.initData){\n  $('#app').innerHTML=`<div class=\"center\"><div>${tile('send','g1').replace('ico','ico\" style=\"width:64px;height:64px;margin:0 auto 16px')}<h2 style=\"justify-content:center;margin:0 0 6px\">Open this app in Telegram</h2><p class=\"mut\">Start the bot and tap the app button. This page does not work in a normal browser.</p></div></div>`;\n  throw new Error('Not inside Telegram');\n}\ntg.ready();tg.expand();\n{const u=(tg.initDataUnsafe&&tg.initDataUnsafe.user)||{};$('#spn').textContent=[u.first_name,u.last_name].filter(Boolean).join(' ')||'friend';$('#sp').classList.add('show')}\ntry{tg.setHeaderColor('#101010');tg.setBackgroundColor('#101010');tg.setBottomBarColor&&tg.setBottomBarColor('#101010')}catch(e){}\nconst ref=String(new URLSearchParams(location.search).get('ref')||(tg.initDataUnsafe&&tg.initDataUnsafe.start_param)||'').replace('ref_','');\nasync function api(p,m='GET',b){\n  const r=await fetch('/api/'+p,{method:m,headers:{'Content-Type':'application/json','x-init':tg.initData,'x-ref':ref,'x-lang':LANG},body:b?JSON.stringify(b):undefined});\n  const j=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(j.error||'Something went wrong');e.maint=!!j.maintenance;if(j.need_join){e.gate=true;E=j.emojis||{};showGate(j.need_join)}if(j.banned){E=j.emojis||{};showBan(j.error)}throw e}return j}\nfunction showBan(m){$('#nav').innerHTML='';$('#app').innerHTML=`<div class=\"center\"><div><span class=\"ico g6 big\">${ic('ban')}</span><h2 style=\"justify-content:center;margin:0 0 8px\">You are banned</h2><p class=\"mut\">${esc(m)}</p></div></div>`}\nfunction showGate(list){$('#ov').style.display='none';$('#nav').innerHTML='';$('#app').innerHTML=`<div class=\"center\"><div style=\"width:100%;max-width:360px\"><span class=\"ico big\">${ic('send')}</span><h2 style=\"justify-content:center;margin:0 0 6px\">One step left</h2><p class=\"mut\">Join to open the app.</p>\n${list.map(c=>`<button class=\"soft full\" style=\"margin-bottom:8px\" onclick=\"go('https://t.me/${esc(c.channel.slice(1))}')\">${ic('out')} Join ${esc(c.title)}</button>`).join('')}\n<button class=\"full\" style=\"margin-top:8px\" onclick=\"load().catch(e=>toast(e.gate?'Join all channels first':e.message))\">${ic('check')} I joined</button></div></div>`}\nfunction showMaint(m){$('#nav').innerHTML='';$('#app').innerHTML=`<div class=\"center\"><div><span class=\"ico g4\" style=\"width:64px;height:64px;margin:0 auto 16px\">${ic('set')}</span><h2 style=\"justify-content:center;margin:0 0 8px\">Under maintenance</h2><p class=\"mut\">${esc(m)}</p><button onclick=\"location.reload()\">Try again</button></div></div>`}\nlet tt;function toast(t){const e=$('#toast');e.textContent=t;e.style.display='block';clearTimeout(tt);tt=setTimeout(()=>e.style.display='none',2800)}\nfunction win(n,msg){const o=$('#ov');o.className='pop';o.style.display='grid';\n  o.innerHTML=`<div class=\"win\"><div class=\"coin\">+${n}</div><h2>${n==1?'Point':'Points'} earned</h2><p class=\"mut\">${esc(msg)}</p><button class=\"full\" onclick=\"$('#ov').style.display='none'\">Continue</button></div>`;\n  tg.HapticFeedback&&tg.HapticFeedback.notificationOccurred('success')}\nconst run=async f=>{try{await f()}catch(e){if(e.gate||document.querySelector('.ico.big'))return;e.maint?showMaint(e.message):toast(e.message)}};\nconst go=u=>{try{/^https:\\/\\/t\\.me\\//.test(u)?tg.openTelegramLink(u):tg.openLink(u)}catch(e){window.location.href=u}};\nconst GR=['g1','g2','g3','g4','g5'];\nconst img=(id,i=0,icon='gift')=>id?`<img class=\"ph\" src=\"/img/${id}\" alt=\"\">`:`<div class=\"noimg ${GR[i%5]}\">${ic(icon)}</div>`;\nlet S={},A=null,PR=null,tab='home',first=true;\n\nasync function load(){S=await api('home');E=S.emojis||{};if(tab==='admin'&&!S.admin)tab='home';if(tab==='admin')A=await api('admin/data');if(tab==='profile')PR=await api('profile');render();\n  if(first&&tab==='home'){first=false;const e=$('.hero2 .n');if(e){const to=S.points,t0=performance.now();(function f(t){const k=Math.min(1,(t-t0)/700);e.textContent=Math.round(to*(1-Math.pow(1-k,3)));if(k<1)requestAnimationFrame(f)})(t0)}}}\nconst open_tasks=()=>(S.tasks||[]).filter(t=>!t.done&&!t.mine&&!t.already).length;\nlet shown;\nfunction render(){\n  if(shown!==tab){shown=tab;const a=$('#app');if(a.classList){a.classList.remove('enter');void a.offsetWidth;a.classList.add('enter')}}\n  $('#brand').style.display=tab==='home'?'':'none';const bp=$('#bpts');if(bp)bp.innerHTML=ic('star')+' '+S.points;\n  const keep={};document.querySelectorAll('#app .pe[data-done],#nav .pe[data-done]').forEach(e=>{if(e.dataset.m==animLvl())(keep[e.dataset.e]=keep[e.dataset.e]||[]).push(e)});\n  $('#nav').innerHTML=[['home','Home','home'],['tasks','Tasks','tasks'],['invite','Invite','users'],['profile','Profile','user'],...(S.admin?[['admin','Admin','shield']]:[])].map(([k,l,i])=>`<button class=\"${tab===k?'on':''}\" onclick=\"tab='${k}';run(load)\">${ic(i)}${l}${k==='tasks'&&open_tasks()?`<em class=\"badge\">${open_tasks()}</em>`:''}</button>`).join('');\n  $('#app').innerHTML=tab==='home'?home():tab==='tasks'?tasks():tab==='invite'?invite():tab==='profile'?profile():admin();if(tab==='admin')fold();\n  document.querySelectorAll('#app .pe,#nav .pe').forEach(n=>{const o=keep[n.dataset.e]&&keep[n.dataset.e].pop();if(o){n.replaceWith(o);const m=o.querySelector('video');m&&m.play().catch(()=>{})}});scrollTo(0,0)}\nconst OPEN=new Set();\nfunction fold(){document.querySelectorAll('section[data-s=\"manage\"]').forEach(sec=>{let d;[...sec.children].forEach(c=>{if(c.tagName==='H2'){const el=document.createElement('details'),sm=document.createElement('summary');sm.append(...c.childNodes);el.append(sm);const k=sm.textContent.trim();el.open=OPEN.has(k);el.ontoggle=()=>el.open?OPEN.add(k):OPEN.delete(k);c.replaceWith(el);d=el}else if(d)d.append(c)})})}\nconst setAnim=l=>run(async()=>{l=normLvl(l);await api('admin/settings','POST',{emoji_anim:l});toast('Emoji animation: '+lvlName(l));await load()})\nconst medal=i=>i<3&&E['medal'+(i+1)]?ic('medal'+(i+1)):'#'+(i+1);\nconst board=(t,i,g,rows,val)=>`<h2>${tile(i,g)} ${t}</h2>`+(rows.length?`<div class=\"card\" style=\"padding:4px 14px\">`+rows.map((u,k)=>`<div class=\"row\" style=\"padding:11px 0;${k?'border-top:1px solid var(--line)':''}\"><div class=\"head\"><b style=\"min-width:34px\">${medal(k)}</b><b>${esc(u.name||'User')}${String(u.id)===String(S.me)?' (you)':''}</b></div><span class=\"pill\">${val(u)}</span></div>`).join('')+`</div>`:`<div class=\"empty\">${tile(i,g)}No one yet.<br>Be the first!</div>`);\nfunction checkin(){const c=S.checkin;if(!c)return '';const pts=n=>c.base+(Math.min(n,c.max)-1)*c.step;\n  const ref=c.done_today?c.streak:c.streak+1,b0=Math.floor((Math.max(ref,1)-1)/7)*7+1;\n  const days=[0,1,2,3,4,5,6].map(i=>b0+i).map(d=>{const done=d<=c.streak,now=!c.done_today&&d===c.streak+1;\n    return `<div class=\"day ${done?'done':now?'now':''}\"><div class=\"dot\">${done?(ic('check')||'&#10003;'):'+'+pts(d)}</div><span>Day ${d}</span></div>`}).join('');\n  return `<div class=\"card ck\"><div class=\"row\"><div class=\"head\">${tile('star','g4')}<div><b style=\"font-size:17px\">Daily check-in</b><div class=\"mut\">Come back every day for more</div></div></div><span class=\"pill\">${ic('fire')} ${c.streak}</span></div>\n<div class=\"days\">${days}</div>\n<button class=\"full ${c.done_today?'soft':'ok'}\" ${c.done_today?'disabled':''} onclick=\"run(doCheckin)\">${c.done_today?'Come back tomorrow for +'+pts(c.streak+1):'Check in +'+pts(c.streak+1)}</button></div>`}\nasync function doCheckin(){const r=await api('checkin','POST');await load();win(r.points,r.streak+' day streak. Come back tomorrow!')}\nconst promoCard=()=>`<div class=\"card\"><div class=\"head\">${tile('gift','g3')}<div><b style=\"font-size:17px\">Promo code</b><div class=\"mut\">Got a code from our channel? Enter it here.</div></div></div>\n<div class=\"row\" style=\"gap:8px;margin-top:12px\"><input id=\"pc\" placeholder=\"CODE\" autocapitalize=\"characters\" style=\"margin:0;flex:1;text-transform:uppercase\"><button onclick=\"run(redeem)\">Redeem</button></div></div>`;\nasync function redeem(){const r=await api('promo','POST',{code:v('pc')});await load();win(r.points,'Promo code redeemed.')}\nfunction home(){return `\n${S.maintenance?`<div class=\"card\" style=\"border-color:var(--red)\"><b>Maintenance mode is ON</b><div class=\"mut\">Only admins can use the app right now.</div></div>`:''}\n<div class=\"hero2\"><small>${ic('star')} Your points</small><div class=\"n\">${S.points}</div>\n${S.ad_pending||S.ad_started?`<div class=\"btns\"><button class=\"light\" onclick=\"run(collectNow)\">${ic('star')} Collect ${S.ad_points} point</button><button class=\"dark\" onclick=\"run(watch)\">${ic('play')} Open ad again</button></div>`:`<button class=\"dark full\" onclick=\"run(watch)\">${ic('play')} Watch an ad, get ${S.ad_points} point</button>`}\n<div class=\"meter\"><i style=\"width:${Math.min(100,S.ad_limit?S.ads_today/S.ad_limit*100:0)}%\"></i></div><div class=\"meta\"><span>Ads today</span><b>${S.ads_today} / ${S.ad_limit}</b></div></div>\n${checkin()}\n<h2>${tile('gift','g2')} Rewards</h2>\n${(S.rewards||[]).length?(S.rewards||[]).map((r,i)=>{const mi=r.min_invites||0,need=Math.max(r.cost,r.min_points||0),np=Math.max(0,need-S.points),ni=Math.max(0,mi-S.invites),ok=!np&&!ni,pc=Math.min(100,S.points/need*100),pi=mi?Math.min(100,S.invites/mi*100):100;\nconst lbl=ok?ic('gift')+' Claim reward':[np?np+' more points':'',ni?ni+' more invites':''].filter(Boolean).join(' + ')+' needed';\nreturn `<div class=\"card\">${r.image?`<img class=\"ph\" src=\"/rimg/${r.id}\" alt=\"\" onerror=\"this.remove()\">`:img(r.image_id,i)}\n<div class=\"row\"><b style=\"font-size:16px\">${esc(r.title)}</b><span><span class=\"pill\">${ic('star')}${r.cost}</span>${mi?` <span class=\"pill\">${ic('users')}${mi}</span>`:''}</span></div>\n<div class=\"mut\" style=\"margin-top:4px\">${esc(r.body)}</div>\n<div class=\"mut\" style=\"margin-top:8px\">Points ${Math.min(S.points,need)} / ${need}</div><div class=\"bar\"><i style=\"width:${pc}%\"></i></div>\n${mi?`<div class=\"mut\">Invites ${Math.min(S.invites,mi)} / ${mi}</div><div class=\"bar\"><i style=\"width:${pi}%\"></i></div>`:''}\n<button class=\"full ${ok?'ok':'soft'}\" ${ok?'':'disabled'} onclick=\"run(()=>claim(${r.id}))\">${lbl}</button></div>`}).join('')\n:`<div class=\"empty\">${tile('gift','g2')}No rewards yet.<br>Check back soon.</div>`}\n${board('Top points','star','g4',S.top_points||[],u=>u.points+' pts')}`}\nfunction invite(){\n  const link=`https://t.me/${S.bot}?start=ref_${S.me}`;\n  return `<div class=\"bar2\"><div class=\"tt\"><b>Invite ${ic('users')}</b><small>Earn ${S.invite_points} points per friend</small></div><span class=\"pill\">${ic('users')} ${S.invites}</span></div>\n<div class=\"card inv\"><div class=\"mut\">Friends you invited</div><div class=\"num\">${S.invites}</div><span class=\"pill\">+${S.invite_points} points per friend</span></div>\n<div class=\"card\"><div class=\"link\">${link}</div><button class=\"full\" onclick=\"tg.openTelegramLink('https://t.me/share/url?url='+encodeURIComponent('${link}'))\">${ic('share')} Share with friends</button>\n<button class=\"soft full\" style=\"margin-top:8px\" onclick=\"navigator.clipboard.writeText('${link}').then(()=>toast('Link copied'))\">${ic('copy')} Copy link</button></div>\n<div class=\"card\">${['Send your link to a friend','Your friend joins our channels and passes verification','You get '+S.invite_points+' points'].map((t,i)=>`<div class=\"step\"><i>${i+1}</i><span>${t}</span></div>`).join('')}</div>\n${board('Top inviters','users','g3',(S.top_invites||[]).slice(0,3),u=>u.invites+' invites')}`}\nlet AT={step:0,name:'',count:''};\nfunction addBox(){const u=S.user_task,max=Math.floor(S.points/u.cost);\n  if(!AT.step||S.points<u.min||max<1)return '';\n  return `<div class=\"card\">${AT.step===1?`<div class=\"quota\"><b>${max}</b><span>subscribers you can get<br>1 subscriber = ${u.cost} points</span></div>\n<label>Channel or group username</label><input id=\"un\" placeholder=\"@mychannel\" value=\"${esc(AT.name)}\">\n<label>How many subscribers?</label><input id=\"cnt\" type=\"number\" min=\"1\" max=\"${max}\" inputmode=\"numeric\" value=\"${esc(AT.count)}\" oninput=\"$('#cost').textContent=(Math.floor(this.value)||0)*${u.cost}\">\n<div class=\"mut\" style=\"margin-bottom:10px\">Total: <b id=\"cost\">${(Number(AT.count)||0)*u.cost}</b> of your ${S.points} points</div><button class=\"full\" onclick=\"nextTask()\">Next</button>`\n  :`<b>Make @${esc(S.bot)} an admin</b><div class=\"mut\" style=\"margin:6px 0 12px\">Add the bot as admin in ${esc(AT.name)}, then tap below. ${AT.count} subscribers for ${AT.count*u.cost} points.</div><button class=\"full\" onclick=\"run(createTask)\">${ic('check')} I added it</button>`}\n<button class=\"soft full\" style=\"margin-top:8px\" onclick=\"AT={step:0,name:'',count:''};render()\">Cancel</button></div>`}\nfunction startAdd(){const u=S.user_task,need=Math.max(u.min,u.cost);if(S.points<need)return toast('You need '+need+'+ points to add a task');AT.step=1;render()}\nfunction nextTask(){const n=v('un').trim().replace(/^https?:\\/\\/t\\.me\\/|^@/,''),c=Math.floor(Number(v('cnt'))),max=Math.floor(S.points/S.user_task.cost);\n  if(!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(n))return toast('Enter a valid username');if(!(c>=1&&c<=max))return toast('Choose 1 to '+max+' subscribers');AT={step:2,name:'@'+n,count:c};render()}\nasync function createTask(){await api('mytask','POST',{username:AT.name,count:AT.count});AT={step:0,name:'',count:''};toast('Task added');await load()}\nconst removeTask=id=>run(async()=>{const r=await api('mytask/'+id,'DELETE');toast(r.refund?r.refund+' points returned':'Removed');await load()});\nfunction taskCard(t){\n  const logo=t.image_id?`<img class=\"logo\" src=\"/img/${t.image_id}\" alt=\"\">`:`<span class=\"logo letter\">${esc((t.title||'?').charAt(0))}</span>`;\n  return `<div class=\"card ${t.done?'done':''}\"><div class=\"head\">${logo}<div style=\"flex:1;min-width:0\"><b>${esc(t.title)}</b><div class=\"mut\">${esc(t.channel||'')}</div></div><span class=\"pill\">+${t.points}</span></div>\n<div class=\"row\" style=\"margin-top:12px\">${t.mine?`<span class=\"mut\">${t.slots?t.joined+' / '+t.slots+' subscribers':'Your task'}</span><button class=\"bad\" onclick=\"removeTask(${t.id})\">${ic('trash')||'Delete'}</button>`:t.done?`<span class=\"st approved\">${ic('check')} Completed</span>`:t.already?`<span class=\"mut\">You had already joined. No points.</span>`:`<button class=\"soft full\" onclick=\"run(()=>joinTask(${t.id},'${esc(t.link)}'))\">${ic('out')} Join</button>\n<button class=\"full\" onclick=\"run(()=>doTask(${t.id}))\">${ic('check')} Verify</button>`}</div></div>`}\nfunction tasks(){return `<div class=\"bar2\"><div class=\"tt\"><b>Tasks ${ic('tasks')}</b><small>${open_tasks()} open now</small></div><button onclick=\"startAdd()\">+ Add task</button></div>\n${promoCard()}\n${addBox()}\n${(S.tasks||[]).length?[...S.tasks].sort((a,b)=>((a.done||a.already)&&!a.mine?1:0)-((b.done||b.already)&&!b.mine?1:0)).map(taskCard).join(''):`<div class=\"empty\">No tasks yet.<br>Check back soon.</div>`}`}\nfunction profile(){if(!PR)return '<p class=\"mut\">Loading...</p>';const p=PR,uu=(tg.initDataUnsafe&&tg.initDataUnsafe.user)||{};\n  const row=(k,v)=>`<div class=\"row\" style=\"padding:10px 0;border-top:1px solid var(--line)\"><span class=\"mut\">${k}</span><b>${v}</b></div>`;\n  const link=`https://t.me/${S.bot}?start=ref_${S.me}`;\n  return `<div class=\"bar2\"><div class=\"tt\"><b>Profile ${ic('user')}</b><small>My account</small></div><span class=\"pill\">${ic('star')} #${p.rank_points}</span></div>\n${langBox()}\n<div class=\"card\" style=\"text-align:center\"><div style=\"position:relative;width:88px;height:88px;margin:6px auto 12px;border-radius:50%;background:linear-gradient(135deg,#ffb066,#ff8a24 55%,#e0560f);color:#101010;box-shadow:0 0 0 4px #ff8a2433,0 0 0 10px #ff8a2412;display:grid;place-items:center;font-size:36px;font-weight:800;overflow:hidden\">${esc((p.name||'U').trim().charAt(0).toUpperCase())}${uu.photo_url?`<img src=\"${esc(uu.photo_url)}\" alt=\"\" style=\"position:absolute;inset:0;width:100%;height:100%;object-fit:cover\" onerror=\"this.remove()\">`:''}</div>\n<b style=\"font-size:19px\">${esc(p.name)}</b><div class=\"mut\">${p.username?'@'+esc(p.username):'No username'}</div></div>\n<div class=\"st3\" style=\"margin-bottom:12px\">${[[p.points,'Points'],[p.invites,'Invites'],[p.ads_total,'Ads watched']].map(([n,l])=>`<div class=\"card mini\"><b>${n}</b><span>${l}</span></div>`).join('')}</div>\n<div class=\"card\" style=\"padding:4px 14px\">${row('Name',esc(p.name))}${row('Username',p.username?'@'+esc(p.username):'-')}${row('Telegram ID',esc(p.id))}${row('Joined',new Date(p.created_at).toLocaleDateString())}\n${row('Points rank','#'+p.rank_points)}${row('Invites rank',p.invites?'#'+p.rank_invites:'-')}${row('Ads today',p.ads_today+' / '+S.ad_limit)}${row('Ads watched (total)',p.ads_total)}${row('Tasks completed',p.tasks_done)}${row('Invited by',p.invited_by_name?esc(p.invited_by_name):'-')}</div>\n<h2>${tile('inbox','g4')} My claims</h2>${(p.claims||[]).length?p.claims.map(c=>`<div class=\"card\"><div class=\"row\"><b>${esc(c.title)}</b><span class=\"pill\">${ic('star')}${c.cost}</span></div><div class=\"row\" style=\"margin-top:8px\">${c.status==='approved'?'<span class=\"st approved\">Approved</span>':c.status==='rejected'?'<span class=\"st rejected\">Rejected</span>':c.needs_review?'<span class=\"st pending\">Waiting for approval</span>':'<span class=\"mut\">Sent to admin</span>'}<span class=\"mut\">${new Date(c.created_at).toLocaleDateString()}</span></div></div>`).join(''):`<div class=\"empty\">${tile('inbox','g4')}No claims yet.</div>`}`}\nasync function claim(id){await api('reward/'+id+'/claim','POST');await load();contact()}\nfunction contact(){const o=$('#ov');o.className='';o.style.display='block';\n  o.innerHTML=`<div class=\"center\"><div><span class=\"ico g3\" style=\"width:64px;height:64px;margin:0 auto 16px\">${ic('gift')}</span><h2 style=\"justify-content:center;margin:0 0 8px\">Claim sent!</h2>\n<p class=\"mut\">The admin will review your claim. You will get the decision from the bot.<br><br>To receive your reward, contact the admin:<br><b style=\"font-size:17px;color:var(--ink)\">@${esc(S.owner)}</b></p>\n<button class=\"full\" onclick=\"tg.openTelegramLink('https://t.me/${esc(S.owner)}')\">${ic('send')} Contact @${esc(S.owner)}</button>\n<button class=\"soft full\" style=\"margin-top:10px\" onclick=\"$('#ov').style.display='none'\">Close</button></div></div>`}\nasync function joinTask(id,link){const r=await api('task/'+id+'/open','POST');if(r.already){toast('You had already joined. No points.');return load()}go(link)}\nconst posted=p=>p.lost?'Posted, but premium emoji were removed. Forward the copy in your bot chat.':p.channels?'Posted to '+p.posted+' of '+p.channels+' channels':'Add a required channel first';\nconst postTop=()=>run(async()=>toast(posted(await api('admin/post-top','POST',{}))));\nasync function doTask(id){const r=await api('task/'+id,'POST');await load();win(r.points,'Task completed. Thank you for joining!')}\nconst adsLib=()=>window.adsP||(window.adsP=new Promise((ok,no)=>{const s=document.createElement('script');s.src='https://sad.adsgram.ai/js/sad.min.js';s.onload=ok;s.onerror=()=>{window.adsP=null;no(new Error('Ad could not load. Try again.'))};document.head.appendChild(s)}));\nasync function watch(){\n  const r=await api('ad/start','POST');\n  if(!r.block){tg.openTelegramLink(r.link);return setTimeout(()=>tg.close(),400)}\n  await adsLib();\n  try{await window.Adsgram.init({blockId:r.block}).show()}catch(e){throw new Error('Watch the full ad to earn points.')}\n  for(let i=0;;i++){await new Promise(z=>setTimeout(z,1500));\n    try{return await collectAd()}catch(e){if(i>=5)throw e}}}\n// Collect: the bot's /ad_done command checks the ad was really watched and then gives the points.\nasync function collectNow(){if(S.ad_pending||S.adsgram)return collectAd();const r=await api('ad/collect-link','POST');tg.openTelegramLink(r.link);setTimeout(()=>tg.close(),400)}\nasync function collectAd(){const r=await api('ad/done','POST');await load();win(r.points,'Thanks for watching the ad.')}\ndocument.addEventListener('visibilitychange',()=>{if(!document.hidden&&tab==='home')run(load)});\n\n// ---------- Admin ----------\nfunction upImg(id){const f=$('#'+id).files[0];if(!f)return null;\n  return new Promise(res=>{const im=new Image();im.onload=async()=>{const k=Math.min(1,800/Math.max(im.width,im.height)),c=document.createElement('canvas');\n    c.width=im.width*k;c.height=im.height*k;c.getContext('2d').drawImage(im,0,0,c.width,c.height);\n    res((await api('admin/image','POST',{data:c.toDataURL('image/jpeg',.8).split(',')[1]})).id)};im.src=URL.createObjectURL(f)})}\nconst v=id=>$('#'+id).value;\nconst del=(k,id)=>run(async()=>{await api('admin/'+k+'/'+id,'DELETE');await load()});\nconst add=(k,body)=>run(async()=>{await api('admin/'+k,'POST',body);toast('Saved');await load()});\nconst addReward=()=>run(async()=>add('reward',{title:v('rt'),body:v('rb'),cost:v('rc'),min_invites:v('rm'),min_points:v('rn'),image:v('ri')}));\nconst saveSet=()=>add('settings',{ad_points:v('s0'),invite_points:v('s2'),daily_ad_limit:v('s3'),checkin_base:v('s5'),checkin_step:v('s6'),checkin_max:v('s7'),maintenance:$('#s8').checked?1:0,user_task_min:v('u1'),user_task_points:v('u2'),user_task_cost:v('u4'),post_tasks:$('#pt').checked?1:0,post_promos:$('#pp').checked?1:0,maintenance_msg:v('mmsg')});\nconst SLOTS=[['home','Home'],['tasks','Tasks'],['user','Profile'],['shield','Admin'],['star','Points'],['gift','Reward'],['users','Invites'],['play','Watch ad'],['send','Send'],['check','Done'],['fire','Streak'],['inbox','Claims'],['set','Settings'],['ban','Banned'],['medal1','1st place'],['medal2','2nd place'],['medal3','3rd place'],['bot','Bot task'],['share','Share'],['copy','Copy'],['plus','Add'],['trash','Delete'],['out','Open link'],['x','Close']];\nasync function saveEmoji(){const emojis={};SLOTS.forEach(([k])=>emojis[k]=v('e_'+k).trim());if(Object.values(emojis).some(x=>x&&!/^\\d{5,25}$/.test(x)))throw new Error('An emoji ID must be numbers only');await api('admin/settings','POST',{emojis});toast('Saved');await load()}\nconst addPromo=()=>run(async()=>{const r=await api('admin/promo','POST',{code:v('pcode'),points:v('ppts'),max_uses:v('pmax'),hours:v('phrs')});toast('Code '+r.code+' created. '+(r.post?posted(r.post):''));await load()});\nconst askYes=m=>new Promise(r=>tg.showConfirm?tg.showConfirm(tr(m),r):r(confirm(tr(m))));\nlet BT='bot';\nfunction pickTarget(n){BT=n;document.querySelectorAll('[data-t]').forEach(e=>e.className=e.dataset.t===n?'on':'')}\nasync function sendBroadcast(){const text=v('bt').trim();if(!text)throw new Error('Write a message first');\n  if(!await askYes(BT==='bot'?'Send this message to ALL bot users?':'Post this to the channels?'))return;\n  const r=await api('admin/broadcast','POST',{text,target:BT,button:{text:v('bbt'),style:v('bbs'),emoji:v('bbe'),url:v('bbu')}}),st=$('#bst');\n  if(r.channel){st.textContent=posted(r.channel);return}\n  for(;;){const b=await api('admin/broadcast/'+r.id+'/step','POST',{});\n    st.textContent='Sending... '+(Number(b.sent)+Number(b.failed))+' / '+b.total;\n    if(b.status==='done'){st.textContent='Done. Sent '+b.sent+', failed '+b.failed+' (failed = users who blocked the bot or never started it)';await load();break}\n    await new Promise(z=>setTimeout(z,(b.wait||1)*1000))}}\nconst list=(k,a,g,i,sub)=>a.map(x=>`<div class=\"li\">${tile(i,g)}<div class=\"t\"><b>${esc(x.title)}</b>${sub?`<div class=\"mut\">${esc(sub(x))}</div>`:''}</div><button class=\"bad\" onclick=\"del('${k}',${x.id})\">${ic('trash')||'Delete'}</button></div>`).join('');\nconst stat=(n,l,g,i)=>`<div class=\"card head\" style=\"flex:1;margin:0\">${tile(i,g)}<div><b style=\"font-size:20px\">${n}</b><div class=\"mut\">${l}</div></div></div>`;\nlet AS='manage';\nlet PU=null;const PROOF={};\nconst keepY=async f=>{const y=window.scrollY;await f();scrollTo(0,y)};\nconst pointsBox=()=>`<div class=\"card\" style=\"margin:12px 0 0\"><div class=\"row\"><b>${esc(PU.name||'User')}</b><span class=\"pill\">${ic('star')} ${PU.points}</span></div><div class=\"mut\" style=\"margin-top:4px\">${PU.username?'@'+esc(PU.username)+' · ':''}ID ${PU.id}</div></div>\n<label style=\"margin-top:12px\">Points to add or subtract</label><input id=\"pn\" type=\"number\" min=\"1\" inputmode=\"numeric\" placeholder=\"10\"><div class=\"row\" style=\"gap:8px\"><button class=\"ok\" style=\"flex:1\" onclick=\"run(()=>adjust('add'))\">+ Add</button><button class=\"bad\" style=\"flex:1\" onclick=\"run(()=>adjust('sub'))\">- Subtract</button></div>`;\nasync function findUser(){const k=v('pu').trim();if(!k)throw new Error('Enter a user ID or @username.');try{PU=(await api('admin/user?q='+encodeURIComponent(k))).user}catch(e){PU=null;await keepY(async()=>render());throw e}await keepY(async()=>render())}\nasync function adjust(mode){if(!PU)throw new Error('Find a user first.');const n=Math.floor(Number(v('pn')));if(!(n>=1))throw new Error('Enter how many points');\n  const r=await api('admin/points','POST',{user_id:PU.id,amount:n,mode});PU.points=r.points;await keepY(load);toast('Done. '+(r.name||'User')+' now has '+r.points+' points')}\nconst shrink=f=>new Promise((ok,no)=>{const im=new Image();im.onload=()=>{const k=Math.min(1,1280/Math.max(im.width,im.height)),c=document.createElement('canvas');c.width=Math.round(im.width*k);c.height=Math.round(im.height*k);c.getContext('2d').drawImage(im,0,0,c.width,c.height);ok(c.toDataURL('image/jpeg',.82).split(',')[1])};im.onerror=()=>no(new Error('Could not read that picture'));im.src=URL.createObjectURL(f)});\nconst proofHtml=id=>(PROOF[id]||[]).map(p=>`<img src=\"data:image/jpeg;base64,${p}\" alt=\"\" style=\"width:64px;height:64px;object-fit:cover;border-radius:10px\">`).join('')+`<span class=\"mut\">${(PROOF[id]||[]).length} / 3 photos</span>`;\nasync function pickProof(id,el){const fs=[...el.files];if(fs.length>3)toast('Max 3 photos');PROOF[id]=await Promise.all(fs.slice(0,3).map(shrink));const d=$('#cp'+id);if(d)d.innerHTML=proofHtml(id)}\nasync function decide(id,act){\n  if(act==='approve'){const ph=PROOF[id]||[];if(ph.length<1)throw new Error('Add 1 to 3 proof photos first');if(!await askYes('Approve and post to the channel?'))return;\n    const r=await api('admin/claim/'+id+'/approve','POST',{photos:ph});delete PROOF[id];toast(r.post&&r.post.channels?posted(r.post):'Approved. No channel to post to.')}\n  else{if(!await askYes('Reject this claim and return the points?'))return;await api('admin/claim/'+id+'/reject','POST',{reason:v('cr'+id)});toast('Claim rejected. Points returned.')}\n  await keepY(load)}\nconst claimCard=c=>`<div class=\"card\"><div class=\"row\"><b>${esc(c.title)}</b><span class=\"pill\">${ic('star')}${c.cost}</span></div><div class=\"mut\" style=\"margin:6px 0 10px\">${esc(c.name||'User')}${c.username?' @'+esc(c.username):''} · ID ${c.user_id}<br>Invites: ${c.invites} · Balance now: ${c.points}<br>${new Date(c.created_at).toLocaleString()}</div>\n<label>Proof photos (1 to 3)</label><input id=\"cf${c.id}\" type=\"file\" accept=\"image/*\" multiple onchange=\"run(()=>pickProof(${c.id},this))\" style=\"margin-bottom:8px\"><div id=\"cp${c.id}\" class=\"row\" style=\"justify-content:flex-start;gap:8px;flex-wrap:wrap;margin-bottom:10px\">${proofHtml(c.id)}</div>\n<input id=\"cr${c.id}\" placeholder=\"Reason (only if you reject)\"><div class=\"row\" style=\"gap:8px\"><button class=\"ok\" style=\"flex:1\" onclick=\"run(()=>decide(${c.id},'approve'))\">✓ Approve</button><button class=\"bad\" style=\"flex:1\" onclick=\"run(()=>decide(${c.id},'reject'))\">✕ Reject</button></div></div>`;\nconst claimsHtml=()=>{const cl=A.claims||[],dn=A.claims_done||[];return `<h2>${tile('inbox','g4')} Pending claims</h2>`+(cl.length?cl.map(claimCard).join(''):`<div class=\"empty\">${tile('inbox','g4')}No pending claims.</div>`)\n  +(dn.length?`<h2>${tile('check','g5')} Recent decisions</h2>`+dn.map(c=>`<div class=\"li\"><div class=\"t\"><b>${esc(c.title)}</b><div class=\"mut\">${esc(c.name||'User')}${c.username?' @'+esc(c.username):''}</div></div><span class=\"st ${c.status}\">${c.status==='approved'?'Approved':'Rejected'}</span></div>`).join(''):'')};\n\nfunction seg(n){AS=n;document.querySelectorAll('[data-s]').forEach(e=>e.hidden=e.dataset.s!==n);document.querySelectorAll('[data-b]').forEach(e=>e.className=e.dataset.b===n?'on':'');scrollTo(0,0)}\nfunction admin(){if(!A)return '<p class=\"mut\">Loading...</p>';const s=A.settings;return `\n<div class=\"bar2\"><div class=\"tt\"><b>Admin ${ic('shield')}</b><small>Control center</small></div><span class=\"pill\">${A.users} users</span></div>\n<div class=\"st3\">${[[A.users,'Users'],[(A.rewards||[]).length,'Rewards'],[(A.tasks||[]).length,'Tasks']].map(([n,l])=>`<div class=\"card mini\"><b>${n}</b><span>${l}</span></div>`).join('')}</div>\n${langBox()}\n<div class=\"seg\">${[['manage','Manage'],['claims','Claims'+((A.claims||[]).length?' ('+A.claims.length+')':'')],['emoji','Emoji'],['set','Settings']].map(([k,l])=>`<button data-b=\"${k}\" class=\"${AS===k?'on':''}\" onclick=\"seg('${k}')\">${l}</button>`).join('')}</div>\n<section data-s=\"manage\" ${AS==='manage'?'':'hidden'}>\n<h2>${tile('users','g3')} Add / subtract points</h2><div class=\"card\"><label>User ID or @username</label><input id=\"pu\" placeholder=\"@username\" value=\"${esc(PU?(PU.username?'@'+PU.username:PU.id):'')}\"><button class=\"soft full\" onclick=\"run(findUser)\">Find user</button>${PU?pointsBox():''}</div>\n<h2>${tile('gift','g2')} Add reward</h2><div class=\"card\"><label>Title</label><input id=\"rt\"><label>Description</label><textarea id=\"rb\" rows=\"3\"></textarea>\n<label>Points price (minimum)</label><input id=\"rc\" type=\"number\" min=\"1\"><label>Points a user must reach to claim (optional)</label><input id=\"rn\" type=\"number\" min=\"0\"><label>Invites needed (0 = no invites needed)</label><input id=\"rm\" type=\"number\" min=\"0\" value=\"0\"><label>Photo link (https) or Telegram file_id</label><input id=\"ri\"><button class=\"full\" onclick=\"addReward()\">${ic('plus')} Save reward</button></div>${list('reward',A.rewards||[],'g2','gift',x=>x.cost+' points'+(x.min_invites?' · '+x.min_invites+' invites':''))}\n<h2>${tile('send','g1')} Required channels</h2><div class=\"card\"><label>Channel or group username (bot must be admin)</label><input id=\"rq\" placeholder=\"@mychannel\"><button class=\"full\" onclick=\"add('required',{channel:v('rq')})\">${ic('plus')} Add required channel</button></div>${list('required',A.required||[],'g5','send',x=>x.channel)}\n<div class=\"card\"><button class=\"full\" onclick=\"postTop()\">${ic('medal1')} Post Top 3 to channel</button></div>\n<h2>${tile('tasks','g1')} Add task</h2><div class=\"card\"><label>Channel or group username (bot must be admin)</label><input id=\"tch\" placeholder=\"@mychannel\"><label>Points</label><input id=\"tp\" type=\"number\" min=\"1\" value=\"5\"><label>How many subscribers are needed?</label><input id=\"tn\" type=\"number\" min=\"1\" placeholder=\"30\">\n<button class=\"full\" onclick=\"add('task',{channel:v('tch'),points:v('tp'),slots:v('tn')})\">${ic('plus')} Save task</button></div>${list('task',A.tasks||[],'g1','tasks',x=>'+'+x.points+' points · '+x.joined+' / '+(x.slots||'∞')+' joined')}\n<h2>${tile('send','g1')} Broadcast</h2><div class=\"card\"><div class=\"seg\" style=\"margin:0 0 12px\">${[['bot','Bot'],['channel','Channel']].map(([k,l])=>`<button data-t=\"${k}\" class=\"${BT===k?'on':''}\" onclick=\"pickTarget('${k}')\">${l}</button>`).join('')}</div>\n<label>Message</label><textarea id=\"bt\" rows=\"4\" maxlength=\"3500\"></textarea>\n<label>Button text (empty = no button)</label><input id=\"bbt\" value=\"Open\">\n<label>Button style</label><select id=\"bbs\"><option value=\"success\">success (green)</option><option value=\"primary\">primary (blue)</option><option value=\"danger\">danger (red)</option><option value=\"\">default</option></select>\n<label>Button custom emoji ID</label><input id=\"bbe\" inputmode=\"numeric\">\n<label>Button link (empty = open the app)</label><input id=\"bbu\" placeholder=\"https://\">\n<button class=\"full\" onclick=\"run(sendBroadcast)\">${ic('send')} Send</button><div id=\"bst\" class=\"mut\" style=\"margin-top:10px\"></div>\n${(A.broadcasts||[]).map(b=>`<div class=\"mut\" style=\"margin-top:6px\">${new Date(b.created_at).toLocaleString()}: sent ${b.sent}, failed ${b.failed} / ${b.total}${b.status==='done'?'':' (not finished)'}</div>`).join('')}</div>\n<h2>${tile('gift','g2')} Promo codes</h2><div class=\"card\"><label>Code (leave empty for a random one)</label><input id=\"pcode\" autocapitalize=\"characters\" style=\"text-transform:uppercase\">\n<label>Points</label><input id=\"ppts\" type=\"number\" min=\"1\" value=\"10\"><label>Max uses (0 = unlimited)</label><input id=\"pmax\" type=\"number\" min=\"0\" value=\"0\">\n<label>Expires after hours (0 = never)</label><input id=\"phrs\" type=\"number\" min=\"0\" value=\"0\"><button class=\"full\" onclick=\"addPromo()\">${ic('plus')} Create code</button></div>\n${(A.promos||[]).map(p=>`<div class=\"li\"><div class=\"t\"><b>${esc(p.code)}</b><div class=\"mut\">+${p.points} pts · used ${p.used}${p.max_uses?' / '+p.max_uses:''}${p.expires_at?' · expires '+new Date(p.expires_at).toLocaleString():''}</div></div>\n<button onclick=\"navigator.clipboard.writeText('${esc(p.code)}').then(()=>toast('Copied'))\">${ic('copy')||'Copy'}</button><button class=\"bad\" onclick=\"del('promo',${p.id})\">${ic('trash')||'Delete'}</button></div>`).join('')}\n</section><section data-s=\"claims\" ${AS==='claims'?'':'hidden'}>${claimsHtml()}</section><section data-s=\"emoji\" ${AS==='emoji'?'':'hidden'}>\n<div class=\"card\"><div class=\"row\"><div><b>Emoji animation</b><div class=\"mut\">Applies to all users. 0 = still, higher = faster</div></div><span class=\"pill\" id=\"alv\">${lvlName(normLvl(s.emoji_anim))}</span></div>\n<input type=\"range\" id=\"arg\" min=\"0\" max=\"100\" step=\"5\" value=\"${normLvl(s.emoji_anim)}\" aria-label=\"Emoji animation\" oninput=\"$('#alv').textContent=lvlName(+this.value)+' · '+this.value\" onchange=\"setAnim(this.value)\"></div>\n<h2>${tile('star','g1')} Premium emoji</h2><div class=\"card\"><div class=\"mut\">Send /emojiid with a premium emoji to the bot, then paste the number here. Empty = no icon.</div>\n${SLOTS.map(([k,l])=>`<div class=\"row\" style=\"margin-top:8px\"><span class=\"slot\">${ic(k)}</span><span style=\"width:92px\" class=\"mut\">${l}</span><input id=\"e_${k}\" inputmode=\"numeric\" value=\"${esc(E[k]||'')}\" style=\"flex:1;margin:0;min-width:0\"></div>`).join('')}\n<button class=\"full ok\" style=\"margin-top:14px\" onclick=\"run(saveEmoji)\">${ic('check')} Save emoji</button></div>\n</section><section data-s=\"set\" ${AS==='set'?'':'hidden'}>\n<h2>${tile('set','g3')} Settings</h2><div class=\"card\"><div class=\"grp\" style=\"margin-top:0;padding:0;border:0\">Ads</div><label>Points for one ad</label><input id=\"s0\" type=\"number\" min=\"1\" value=\"${s.ad_points}\">\n<div class=\"grp\">Invites</div><label>Points for each invited friend</label><input id=\"s2\" type=\"number\" value=\"${s.invite_points}\">\n<label>Max ads per user per day</label><input id=\"s3\" type=\"number\" value=\"${s.daily_ad_limit}\"><div class=\"grp\">Daily check-in</div><label>Check-in: points for day 1</label><input id=\"s5\" type=\"number\" value=\"${s.checkin_base}\"><label>Check-in: extra points for each next day</label><input id=\"s6\" type=\"number\" value=\"${s.checkin_step}\">\n<label>Check-in: bonus stops growing after day</label><input id=\"s7\" type=\"number\" min=\"1\" value=\"${s.checkin_max}\">\n<div class=\"grp\">User tasks</div><label>Points needed to add a task</label><input id=\"u1\" type=\"number\" value=\"${s.user_task_min}\"><label>Price of 1 subscriber (points)</label><input id=\"u4\" type=\"number\" min=\"1\" value=\"${s.user_task_cost}\"><label>Points a user earns per join (user tasks)</label><input id=\"u2\" type=\"number\" value=\"${s.user_task_points}\">\n<div class=\"grp\">Channel posts</div><div class=\"sw\"><span>Post new tasks to channel</span><input type=\"checkbox\" id=\"pt\" ${s.post_tasks?'checked':''}></div><div class=\"sw\"><span>Post new promo codes to channel</span><input type=\"checkbox\" id=\"pp\" ${s.post_promos?'checked':''}></div><div class=\"grp\">App</div><div class=\"sw\"><div><b>Maintenance mode</b><div class=\"mut\">ON = only admins can open the app</div></div><input type=\"checkbox\" id=\"s8\" ${s.maintenance?'checked':''}></div>\n<label>Maintenance message</label><textarea id=\"mmsg\" rows=\"3\">${esc(s.maintenance_msg)}</textarea>\n<button class=\"full ok\" onclick=\"saveSet()\">${ic('check')} Save settings</button></div></section>`}\nconst onErr=e=>{if(e.gate||document.querySelector('.ico.big'))return;if(e.maint)return showMaint(e.message);$('#app').innerHTML=`<div class=\"center\"><div><h2 style=\"justify-content:center\">Could not load</h2><p class=\"mut\">${esc(e.message)}</p><button onclick=\"location.reload()\">Try again</button></div></div>`};\n{const t0=new URLSearchParams(location.search).get('tab');if(t0==='claims'){tab='admin';AS='claims'}}\nPromise.all([load().then(()=>null,e=>e),new Promise(z=>setTimeout(z,2200))]).then(([err])=>{\n  const sp=$('#sp');$('#sps').textContent='Ready';sp.classList.add('out');setTimeout(()=>sp.remove(),500);\n  if(err)onErr(err)});\n</script></body></html>\n"; // the mini app page (same as index.html)
app.get(['/', '/index.html'], (req, res) => res.set('Cache-Control', 'no-store').type('html').send(PAGE));
module.exports = app;
if (require.main === module) app.listen(process.env.PORT || 3000);
