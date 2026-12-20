// ENOVA BRAND · Telegram-магазин для клиентов (Node.js, Render).
// Клиент выбирает товары упаковками, оформляет заявку, владелец получает её в Telegram.
import http from "node:http";
import crypto from "node:crypto";
import pg from "pg";
import { IMAGES } from "./images.js";

// ───────────────────────── Настройки ─────────────────────────
// Значения очищаются от пробелов, переводов строки и кавычек (частая ошибка при копировании).
const E = (k) => (process.env[k] ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const safeErr = (e) => (e?.code ? `${e.code}: ` : "") + (e?.message ?? String(e));
const TOKEN = E("TELEGRAM_BOT_TOKEN"), WH_SECRET = E("WEBHOOK_SECRET"), OWNER = Number(E("OWNER_CHAT_ID"));
const BASE = (E("PUBLIC_URL") || E("RENDER_EXTERNAL_URL")).replace(/\/$/, "");
const PORT = Number(E("PORT")) || 3000;
const SECRET_OK = /^[A-Za-z0-9_-]{1,256}$/.test(WH_SECRET); // ограничение Telegram для secret_token

// Один переиспользуемый пул соединений на весь процесс.
const pool = new pg.Pool({
  connectionString: E("DATABASE_URL"), max: 5,
  connectionTimeoutMillis: 10_000, idleTimeoutMillis: 600_000, keepAlive: true, query_timeout: 15_000,
  application_name: "enova-bot",
  ssl: E("DATABASE_SSL") === "false" ? false : { rejectUnauthorized: false },
});
pool.on("error", (e) => console.error("pg pool error:", safeErr(e))); // без обработчика ошибка простаивающего соединения роняет процесс
// Таблицы создаются ОДИН раз за время работы процесса; при сбое следующий запрос повторит попытку.
let migration = null;
const ensure = () => migration ?? (migration = migrate().catch((e) => { migration = null; throw e; }));
const q = async (text, params) => { await ensure(); return pool.query(text, params); };

const WA = "https://wa.me/77021993211", TGU = "https://t.me/enovabrand";
const WA2 = "https://wa.me/996703102992", MAP = "https://2gis.kz/shymkent/geo/70000001094523296";

const b = (text, callback_data) => ({ text, callback_data });
const u = (text, url) => ({ text, url });
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const kzt = (n) => Math.round(Number(n)).toLocaleString("ru-RU") + " ₸";

// ───────────────────────── Telegram API ─────────────────────────
async function tg(method, body, retry = true) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
    if (!j.ok) {
      const wait = j.parameters?.retry_after;
      if (j.error_code === 429 && retry && wait && wait <= 5) { // лимит Telegram: один раз повторяем после паузы
        await new Promise((res) => setTimeout(res, wait * 1000 + 100));
        return tg(method, body, false);
      }
      if (!String(j.description).includes("not modified")) console.error(`Telegram ${method}: ${j.error_code ?? r.status} ${j.description}`);
    }
    return j;
  } catch (e) {
    console.error(`Telegram ${method} не выполнен:`, e.message);
    return { ok: false, description: e.message };
  }
}
async function show(chat, mid, text, kb) {
  const body = { chat_id: chat, text, parse_mode: "HTML", reply_markup: kb ? { inline_keyboard: kb } : undefined, disable_web_page_preview: true };
  if (mid) {
    const r = await tg("editMessageText", { ...body, message_id: mid });
    if (r.ok || String(r.description).includes("not modified")) return;
  }
  await tg("sendMessage", body);
}

// ───────────────────────── База данных ─────────────────────────
const SCHEMA = `
create table if not exists shop_products (
  id integer generated always as identity primary key,
  category text not null check (category in ('Мужские','Женские')),
  name text not null, color text, description text,
  price numeric(14,2) not null check (price >= 0),
  pack_size int not null default 6 check (pack_size > 0),
  sizes text, image_url text,
  is_popular boolean not null default false,
  is_active boolean not null default true,
  sort int not null default 0
);
create table if not exists shop_carts (
  telegram_user_id bigint primary key,
  items jsonb not null default '{}',
  state jsonb not null default '{}',
  updated_at timestamptz not null default now()
);
create table if not exists shop_orders (
  id integer generated always as identity primary key,
  created_at timestamptz not null default now(),
  telegram_user_id bigint not null,
  customer jsonb not null,
  items jsonb not null,
  total numeric(14,2) not null,
  status text not null default 'new' check (status in ('new','in_work','done','cancelled'))
);
create index if not exists shop_orders_user_idx on shop_orders (telegram_user_id, id desc);`;
const SEED = [
  ["Женские", "Женские шлёпанцы «Мишка»", "Бежевые с мишкой", "Мягкая объёмная подошва и милый мишка на ремешке. Лёгкие и удобные для дома, ванной и отдыха.", 1400, "36–41", "/images/p1.jpg", true, 1],
  ["Женские", "Женские шлёпанцы", "Розовая отделка", "Белая рельефная стелька с ромбовидным рисунком и яркая розовая линия по краю подошвы. Удобная повседневная пара для дома.", 2500, "36–41", "/images/p2.jpg", false, 2],
  ["Мужские", "Мужские шлёпанцы", "Чёрная отделка", "Классическая белая модель с чёрной линией по краю подошвы и рельефной стелькой. Практичный вариант для дома и повседневной носки.", 2500, "40–45", "/images/p3.jpg", false, 3],
  ["Мужские", "Мужские гелевые шлёпанцы", "Серый, синий, белый", "Гелевые шлёпанцы с вентиляционными отверстиями и рельефной поверхностью. Три базовых цвета. Самая доступная модель для оптовых закупок.", 650, "40–45", "/images/p4.jpg", true, 4],
];
async function migrate() {
  await pool.query(SCHEMA);
  // Добавляем отметку доставки владельцу (без потери данных). У уже существующих заявок она ставится сразу,
  // чтобы старые заявки не пересылались повторно.
  const had = await pool.query("select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'shop_orders' and column_name = 'notified_at'");
  if (!had.rows.length) {
    await pool.query("alter table shop_orders add column notified_at timestamptz");
    await pool.query("update shop_orders set notified_at = created_at");
  }
  const { rows } = await pool.query("select count(*)::int as n from shop_products");
  if (rows[0].n === 0) {
    for (const s of SEED)
      await pool.query("insert into shop_products (category,name,color,description,price,sizes,image_url,is_popular,sort) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", s);
    console.log("Добавлены стартовые товары");
  }
}

// Товары меняются редко: держим список в памяти 60 секунд (правки в таблице видны не позже чем через минуту).
let prodCache = { at: 0, rows: null };
async function products(ids) {
  if (ids && !ids.length) return [];
  if (!prodCache.rows || Date.now() - prodCache.at > 60_000) {
    const { rows } = await q("select * from shop_products where is_active order by sort,id");
    prodCache = { at: Date.now(), rows };
  }
  return ids ? prodCache.rows.filter((p) => ids.includes(p.id)) : prodCache.rows;
}
const fileIds = new Map(); // file_id фото в Telegram: повторные отправки не скачивают картинку с Render

// ───────────────────────── Корзины: память + запись в БД в фоне ─────────────────────────
// Операции с корзиной выполняются мгновенно в памяти, а в БД уходят по очереди (по одному пользователю — строго по порядку).
const carts = new Map(); // uid -> { items, state, p: очередь записи }
const MAX_CARTS = 3000;
async function loadCart(uid) {
  let c = carts.get(uid);
  if (c) { carts.delete(uid); carts.set(uid, c); return c; }
  const { rows } = await q("select items,state from shop_carts where telegram_user_id=$1", [uid]);
  c = { items: rows[0]?.items ?? {}, state: rows[0]?.state ?? {}, p: Promise.resolve() };
  carts.set(uid, c);
  if (carts.size > MAX_CARTS) carts.delete(carts.keys().next().value);
  return c;
}
function commit(uid, c, items = c.items, state = c.state) {
  c.items = items; c.state = state;
  const a = JSON.stringify(items), s = JSON.stringify(state);
  c.p = c.p
    .then(() => q(`insert into shop_carts (telegram_user_id,items,state) values ($1,$2::jsonb,$3::jsonb)
                   on conflict (telegram_user_id) do update set items=excluded.items, state=excluded.state, updated_at=now()`, [uid, a, s]))
    .catch((e) => console.error("Не удалось сохранить корзину:", safeErr(e)));
}

// Все действия одного пользователя выполняются строго по очереди: нет гонок при быстрых нажатиях и двойных отправках.
const locks = new Map(), depth = new Map();
function withLock(key, fn) {
  depth.set(key, (depth.get(key) ?? 0) + 1);
  const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(() => fn());
  locks.set(key, next);
  next.catch(() => {}).finally(() => {
    const d = (depth.get(key) ?? 1) - 1;
    if (d <= 0) depth.delete(key); else depth.set(key, d);
    if (locks.get(key) === next) locks.delete(key);
  });
  return next;
}
const queued = (uid) => (depth.get(uid) ?? 0) > 1; // есть ещё действия в очереди: промежуточную перерисовку пропускаем

// ───────────────────────── Экраны ─────────────────────────
const MENU = [
  [b("🛍 Каталог", "cat"), b("🧺 Корзина", "cart")],
  [b("↩️ Возврат и обмен", "ret"), b("❓ Поддержка", "sup")],
  [b("📞 Контакты", "ct"), b("📋 Мои заявки", "my")],
];
const WELCOME = "<b>ENOVA BRAND</b>\nОптовая продажа тапочек\nДоставка по всему Казахстану\n\nВыберите раздел:";
const STATUS = { new: "принята", in_work: "в работе", done: "выполнена", cancelled: "отменена" };

async function sendCard(chat, p) {
  const cap = (`<b>${esc(p.name)}</b>\n${p.color ? `<i>${esc(p.color)}</i>\n` : ""}${p.description ? `\n${esc(p.description)}\n` : ""}` +
    `\n<b>${kzt(p.price)}</b> / пара\nМин. заказ: ${p.pack_size} пар${p.sizes ? ` · Размеры: ${esc(p.sizes)}` : ""}`).slice(0, 1000);
  const reply_markup = { inline_keyboard: [[b(`🛒 В корзину (+${p.pack_size} пар)`, `add:${p.id}`)], [b("🧺 Корзина", "cart")]] };
  const url = p.image_url?.startsWith("/") ? (BASE ? BASE + p.image_url : null) : p.image_url;
  const cached = url ? fileIds.get(url) : null;
  for (const photo of [cached, url].filter(Boolean)) {
    const r = await tg("sendPhoto", { chat_id: chat, photo, caption: cap, parse_mode: "HTML", reply_markup });
    if (r.ok) { const f = r.result?.photo?.at(-1)?.file_id; if (f) fileIds.set(url, f); return; }
    if (photo === cached) fileIds.delete(url);
  }
  await tg("sendMessage", { chat_id: chat, text: cap, parse_mode: "HTML", reply_markup });
}

async function cartView(items) {
  const ps = await products(Object.keys(items).map(Number));
  const live = ps.filter((p) => items[p.id] > 0);
  if (!live.length) return { text: "🧺 Корзина пуста.", kb: [[b("🛍 Каталог", "cat")], [b("🏠 Меню", "m")]] };
  let total = 0;
  const lines = live.map((p) => {
    const n = items[p.id]; total += n * Number(p.price);
    return `• <b>${esc(p.name)}</b>${p.color ? ` (${esc(p.color)})` : ""}\n   ${n} пар × ${kzt(p.price)} = ${kzt(n * Number(p.price))}`;
  });
  const kb = live.map((p) => [b(`− ${p.pack_size}`, `dec:${p.id}`), b(`${items[p.id]} пар`, "noop"), b(`+ ${p.pack_size}`, `inc:${p.id}`)]);
  kb.push([b("✅ Оформить заказ", "co")], [b("🛍 Добавить ещё", "cat"), b("🗑 Очистить", "clear")]);
  return { text: `🧺 <b>Корзина</b>\n\n${lines.join("\n")}\n\n<b>Итого: ${kzt(total)}</b>`, note: "Товар добавляется упаковками (мин. заказ — 6 пар).", kb };
}
const cartText = (v) => v.text + (v.note ? `\n${v.note}` : "");

const FAQ = [
  ["Как оформить заказ?", "Выберите модели в каталоге, добавьте их в корзину и нажмите «Оформить заказ». Менеджер свяжется с вами для подтверждения. Также можно написать в WhatsApp или Telegram."],
  ["Какой минимальный заказ?", "Минимальный заказ — 6 пар одной модели. В корзину товар добавляется упаковками по 6 пар."],
  ["Как узнать наличие и размеры?", "Размеры: мужские 40–45, женские 36–41. Актуальное наличие уточняйте у менеджера."],
  ["Как оплатить и получить заказ?", "Способ оплаты и доставку по Казахстану согласует менеджер после оформления заявки."],
];
const contactBtns = [[u("WhatsApp", WA), u("Telegram", TGU)], [u("Консультант Нурболот (WhatsApp)", WA2)], [u("📍 Мы в 2ГИС, Шымкент", MAP)]];

function normPhone(s) {
  let d = String(s).replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("8")) d = "7" + d.slice(1);
  if (d.length === 10) d = "7" + d;
  return d.length >= 10 && d.length <= 15 ? d : null;
}
const contactKb = (username, phone) => {
  const row = [];
  if (phone) row.push(u("WhatsApp клиента", `https://wa.me/${phone}`));
  if (username) row.push(u("Telegram клиента", `https://t.me/${username}`));
  return row.length ? [row] : [];
};
const who = (from) =>
  `<a href="tg://user?id=${from.id}">${esc([from.first_name, from.last_name].filter(Boolean).join(" ") || "Клиент")}</a>${from.username ? ` (@${esc(from.username)})` : ""}`;

// ───────────────────────── Заявки ─────────────────────────
const linesText = (items) => items.map((l) => `• ${esc(l.name)}${l.color ? ` (${esc(l.color)})` : ""} — ${l.qty} пар × ${kzt(l.price)} = ${kzt(l.qty * l.price)}`).join("\n");
function ownerText(o) {
  const c = o.customer;
  const link = `<a href="tg://user?id=${o.telegram_user_id}">${esc(c.name || "Клиент")}</a>${c.username ? ` (@${esc(c.username)})` : ""}`;
  return `🛍 <b>Новая заявка №${o.id}</b>\nКлиент: ${link}\nТелефон: +${c.phone}${c.note ? `\nГород/комментарий: ${esc(c.note)}` : ""}\n\n${linesText(o.items)}\n\n<b>Итого: ${kzt(o.total)}</b>`;
}
async function notifyOwner(o) {
  if (!OWNER) { console.error("OWNER_CHAT_ID не задан: заявка №" + o.id + " не отправлена владельцу"); return false; }
  const r = await tg("sendMessage", { chat_id: OWNER, parse_mode: "HTML", text: ownerText(o), reply_markup: { inline_keyboard: contactKb(o.customer.username, o.customer.phone) } });
  if (!r.ok) { console.error(`Заявка №${o.id} не доставлена владельцу:`, r.description); return false; }
  await q("update shop_orders set notified_at = now() where id = $1", [o.id]).catch((e) => console.error("Не удалось отметить доставку:", safeErr(e)));
  return true;
}
// Недоставленные заявки (старше минуты, не старше 3 суток) повторно отправляются владельцу.
async function retryUnnotified() {
  if (!OWNER) return;
  const { rows } = await q(`select id, telegram_user_id, customer, items, total from shop_orders
    where notified_at is null and created_at < now() - interval '60 seconds' and created_at > now() - interval '3 days' order by id limit 10`);
  for (const o of rows) await notifyOwner(o);
}

// Создание заявки одной транзакцией: заявка + очистка корзины вместе или не происходит ничего.
// Блокировка строки корзины (for update) и проверка шага защищают от дублей, даже при двух экземплярах сервиса.
async function createOrder(uid, from) {
  await ensure();
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows: [row] } = await client.query("select items,state from shop_carts where telegram_user_id=$1 for update", [uid]);
    if (!row || row.state?.step !== "confirm") { await client.query("rollback"); return { stale: true }; }
    const ids = Object.keys(row.items).map(Number);
    const { rows: ps } = await client.query("select * from shop_products where is_active and id = any($1::int[]) order by sort,id", [ids]); // свежие цены
    const lines = ps.filter((p) => row.items[p.id] > 0).map((p) => ({ id: p.id, name: p.name, color: p.color, qty: row.items[p.id], price: Number(p.price) }));
    if (!lines.length) { await client.query("rollback"); return { empty: true }; }
    const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const customer = { name: [from.first_name, from.last_name].filter(Boolean).join(" "), username: from.username ?? null, phone: row.state.phone, note: row.state.note ?? "" };
    const { rows: [o] } = await client.query("insert into shop_orders (telegram_user_id,customer,items,total) values ($1,$2::jsonb,$3::jsonb,$4) returning id", [uid, JSON.stringify(customer), JSON.stringify(lines), total]);
    await client.query("update shop_carts set items='{}'::jsonb, state='{}'::jsonb, updated_at=now() where telegram_user_id=$1", [uid]);
    await client.query("commit");
    return { order: { id: o.id, telegram_user_id: uid, customer, items: lines, total } };
  } catch (e) {
    try { await client.query("rollback"); } catch { /* соединение уже закрыто */ }
    throw e;
  } finally { client.release(); }
}
const recentOrders = new Map(); // uid -> время последней заявки (тихо игнорируем повторное нажатие «Отправить»)

// ───────────────────────── Обработка сообщений ─────────────────────────
async function handle(upd) {
  const m = upd.message, cq = upd.callback_query;
  const from = (m ?? cq)?.from, chat = m?.chat ?? cq?.message?.chat;
  if (!from || !chat || chat.type !== "private") return;
  const uid = from.id, cid = chat.id;
  if (cq) return onCallback(cq, from, cid, uid);

  const text = (m.text ?? "").trim();
  if (text === "/id") return void tg("sendMessage", { chat_id: cid, text: `Ваш Telegram ID: <code>${uid}</code>`, parse_mode: "HTML" });
  if (text.startsWith("/start") || text.startsWith("/menu") || text === "Отмена") {
    await tg("sendMessage", { chat_id: cid, text: WELCOME, parse_mode: "HTML", reply_markup: { inline_keyboard: MENU } });
    const cart = await loadCart(uid).catch((e) => { console.error("БД недоступна при /start:", safeErr(e)); return null; });
    if (cart?.state.step) commit(uid, cart, cart.items, {}); // сброс шага оформления
    return;
  }
  const cart = await loadCart(uid);
  const { step } = cart.state;
  if (step === "phone") {
    const phone = normPhone(m.contact?.phone_number ?? text);
    if (!phone) return void tg("sendMessage", { chat_id: cid, text: "Не получилось распознать номер. Отправьте его в формате +7 702 123 4567 или нажмите кнопку." });
    commit(uid, cart, cart.items, { step: "note", phone });
    return void tg("sendMessage", { chat_id: cid, text: "Город доставки и комментарий к заказу? Если нечего добавить — отправьте «-».", reply_markup: { remove_keyboard: true } });
  }
  if (step === "note") {
    const note = text === "-" ? "" : text.slice(0, 500);
    commit(uid, cart, cart.items, { step: "confirm", phone: cart.state.phone, note });
    const v = await cartView(cart.items);
    return void tg("sendMessage", {
      chat_id: cid, parse_mode: "HTML",
      text: `${v.text}\n\nТелефон: +${cart.state.phone}${note ? `\nКомментарий: ${esc(note)}` : ""}\n\nОтправить заявку менеджеру?`,
      reply_markup: { inline_keyboard: [[b("✅ Отправить заявку", "send")], [b("✖️ Отмена", "m")]] },
    });
  }
  if (step === "ask") {
    if (!text) return;
    commit(uid, cart, cart.items, {});
    if (OWNER) await tg("sendMessage", { chat_id: OWNER, parse_mode: "HTML", text: `💬 <b>Вопрос от клиента</b>\n${who(from)}\n\n${esc(text.slice(0, 1500))}`, reply_markup: { inline_keyboard: contactKb(from.username) } });
    return void tg("sendMessage", { chat_id: cid, text: "✅ Сообщение отправлено менеджеру. Он ответит вам здесь или в Telegram.", reply_markup: { inline_keyboard: [[b("🏠 Меню", "m")]] } });
  }
  return void tg("sendMessage", { chat_id: cid, text: "Выберите действие в меню:", reply_markup: { inline_keyboard: MENU } });
}

async function onCallback(cq, from, cid, uid) {
  const mid = cq.message?.message_id;
  const [cmd, arg] = String(cq.data ?? "").split(":");
  // Подтверждение нажатия (answerCallbackQuery) отправляется раньше, в handleSafe, не дожидаясь очереди и БД.
  const NEEDS_CART = ["add", "inc", "dec", "cart", "co", "send", "clear", "ask"];
  const cart = NEEDS_CART.includes(cmd) ? await loadCart(uid) : null;

  switch (cmd) {
    case "noop": return;
    case "m": {
      await show(cid, mid, WELCOME, MENU);
      const cr = await loadCart(uid).catch(() => null); // после ответа: сбрасываем шаг оформления
      if (cr?.state.step) commit(uid, cr, cr.items, {});
      return;
    }
    case "cat":
      return show(cid, mid, "🛍 <b>Каталог</b>\nВыберите ассортимент:", [
        [b("01 Мужские", "c:Мужские"), b("02 Женские", "c:Женские")], [b("03 Популярные", "c:pop")], [b("🧺 Корзина", "cart"), b("🏠 Меню", "m")]]);
    case "c": {
      const all = await products();
      const list = arg === "pop" ? all.filter((p) => p.is_popular) : all.filter((p) => p.category === arg);
      if (!list.length) return show(cid, mid, "В этой категории пока нет товаров.", [[b("🛍 Каталог", "cat")]]);
      for (const p of list) await sendCard(cid, p);
      return void tg("sendMessage", { chat_id: cid, text: "Что дальше?", reply_markup: { inline_keyboard: [[b("🛍 Другая категория", "cat"), b("🧺 Корзина", "cart")], [b("🏠 Меню", "m")]] } });
    }
    case "add": {
      const p = (await products([Number(arg)]))[0];
      if (!p) return void tg("sendMessage", { chat_id: cid, text: "Этот товар сейчас недоступен." });
      const total = Math.min((cart.items[p.id] ?? 0) + p.pack_size, 100000);
      commit(uid, cart, { ...cart.items, [p.id]: total });
      if (queued(uid)) return; // дальше в очереди ещё нажатия: покажем итог после последнего
      return void tg("editMessageReplyMarkup", { chat_id: cid, message_id: mid, reply_markup: { inline_keyboard: [
        [b(`🛒 В корзину (+${p.pack_size} пар) · в корзине ${total}`, `add:${p.id}`)], [b("🧺 Корзина", "cart")]] } });
    }
    case "inc": case "dec": {
      const p = (await products([Number(arg)]))[0];
      if (p) {
        const next = (cart.items[p.id] ?? 0) + (cmd === "inc" ? p.pack_size : -p.pack_size);
        const ni = { ...cart.items }; if (next <= 0) delete ni[p.id]; else ni[p.id] = Math.min(next, 100000);
        commit(uid, cart, ni);
      }
      if (queued(uid)) return;
      const v = await cartView(cart.items);
      return show(cid, mid, cartText(v), v.kb);
    }
    case "cart": { const v = await cartView(cart.items); return show(cid, mid, cartText(v), v.kb); }
    case "clear": commit(uid, cart, {}, {}); return show(cid, mid, "🧺 Корзина очищена.", [[b("🛍 Каталог", "cat")], [b("🏠 Меню", "m")]]);
    case "co": {
      if (!Object.keys(cart.items).length) { const v = await cartView(cart.items); return show(cid, mid, v.text, v.kb); }
      commit(uid, cart, cart.items, { step: "phone" });
      return void tg("sendMessage", { chat_id: cid, text: "Оставьте номер телефона для связи: нажмите кнопку или напишите номер.",
        reply_markup: { keyboard: [[{ text: "📱 Отправить мой номер", request_contact: true }], [{ text: "Отмена" }]], resize_keyboard: true, one_time_keyboard: true } });
    }
    case "send": {
      if (cart.state.step !== "confirm") {
        if (Date.now() - (recentOrders.get(uid) ?? 0) < 120_000) return; // повторное нажатие уже отправленной заявки
        return show(cid, mid, "Сессия устарела. Начните оформление заново.", [[b("🧺 Корзина", "cart")]]);
      }
      await cart.p; // дожидаемся записи корзины в БД
      let res;
      try { res = await createOrder(uid, from); }
      catch (e) {
        console.error("Не удалось создать заявку:", safeErr(e));
        return show(cid, mid, "❌ Не удалось сохранить заявку. Корзина сохранена: попробуйте ещё раз или напишите нам в WhatsApp.", [[b("✅ Отправить ещё раз", "send")], contactBtns[0]]);
      }
      if (res.stale) { commit(uid, cart, cart.items, {}); return show(cid, mid, "Сессия устарела. Начните оформление заново.", [[b("🧺 Корзина", "cart")]]); }
      if (res.empty) return show(cid, mid, "Товары из корзины больше недоступны.", [[b("🛍 Каталог", "cat")]]);
      cart.items = {}; cart.state = {}; // БД уже обновлена в транзакции
      recentOrders.set(uid, Date.now());
      const o = res.order;
      await Promise.all([
        show(cid, mid, `✅ <b>Заявка №${o.id} принята!</b>\nМенеджер свяжется с вами в ближайшее время.\n\n${linesText(o.items)}\n\n<b>Итого: ${kzt(o.total)}</b>`,
          [[u("Написать в WhatsApp", WA)], [b("🏠 Меню", "m")]]),
        notifyOwner(o), // при сбое заявка будет отправлена повторно (retryUnnotified)
      ]);
      return;
    }
    case "my": {
      const { rows } = await q("select id, created_at, total, status from shop_orders where telegram_user_id=$1 order by id desc limit 5", [uid]);
      const lines = rows.map((o) => `• <b>№${o.id}</b> · ${new Date(o.created_at).toLocaleDateString("ru-RU", { timeZone: "Asia/Almaty" })} · ${kzt(o.total)} · ${STATUS[o.status] ?? o.status}`);
      return show(cid, mid, `📋 <b>Мои заявки</b>\n\n${lines.join("\n") || "Заявок пока нет."}${rows.length === 5 ? "\n\nПоказаны последние 5." : ""}`,
        [[b("🛍 Каталог", "cat")], [b("🏠 Меню", "m")]]);
    }
    case "ret":
      return show(cid, mid, "↩️ <b>Возврат и обмен</b>\n\nВозврат возможен, если товар сохранил товарный вид и не использовался.\n\n<b>Возврат и обмен не принимаются:</b>\n• товар с браком — рассматривается отдельно, свяжитесь с менеджером;\n• разнопарки — тапочки одной пары, различающиеся по модели, цвету или размеру.\n\nЕсть вопрос? Свяжитесь с менеджером в WhatsApp.",
        [[u("Написать менеджеру в WhatsApp", WA)], [b("🏠 Меню", "m")]]);
    case "sup":
      return show(cid, mid, "❓ <b>Поможем с выбором, размерами и заказом</b>\n\nЧастые вопросы:", [
        ...FAQ.map((f, i) => [b(f[0], `q:${i}`)]), [b("✍️ Написать менеджеру", "ask")], [u("WhatsApp", WA), u("Telegram", TGU)], [b("🏠 Меню", "m")]]);
    case "q": { const f = FAQ[Number(arg)]; return f ? show(cid, mid, `<b>${f[0]}</b>\n\n${f[1]}`, [[b("◀️ К вопросам", "sup")], [b("🏠 Меню", "m")]]) : undefined; }
    case "ask": commit(uid, cart, cart.items, { step: "ask" }); return show(cid, mid, "Напишите ваш вопрос одним сообщением — мы передадим его менеджеру.", [[b("✖️ Отмена", "m")]]);
    case "ct":
      return show(cid, mid, "📞 <b>Контакты</b>\nДоставка по всему Казахстану\n\nWhatsApp: +7 702 199 3211\nTelegram: @enovabrand\nКонсультант Нурболот — WhatsApp: +996 703 102 992\nПозвонить: +7 702 199 3211",
        [...contactBtns, [b("🏠 Меню", "m")]]);
  }
}

// ───────────────────────── Диспетчер обновлений ─────────────────────────
const seen = new Set(); // последние update_id: защита от повторной доставки
async function handleSafe(upd) {
  const id = upd?.update_id;
  if (id !== undefined) { if (seen.has(id)) return; seen.add(id); if (seen.size > 2000) seen.delete(seen.values().next().value); }
  const cq = upd.callback_query;
  if (cq) { // мгновенное подтверждение нажатия: не ждём очередь, БД и обработку
    const [cmd, arg] = String(cq.data ?? "").split(":");
    const p = cmd === "add" ? prodCache.rows?.find((x) => x.id === Number(arg)) : null;
    tg("answerCallbackQuery", { callback_query_id: cq.id, text: p ? `✅ +${p.pack_size} пар` : undefined });
  }
  const uid = (upd.message ?? cq)?.from?.id;
  if (!uid) return;
  try { await withLock(uid, () => handle(upd)); }
  catch (e) {
    console.error("Ошибка обработки обновления:", safeErr(e));
    const chat = (upd.message ?? cq?.message)?.chat;
    if (chat?.type === "private")
      await tg("sendMessage", { chat_id: chat.id, text: "⚠️ Временная ошибка. Попробуйте ещё раз через минуту или напишите нам в WhatsApp.", reply_markup: { inline_keyboard: [contactBtns[0]] } });
  }
}

// ───────────────────────── HTTP-сервер ─────────────────────────
const IMG_BUF = Object.fromEntries(Object.entries(IMAGES).map(([k, v]) => [k, Buffer.from(v, "base64")]));
const readBody = (req) => new Promise((resolve, reject) => {
  let s = "";
  req.on("data", (c) => { s += c; if (s.length > 1_000_000) { reject(new Error("too large")); req.destroy(); } });
  req.on("end", () => resolve(s)); req.on("error", reject);
});

async function status() {
  const out = {
    node: process.version, uptime_sec: Math.round(process.uptime()), token_set: !!TOKEN, webhook_secret_set: !!WH_SECRET, webhook_secret_valid: SECRET_OK,
    owner_chat_id_set: !!OWNER, public_url: BASE || null, database_url_set: !!E("DATABASE_URL"), carts_in_memory: carts.size,
  };
  try { await q("select 1"); const { rows } = await pool.query("select count(*)::int as n from shop_products"); out.database = "ok"; out.products = rows[0].n; }
  catch (e) { out.database = "ERROR: " + safeErr(e); }
  const w = await tg("getWebhookInfo", {});
  out.webhook = w.ok
    ? { url: w.result.url, expected: BASE ? `${BASE}/webhook` : null, pending_updates: w.result.pending_update_count, last_error: w.result.last_error_message ?? null }
    : { error: w.description };
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/healthz") { res.writeHead(200); return res.end("ok"); }
    if (req.method === "GET" && url.pathname.startsWith("/images/")) {
      const name = url.pathname.slice("/images/".length);
      if (!Object.hasOwn(IMG_BUF, name)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" });
      return res.end(IMG_BUF[name]);
    }
    if (req.method === "POST" && url.pathname === "/webhook") {
      if (!WH_SECRET || !safeEq(req.headers["x-telegram-bot-api-secret-token"] ?? "", WH_SECRET)) { res.writeHead(401); return res.end("forbidden"); }
      const body = await readBody(req);
      res.writeHead(200); res.end("ok"); // отвечаем Telegram сразу, обработка идёт асинхронно
      let upd; try { upd = JSON.parse(body); } catch { return; }
      return void handleSafe(upd);
    }
    if (req.method === "GET" && url.pathname === "/status") {
      if (!WH_SECRET || !safeEq(url.searchParams.get("key") ?? "", WH_SECRET)) { res.writeHead(401); return res.end("forbidden"); }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify(await status(), null, 2));
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end("ENOVA BRAND bot");
  } catch (e) { console.error(e); if (!res.headersSent) res.writeHead(500); res.end(); }
});
// Прокси Render держит соединения дольше стандартных 5 с Node: иначе возможны случайные 502.
server.keepAliveTimeout = 65_000; server.headersTimeout = 66_000;

function checkEnv() {
  const bad = [];
  if (!TOKEN) bad.push("TELEGRAM_BOT_TOKEN не задан");
  else if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(TOKEN)) bad.push("TELEGRAM_BOT_TOKEN выглядит неверно (нужен вид 123456789:AAH..., без пробелов и кавычек)");
  if (!WH_SECRET) bad.push("WEBHOOK_SECRET не задан");
  else if (!SECRET_OK) bad.push("WEBHOOK_SECRET содержит недопустимые символы: Telegram разрешает только A-Z, a-z, 0-9, _ и - (без пробелов, =, +, /)");
  if (!BASE) bad.push("Не определён адрес сервиса: Render задаёт RENDER_EXTERNAL_URL только для Web Service; иначе задайте PUBLIC_URL");
  else if (!BASE.startsWith("https://")) bad.push(`Адрес сервиса должен начинаться с https:// (сейчас: ${BASE})`);
  const dbu = E("DATABASE_URL");
  if (!dbu) bad.push("DATABASE_URL не задан");
  else {
    if (/[\[\]]/.test(dbu)) bad.push("DATABASE_URL содержит квадратные скобки: замените [YOUR-PASSWORD] на пароль БД вместе со скобками");
    try {
      const h = new URL(dbu).hostname;
      if (/^db\.[a-z0-9]+\.supabase\.co$/.test(h)) bad.push("DATABASE_URL указывает на прямое подключение Supabase (только IPv6, с Render не работает): возьмите строку Session pooler (…pooler.supabase.com)");
    } catch { bad.push("DATABASE_URL имеет неверный формат (проверьте спецсимволы в пароле: @ : / # ? нужно кодировать или сменить пароль)"); }
  }
  if (!OWNER) console.warn("OWNER_CHAT_ID не задан: заявки не будут отправляться владельцу");
  bad.forEach((m) => console.error("⚠️ НАСТРОЙКА:", m));
  return bad;
}

async function startup() {
  checkEnv();
  // Telegram и база прогреваются параллельно: после «пробуждения» бот готов быстрее.
  const telegramSetup = (async () => {
    if (!(TOKEN && BASE && SECRET_OK)) return void console.warn("Webhook НЕ подключён: исправьте настройки выше.");
    const [me, r] = await Promise.all([
      tg("getMe", {}),
      tg("setWebhook", { url: `${BASE}/webhook`, secret_token: WH_SECRET, allowed_updates: ["message", "callback_query"] }),
    ]);
    if (me.ok) console.log(`Бот: @${me.result.username}`); else console.error("getMe не прошёл: токен неверный или отозван");
    console.log("setWebhook:", JSON.stringify(r));
  })();
  const dbSetup = (async () => {
    try {
      await ensure(); console.log("База данных готова");
      await products(); console.log("Каталог загружен в память");
      await retryUnnotified();
    } catch (e) { console.error("Ошибка подключения к базе:", safeErr(e)); }
  })();
  await Promise.allSettled([telegramSetup, dbSetup]);
}

server.on("error", (e) => { console.error("Ошибка HTTP-сервера:", safeErr(e)); process.exit(1); });
server.listen(PORT, "0.0.0.0", () => { console.log("Слушаю порт", PORT); startup().catch((e) => console.error("Ошибка запуска:", safeErr(e))); });

// Фоновые задачи: поддержка соединения с БД и повторная отправка недоставленных заявок.
setInterval(() => pool.query("select 1").catch(() => {}), 240_000).unref();
setInterval(() => retryUnnotified().catch((e) => console.error("Повтор отправки заявок:", safeErr(e))), 600_000).unref();

// Корректное завершение (Render шлёт SIGTERM при перезапуске/деплое): дописываем корзины и закрываем БД.
let closing = false;
function shutdown(sig) {
  if (closing) return; closing = true;
  console.log(`${sig}: завершаю работу`);
  setTimeout(() => process.exit(0), 10_000).unref();
  server.close(async () => {
    await Promise.allSettled([...carts.values()].map((c) => c.p));
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", safeErr(e)));
process.on("uncaughtException", (e) => console.error("uncaughtException:", safeErr(e)));
