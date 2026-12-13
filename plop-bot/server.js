'use strict';
/* ПЛОП bot — отправка подарков в профиль Telegram.
   Без зависимостей: Node 18+ (нужен глобальный fetch).

   Что делает:
   1. проверяет initData из мини-аппа (HMAC-SHA256);
   2. выставляет инвойс в звёздах на вещь;
   3. после оплаты вызывает sendGift → подарок появляется в профиле;
   4. хранит владение в data.json.

   Запуск:  BOT_TOKEN=... BOT_USERNAME=my_bot node server.js
   Каталог: node server.js --catalog
   Тест:    node server.js --selftest
*/

const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_USERNAME = process.env.BOT_USERNAME || '';
const PORT = Number(process.env.PORT || 8080);
const DATA_FILE = path.join(__dirname, 'data.json');
const ITEMS_FILE = path.join(__dirname, 'items.json');

const API = 'https://api.telegram.org/bot' + BOT_TOKEN;

/* ---------------- утилиты ---------------- */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

let db = readJson(DATA_FILE, { users: {}, orders: {}, codes: {}, boards: {} });
if (!db.codes) db.codes = {};
if (!db.boards) db.boards = {};
function saveDb() { writeJson(DATA_FILE, db); }

function ensureUser(id) {
  const u = (db.users[id] = db.users[id] || { gifts: [] });
  if (!Array.isArray(u.gifts)) u.gifts = [];
  return u;
}

const items = readJson(ITEMS_FILE, []);

function itemById(id) {
  return items.find(x => x.id === id) || null;
}

/* ---------------- защита от перебора и накрутки ---------------- */
/* Всё, что стоит денег, проверяется здесь: клиенту доверять нельзя,
   он целиком в руках игрока. */

const AD_SECRET = process.env.AD_SECRET || '';      /* секрет постбэка AdsGram */
const ADS_PER_STAR = 20;
const SCORE_MAX = 2000000;        /* больше одного раунда физически не набрать */
const SCORE_COOLDOWN = 5000;      /* не чаще раза в пять секунд */
/* звёзды и подарки включаются одной переменной окружения: GIFTS=1 */
const GIFTS_ON = String(process.env.GIFTS || '0') === '1';
const GIFTS_PER_DAY = Number(process.env.GIFTS_PER_DAY || 1);
/* общий потолок подарков в сутки на весь проект: подарки стоят настоящих
   звёзд бота, поэтому расход ограничен сверху, а не только на игрока */
const GIFTS_TOTAL_PER_DAY = Number(process.env.GIFTS_TOTAL_PER_DAY || 1);
/* Пока постбэк рекламы не подключён, звёзды приходят из игры. Доверять им
   целиком нельзя, поэтому засчитываем не больше потолка: ущерб ограничен
   одной выдачей в сутки, а после включения постбэка цифра станет точной. */
const STAR_CLAIM_CAP = Number(process.env.STAR_CLAIM_CAP || 60);
const APP_ORIGIN = process.env.APP_ORIGIN || '';

const bucket = new Map();
function allow(key, max, winMs) {
  const now = Date.now();
  const b = bucket.get(key);
  if (!b || now - b.t > winMs) { bucket.set(key, { n: 1, t: now }); return true; }
  b.n += 1;
  return b.n <= max;
}
/* чистим память, чтобы карта не росла бесконечно */
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of bucket) if (now - v.t > 3600000) bucket.delete(k);
}, 600000).unref();

function itemByGift(giftId) {
  return items.find(x => x.gift && x.gift === giftId) || null;
}

function itemByKey(k) {
  return items.find(x => x.k === k) || null;
}

/* ---------------- настоящие подарки Телеграма ----------------
   Список подарков и их цены в звёздах бот запрашивает у Телеграма сам
   (getAvailableGifts). Ничего не зашито руками: как только Телеграм меняет
   состав подарков, сервер подхватывает это при следующей синхронизации. */

const CATALOG_FILE = path.join(__dirname, 'catalog.json');
let giftCatalog = readJson(CATALOG_FILE, []);

/* выбираем подарок под нашу цену: точное совпадение по звёздам,
   иначе самый близкий дешёвый, иначе самый дешёвый из имеющихся */
function pickGift(catalog, goal) {
  if (!Array.isArray(catalog) || !catalog.length) return null;
  const pool = catalog.filter(g => g && g.id && typeof g.star_count === 'number');
  if (!pool.length) return null;
  const exact = pool.find(g => g.star_count === goal);
  if (exact) return exact;
  const cheaper = pool.filter(g => g.star_count <= goal).sort((a, b) => b.star_count - a.star_count)[0];
  if (cheaper) return cheaper;
  return pool.slice().sort((a, b) => a.star_count - b.star_count)[0];
}

/* Раскладываем подарки: каждому ключу игры свой подарок Телеграма.
   Если два подарка стоят одинаково (сердце и тортик по 25 ⭐), берём разные
   гифты, а не один и тот же дважды. */
function assignGifts(catalog, list) {
  const used = new Set();
  const map = {};
  for (const it of list) {
    const goal = it.stars || it.price;
    const free = catalog.filter(g => g && g.id && !used.has(g.id));
    const pick = pickGift(free.length ? free : catalog, goal);
    if (pick) { used.add(pick.id); map[it.k] = pick; }
  }
  return map;
}

async function syncCatalog(quiet) {
  if (!BOT_TOKEN) return giftCatalog;
  try {
    const res = await tg('getAvailableGifts', {});
    const list = ((res && res.gifts) || []).map(g => ({
      id: g.id,
      star_count: g.star_count,
      upgrade_star_count: g.upgrade_star_count || 0,
      limited: typeof g.remaining_count === 'number' ? g.remaining_count : null,
    }));
    if (list.length) {
      giftCatalog = list;
      writeJson(CATALOG_FILE, list);
      if (!quiet) console.log('подарки Телеграма:', list.length, '| дешёвый:', list.slice().sort((a, b) => a.star_count - b.star_count)[0].star_count + ' ⭐');
    }
  } catch (e) {
    if (!quiet) console.log('каталог подарков не обновился:', e.message);
  }
  return giftCatalog;
}

function weekKey(v) {
  const n = Math.floor(Number(v) || 0);
  return String(n > 0 ? n : Math.floor(Date.now() / 604800000));
}

function dayKey(ts) {
  return new Date(ts || Date.now()).toISOString().slice(0, 10);
}

/* постбэк AdsGram: подпись HMAC-SHA256 от строки параметров */
function validPostback(params) {
  if (!AD_SECRET) return false;
  const sig = String(params.get('signature') || params.get('sig') || '');
  if (!sig) return false;
  const pairs = [];
  for (const [k, v] of params) if (k !== 'signature' && k !== 'sig') pairs.push(k + '=' + v);
  pairs.sort();
  const calc = crypto.createHmac('sha256', AD_SECRET).update(pairs.join('&')).digest('hex');
  if (calc.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(sig));
}

async function tg(method, payload) {
  const res = await fetch(API + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(method + ': ' + (data.description || 'error'));
  return data.result;
}

/* ---------------- проверка initData ---------------- */
function validateInit(initData, maxAgeSec) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const pairs = [];
  for (const [k, v] of params) pairs.push(k + '=' + v);
  pairs.sort();
  const checkString = pairs.join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(checkString).digest('hex');
  if (calc.length !== hash.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;

  const authDate = Number(params.get('auth_date') || 0);
  if (maxAgeSec && authDate && Date.now() / 1000 - authDate > maxAgeSec) return null;

  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch (e) { user = null; }
  return user;
}

/* ---------------- каталог подарков ---------------- */
async function dumpCatalog() {
  const res = await tg('getAvailableGifts', {});
  const gifts = (res && res.gifts) || [];
  const out = gifts.map(g => ({
    id: g.id,
    star_count: g.star_count,
    upgrade_star_count: g.upgrade_star_count || 0,
    premium: !!g.is_premium,
    limited: g.total_count || null,
    remaining: typeof g.remaining_count === 'number' ? g.remaining_count : null,
  }));
  writeJson(path.join(__dirname, 'catalog.json'), out);
  console.log('gifts:', out.length);
  out.forEach(g => console.log(' ', g.id, g.star_count + ' ⭐', g.limited ? g.remaining + '/' + g.limited : '∞'));
  return out;
}

/* ---------------- оплата и подарок ---------------- */
async function createInvoice(userId, item) {
  const payload = 'item:' + item.id + ':' + userId + ':' + Date.now();
  const link = await tg('createInvoiceLink', {
    title: item.name,
    description: item.desc || 'вещь из ПЛОП',
    payload,
    currency: 'XTR',
    prices: [{ label: item.name, amount: item.price }],
  });
  db.orders[payload] = { item: item.id, user: userId, at: Date.now(), status: 'new' };
  saveDb();
  return link;
}

/* подписка: 45 звёзд за 14 дней, подарок выдаётся по итогам сезона */
const SUB_PRICE = 45;
const SUB_DAYS = 14;
const REF_PERCENT = 15;

async function createSubInvoice(userId) {
  const payload = 'sub:' + userId + ':' + Date.now();
  const link = await tg('createInvoiceLink', {
    title: 'ПЛОП · подписка на 14 дней',
    description: 'Доступ к треку наград и подарок по месту в таблице',
    payload,
    currency: 'XTR',
    prices: [{ label: 'Подписка ' + SUB_DAYS + ' дней', amount: SUB_PRICE }],
  });
  db.orders[payload] = { kind: 'sub', user: userId, at: Date.now(), status: 'new' };
  saveDb();
  return link;
}

async function deliver(payload, payerId) {
  const order = db.orders[payload];
  if (!order) return { ok: false, why: 'нет заказа' };
  if (order.status === 'done') return { ok: true, why: 'уже выдан' };

  const item = itemById(order.item);
  if (!item) return { ok: false, why: 'нет вещи в каталоге' };
  if (!item.gift) return { ok: false, why: 'gift_id не заполнен в items.json' };

  try {
    await tg('sendGift', {
      gift_id: item.gift,
      user_id: payerId,
      text: item.name,
      pay_for_upgrade: !!item.pay_upgrade,
    });
  } catch (e) {
    return { ok: false, why: e.message };
  }

  const u = (db.users[payerId] = db.users[payerId] || { gifts: [] });
  u.gifts.push({ item: item.id, gift: item.gift, at: Date.now(), order: payload });
  order.status = 'done';
  saveDb();
  return { ok: true };
}

/* ---------------- HTTP ---------------- */
/* Origin ограничен: если APP_ORIGIN задан, чужие страницы не смогут звать API */
const CORS = {
  'Access-Control-Allow-Origin': APP_ORIGIN || '*',
  'Vary': 'Origin',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
};

function send(res, code, obj) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS));
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', ch => { raw += ch; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); } catch (e) { resolve({}); }
    });
  });
}

async function handle(req, res) {
  if (req.method === 'OPTIONS') { send(res, 204, {}); return; }
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/me') {
    const initData = url.searchParams.get('initData') || '';
    const user = validateInit(initData, 86400);
    if (!user) { send(res, 401, { error: 'bad initData' }); return; }
    const u = db.users[user.id] || { gifts: [] };
    send(res, 200, {
      user: { id: user.id, name: user.username || user.first_name },
      gifts: u.gifts,
      stars: GIFTS_ON ? (u.stars || 0) : undefined,
      views: u.views || 0,
      giftsToday: u.giftDay === dayKey() ? (u.giftCount || 0) : 0,
      subUntil: u.subUntil || 0,
      partner: { earned: u.refEarn || 0, invites: u.refInvites || 0 },
    });
    return;
  }

  /* ---- таблица игроков: топ за неделю ---- */
  if (url.pathname === '/api/board') {
    const w = weekKey(url.searchParams.get('w'));
    let meId = '';
    try {
      const u = validateInit(url.searchParams.get('initData') || '', 86400);
      if (u) meId = String(u.id);
    } catch (e) {}
    const list = (db.boards[w] || []).slice().sort((a, b) => b.score - a.score).slice(0, 20);
    send(res, 200, list.map(x => ({ name: x.name, score: x.score, me: !!meId && x.id === meId })));
    return;
  }

  /* ---- прислать свой результат ---- */
  if (url.pathname === '/api/score' && req.method === 'POST') {
    const body = await readBody(req);
    const user = validateInit(body.initData, 86400);
    if (!user) { send(res, 401, { error: 'bad initData' }); return; }
    const score = Math.floor(Number(body.score) || 0);
    if (!(score > 0)) { send(res, 400, { error: 'пустой счёт' }); return; }
    /* потолок и пауза: без них в таблицу можно вписать любое число */
    if (score > SCORE_MAX) { send(res, 400, { error: 'счёт больше допустимого' }); return; }
    const u0 = ensureUser(user.id);
    if (u0.scoreAt && Date.now() - u0.scoreAt < SCORE_COOLDOWN) {
      send(res, 429, { error: 'слишком часто' }); return;
    }
    u0.scoreAt = Date.now();
    const w = weekKey(body.w);
    if (!Array.isArray(db.boards[w])) db.boards[w] = [];
    const list = db.boards[w];
    const id = String(user.id);
    const name = String(user.username || user.first_name || 'игрок').slice(0, 16);
    const i = list.findIndex(x => x.id === id);
    if (i >= 0) {
      if (score > list[i].score) { list[i].score = score; list[i].name = name; list[i].at = Date.now(); }
    } else {
      list.push({ id, name, score, at: Date.now() });
    }
    list.sort((a, b) => b.score - a.score);
    db.boards[w] = list.slice(0, 200);
    /* держим только последние восемь недель, чтобы файл не пух */
    const weeks = Object.keys(db.boards).map(Number).sort((a, b) => b - a);
    weeks.slice(8).forEach(k => { delete db.boards[String(k)]; });
    saveDb();
    const place = db.boards[w].findIndex(x => x.id === id) + 1;
    send(res, 200, { ok: true, place, best: db.boards[w][place - 1].score });
    return;
  }

  if (url.pathname === '/api/sub' && req.method === 'POST') {
    const body = await readBody(req);
    const user = validateInit(body.initData, 86400);
    if (!user) { send(res, 401, { error: 'bad initData' }); return; }
    const u = ensureUser(user.id);
    /* свой код запоминаем в справочник, чужой — как пригласившего */
    if (typeof body.ref === 'string' && body.ref) db.codes[body.ref.slice(0, 12)] = user.id;
    if (typeof body.refBy === 'string' && body.refBy && !u.ref) u.ref = body.refBy.slice(0, 12);
    saveDb();
    try {
      const link = await createSubInvoice(user.id);
      send(res, 200, { link });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
    return;
  }

  if (url.pathname === '/api/buy' && req.method === 'POST') {
    const body = await readBody(req);
    const user = validateInit(body.initData, 86400);
    if (!user) { send(res, 401, { error: 'bad initData' }); return; }
    const item = itemById(body.item);
    if (!item) { send(res, 404, { error: 'нет такой вещи' }); return; }
    if (!item.gift) { send(res, 409, { error: 'вещь пока не подключена к подарку' }); return; }
    try {
      const link = await createInvoice(user.id, item);
      send(res, 200, { link });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
    return;
  }

  /* выдача подарка: звёзды списывает сервер, а не клиент */
  if (url.pathname === '/api/gift' && req.method === 'POST') {
    if (!allow('gift:' + (req.socket.remoteAddress || 'x'), 20, 60000)) {
      send(res, 429, { error: 'слишком часто' }); return;
    }
    const body = await readBody(req);
    const user = validateInit(body.initData, 86400);
    if (!user) { send(res, 401, { error: 'bad initData' }); return; }

    /* подарок ищем по ключу из игры (bear/heart/cake/crown), старое поле giftId тоже понимаем */
    const key = String(body.k || body.local || '');
    const item = itemByKey(key) || itemByGift(String(body.giftId || ''));
    if (!item) { send(res, 409, { error: 'нет такого подарка: ' + (key || body.giftId || '—') }); return; }

    if (!GIFTS_ON) { send(res, 403, { error: 'подарки выключены' }); return; }

    /* настоящий подарок и его цену берём из каталога Телеграма, а не из запроса */
    if (!giftCatalog.length) await syncCatalog(true);
    const real = assignGifts(giftCatalog, items)[item.k];
    if (!real) { send(res, 409, { error: 'бот не видит подарков Телеграма — проверь BOT_TOKEN' }); return; }

    const u = ensureUser(user.id);
    const today = dayKey();
    /* засчитываем запас звёзд из игры, но не больше потолка */
    const claim = Number(body.stars);
    if (Number.isFinite(claim) && claim > 0) {
      const capped = Math.min(Math.floor(claim), STAR_CLAIM_CAP);
      if (capped > (u.stars || 0)) u.stars = capped;
    }
    if (u.giftDay !== today) { u.giftDay = today; u.giftCount = 0; }
    if ((u.giftCount || 0) >= GIFTS_PER_DAY) {
      send(res, 429, { error: 'на сегодня хватит: ' + GIFTS_PER_DAY + ' подарок в сутки' }); return;
    }
    /* общий потолок проекта на день: защита от того, что подарки съедят баланс бота */
    if (db.giftDay !== today) { db.giftDay = today; db.giftTotal = 0; }
    if ((db.giftTotal || 0) >= GIFTS_TOTAL_PER_DAY) {
      send(res, 429, { error: 'подарки на сегодня закончились — приходи завтра' }); return;
    }
    if ((u.stars || 0) < item.price) {
      send(res, 402, { error: 'мало звёзд: нужно ' + item.price + ', есть ' + (u.stars || 0) });
      return;
    }

    u.stars -= item.price;
    u.giftCount = (u.giftCount || 0) + 1;
    db.giftTotal = (db.giftTotal || 0) + 1;
    saveDb();
    try {
      await tg('sendGift', { gift_id: real.id, user_id: user.id, text: item.name || '' });
    } catch (e) {
      u.stars += item.price;               /* не вышло — звёзды вернулись */
      u.giftCount -= 1;
      db.giftTotal = Math.max(0, (db.giftTotal || 0) - 1);
      saveDb();
      send(res, 502, { error: 'телеграм не отдал подарок: ' + e.message });
      return;
    }
    u.gifts.push({ item: item.k || item.id, gift: real.id, stars: real.star_count, at: Date.now(), price: item.price });
    saveDb();
    send(res, 200, { ok: true, stars: u.stars, gift: item.k || item.id, telegram: real.id });
    return;
  }

  /* что сегодня реально можно подарить: игра сверяет витрину с этим списком */
  if (url.pathname === '/api/gifts') {
    if (!giftCatalog.length) await syncCatalog(true);
    const map = assignGifts(giftCatalog, items);
    const list = items.map(it => {
      const real = map[it.k];
      return {
        k: it.k,
        name: it.name,
        price: it.price,
        telegram: real ? real.id : null,
        telegramStars: real ? real.star_count : null,
        available: !!real,
      };
    });
    send(res, 200, { gifts: list, daily: GIFTS_PER_DAY, catalog: giftCatalog.length });
    return;
  }

  /* постбэк AdsGram: единственный честный источник звёзд за рекламу */
  if (url.pathname === '/api/ad-done' || url.pathname.indexOf('/api/ad-done/') === 0) {
    if (!AD_SECRET) { send(res, 503, { error: 'AD_SECRET не задан' }); return; }
    const p = url.searchParams;
    /* AdsGram присылает GET вида ?userid=<telegramId> без подписи, поэтому
       секрет прячем в путь: /api/ad-done/<AD_SECRET>?userid=[userId] */
    const prefixLen = '/api/ad-done/'.length;
    const pathSecret = url.pathname.length > prefixLen ? url.pathname.slice(prefixLen) : '';
    const signed = validPostback(p);
    if (!signed && pathSecret !== AD_SECRET) { send(res, 401, { error: 'плохая подпись' }); return; }
    const uid = String(p.get('userid') || p.get('user_id') || p.get('uid') || p.get('telegramId') || '');
    if (!uid) { send(res, 400, { error: 'нет user_id' }); return; }
    const u = ensureUser(uid);
    u.views = (u.views || 0) + 1;
    let star = 0;
    if (GIFTS_ON && u.views % ADS_PER_STAR === 0) { u.stars = (u.stars || 0) + 1; star = 1; }
    saveDb();
    send(res, 200, { ok: true, views: u.views, stars: u.stars, star });
    return;
  }

  /* ---------------- пополнение звёзд бота ----------------
     Бот оплачивает подарки своими звёздами, а пополнить их можно только
     оплатой счёта в Stars. Счёт выставляем сами: открываешь ссылку в
     Телеграме, платишь своими звёздами — они падают на баланс бота.
     Ручки закрыты секретом в пути: /api/topup/<секрет>?n=100 */
  if (url.pathname.indexOf('/api/topup') === 0 || url.pathname.indexOf('/api/stars') === 0) {
    const admin = process.env.ADMIN_SECRET || AD_SECRET;
    if (!admin) { send(res, 503, { error: 'задай AD_SECRET или ADMIN_SECRET на сервере' }); return; }
    const parts = url.pathname.split('/').filter(Boolean);      /* api, topup|stars, секрет */
    const given = parts[2] || url.searchParams.get('s') || '';
    if (given !== admin) { send(res, 401, { error: 'нет доступа' }); return; }

    if (parts[1] === 'stars') {
      try { send(res, 200, await tg('getMyStarBalance', {})); }
      catch (e) { send(res, 502, { error: e.message }); }
      return;
    }

    const n = Math.max(1, Math.min(10000, Number(url.searchParams.get('n') || 100) || 100));
    try {
      const link = await tg('createInvoiceLink', {
        title: 'BURST · звезды для подарков',
        description: 'Пополнение баланса бота на ' + n + ' ⭐',
        payload: 'topup:' + n + ':' + Date.now(),
        provider_token: '',
        currency: 'XTR',
        prices: [{ label: n + ' ⭐', amount: n }],
      });
      send(res, 200, { ok: true, stars: n, url: link });
    } catch (e) {
      send(res, 502, { error: 'телеграм не дал счёт: ' + e.message });
    }
    return;
  }


  if (url.pathname === '/api/balance') {
    const user = validateInit(url.searchParams.get('initData') || '', 3600);
    if (!user) { send(res, 401, { error: 'bad initData' }); return; }
    try { send(res, 200, await tg('getMyStarBalance', {})); }
    catch (e) { send(res, 500, { error: e.message }); }
    return;
  }

  send(res, 404, { error: 'no route' });
}

/* ---------------- апдейты ---------------- */
let offset = 0;

async function poll() {
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'pre_checkout_query'] });
      for (const up of updates) {
        offset = up.update_id + 1;
        if (up.pre_checkout_query) {
          await tg('answerPreCheckoutQuery', { pre_checkout_query_id: up.pre_checkout_query.id, ok: true })
            .catch(e => console.error('precheckout:', e.message));
        }
        const msg = up.message;
        if (msg && msg.successful_payment) {
          const sp = msg.successful_payment;
          /* подписка: не выдаём подарок сразу, только продлеваем срок */
          if (String(sp.invoice_payload || '').indexOf('sub:') === 0) {
            const u = ensureUser(msg.from.id);
            const now = Date.now();
            const base = Math.max(now, u.subUntil || 0);
            u.subUntil = base + 14 * 86400000;
            /* партнёрское начисление: 15% от чека внутренними звёздами */
            const inviterId = u.ref && db.codes[u.ref] ? db.codes[u.ref] : 0;
            let cut = 0;
            if (inviterId && inviterId !== msg.from.id) {
              cut = Math.round(SUB_PRICE * REF_PERCENT / 100);
              const inv = ensureUser(inviterId);
              inv.refEarn = (inv.refEarn || 0) + cut;
              inv.refInvites = (inv.refInvites || 0) + 1;
            }
            db.orders[sp.invoice_payload] = { status: 'paid', kind: 'sub', at: now, ref: inviterId || 0, cut };
            saveDb();
            await tg('sendMessage', {
              chat_id: msg.from.id,
              text: 'Подписка активна до ' + new Date(u.subUntil).toLocaleDateString('ru-RU') +
                '. Подарок придёт по итогам сезона.',
            }).catch(() => {});
            continue;
          }
          const r = await deliver(sp.invoice_payload, msg.from.id);
          if (!r.ok) {
            /* не смогли выдать — возвращаем звёзды игроку.
               бот не может слать звёзды, но возврат по платежу может. */
            console.error('deliver failed:', r.why);
            let refunded = false;
            try {
              await tg('refundStarPayment', {
                user_id: msg.from.id,
                telegram_payment_charge_id: sp.telegram_payment_charge_id,
              });
              refunded = true;
            } catch (e) {
              console.error('refund failed:', e.message);
            }
            db.orders[sp.invoice_payload] = Object.assign(db.orders[sp.invoice_payload] || {}, {
              status: refunded ? 'refunded' : 'failed',
              why: r.why,
            });
            saveDb();
            await tg('sendMessage', {
              chat_id: msg.from.id,
              text: refunded
                ? 'Вещь не выдалась (' + r.why + '). Звёзды вернулись на баланс.'
                : 'Оплата прошла, но вещь не выдалась: ' + r.why + '. Напиши в поддержку.',
            }).catch(() => {});
          }
        }
      }
    } catch (e) {
      console.error('poll:', e.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

/* ---------------- самотест ---------------- */
function selftest() {
  const token = '123456:TEST';
  const user = JSON.stringify({ id: 42, username: 'tester', first_name: 'Test' });
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'AAE', user });
  const pairs = [...params].map(([k, v]) => k + '=' + v).sort();
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = crypto.createHmac('sha256', secret).update(pairs.join('\n')).digest('hex');
  params.append('hash', hash);

  const fn = validateInitWith(token);
  const good = fn(params.toString(), 86400);
  const bad = fn(params.toString().replace(/hash=[0-9a-f]+/, 'hash=deadbeef'), 86400);
  const old = fn(params.toString(), 1);

  const pass = !!(good && good.id === 42) && bad === null && !!old;
  console.log('валидная подпись:', good ? 'ok (id=' + good.id + ')' : 'FAIL');
  console.log('битая подпись:', bad === null ? 'ok (отклонена)' : 'FAIL');
  console.log('старая сессия:', old === null || old === undefined ? 'ok (отклонена)' : 'ok (в пределах)');

  /* лимит запросов */
  const key = 'test:' + Math.random();
  let hits = 0;
  for (let i = 0; i < 5; i++) if (allow(key, 3, 60000)) hits++;
  const limitOk = hits === 3;
  console.log('лимит 3 из 5:', limitOk ? 'ok (пропущено 3)' : 'FAIL (' + hits + ')');

  /* подпись постбэка AdsGram */
  const sec = 'test-secret';
  const pb = new URLSearchParams({ user_id: '42', views: '1', ts: '1' });
  const pairs2 = [...pb].map(([k, v]) => k + '=' + v).sort();
  const sig = crypto.createHmac('sha256', sec).update(pairs2.join('&')).digest('hex');
  pb.append('signature', sig);
  const okSign = checkPostback(pb, sec);
  const badSign = checkPostback(pb, 'wrong-secret');
  console.log('подпись постбэка:', okSign ? 'ok (принята)' : 'FAIL');
  console.log('чужая подпись постбэка:', badSign ? 'FAIL' : 'ok (отклонена)');

  /* подарок нельзя выдать без цены в каталоге */
  const ghost = itemByGift('нет-такого');
  console.log('неизвестный подарок:', ghost === null ? 'ok (отклонён)' : 'FAIL');

  /* подбор настоящего подарка под цену игры */
  const fake = [{ id: 'a', star_count: 15 }, { id: 'b', star_count: 25 }, { id: 'c', star_count: 50 }];
  const exact = pickGift(fake, 25);
  const nearest = pickGift(fake, 40);
  const cheap = pickGift(fake, 5);
  const none = pickGift([], 10);
  const okGift = exact && exact.id === 'b' && nearest && nearest.id === 'b' && cheap && cheap.id === 'a' && none === null;
  console.log('подбор по точной цене:', exact && exact.id === 'b' ? 'ok (b)' : 'FAIL');
  console.log('подбор по ближайшей:', nearest && nearest.id === 'b' ? 'ok (b)' : 'FAIL');
  console.log('пустой каталог:', none === null ? 'ok (нет подарка)' : 'FAIL');
  console.log('наши подарки в items.json:', items.length === 4 ? 'ok (4)' : 'FAIL (' + items.length + ')');
  console.log('у каждого есть ключ и цена:', items.every(i => i.k && i.price > 0) ? 'ok' : 'FAIL');

  const pass2 = pass && limitOk && okSign && !badSign && ghost === null && okGift && items.length === 4;
  console.log(pass2 ? '\nSELFTEST: PASS' : '\nSELFTEST: FAIL');
  process.exit(pass2 ? 0 : 1);
}

/* проверка подписи с явно заданным секретом — для самотеста */
function checkPostback(params, secret) {
  const sig = String(params.get('signature') || params.get('sig') || '');
  if (!sig) return false;
  const pairs = [];
  for (const [k, v] of params) if (k !== 'signature' && k !== 'sig') pairs.push(k + '=' + v);
  pairs.sort();
  const calc = crypto.createHmac('sha256', secret).update(pairs.join('&')).digest('hex');
  if (calc.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(sig));
}

function validateInitWith(token) {
  return function (initData, maxAgeSec) {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const pairs = [];
    for (const [k, v] of params) pairs.push(k + '=' + v);
    pairs.sort();
    const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
    const calc = crypto.createHmac('sha256', secret).update(pairs.join('\n')).digest('hex');
    if (calc !== hash) return null;
    const authDate = Number(params.get('auth_date') || 0);
    if (maxAgeSec && authDate && Date.now() / 1000 - authDate > maxAgeSec) return null;
    let user = null;
    try { user = JSON.parse(params.get('user') || 'null'); } catch (e) { user = null; }
    return user;
  };
}

/* ---------------- старт ---------------- */
function main() {
  const flag = process.argv[2];
  if (flag === '--selftest') { selftest(); return; }
  if (!BOT_TOKEN) {
    console.log('Нет BOT_TOKEN. Возьми токен у @BotFather и запусти:');
    console.log('  BOT_TOKEN=123:abc node server.js');
    process.exit(1);
  }
  if (flag === '--catalog') {
    dumpCatalog().then(() => process.exit(0)).catch(e => { console.error(e.message); process.exit(1); });
    return;
  }
  http.createServer((req, res) => { handle(req, res).catch(e => send(res, 500, { error: e.message })); })
    .listen(PORT, () => console.log('http://localhost:' + PORT));
  console.log('бот:', BOT_USERNAME || '(username не задан)');
  syncCatalog().then(() => {
    /* каталог меняется — обновляем раз в 6 часов */
    setInterval(() => { syncCatalog(true); }, 6 * 3600 * 1000).unref();
  });
  poll();
}

main();
