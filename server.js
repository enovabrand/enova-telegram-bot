// ENOVA BRAND · Telegram-магазин для клиентов (Node.js, Render).
// Клиент выбирает товары упаковками, оформляет заявку, владелец получает её в Telegram.
import http from "node:http";
import crypto from "node:crypto";
import pg from "pg";
import { IMAGES } from "./images.js";

// Значения переменных очищаются от пробелов, переводов строки и кавычек (частая ошибка при копировании).
const E = (k) => (process.env[k] ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const safeErr = (e) => (e?.code ? `${e.code}: ` : "") + (e?.message ?? String(e));
const TOKEN = E("TELEGRAM_BOT_TOKEN"), WH_SECRET = E("WEBHOOK_SECRET"), OWNER = Number(E("OWNER_CHAT_ID"));
const BASE = (E("PUBLIC_URL") || E("RENDER_EXTERNAL_URL")).replace(/\/$/, "");
const PORT = Number(E("PORT")) || 3000;
const pool = new pg.Pool({
  connectionString: E("DATABASE_URL"), max: 5,
  connectionTimeoutMillis: 10_000, idleTimeoutMillis: 600_000, keepAlive: true,
  ssl: E("DATABASE_SSL") === "false" ? false : { rejectUnauthorized: false },
});
pool.on("error", (e) => console.error("pg pool error:", safeErr(e))); // без обработчика ошибка простаивающего соединения роняет процесс
// Таблицы создаются при первом успешном обращении к БД; при сбое следующий запрос повторит попытку.
let migration = null;
const ensure = () => migration ?? (migration = migrate().catch((e) => { migration = null; throw e; }));
const q = async (text, params) => { await ensure(); return pool.query(text, params); };

const WA = "https://wa.me/77021993211", TGU = "https://t.me/enovabrand";
const WA2 = "https://wa.me/996703102992", MAP = "https://2gis.kz/shymkent/geo/70000001094523296";

const b = (text, callback_data) => ({ text, callback_data });
const u = (text, url) => ({ text, url });
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const kzt = (n) => Math.round(Number(n)).toLocaleString("ru-RU") + " ₸";

async function tg(method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
    if (!j.ok && !String(j.description).includes("not modified")) console.error(`Telegram ${method}: ${j.error_code ?? r.status} ${j.description}`);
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

// ── База данных: создаётся сама при запуске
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
`;
const SEED = [
  ["Женские", "Женские шлёпанцы «Мишка»", "Бежевые с мишкой", "Мягкая объёмная подошва и милый мишка на ремешке. Лёгкие и удобные для дома, ванной и отдыха.", 1400, "36–41", "/images/p1.jpg", true, 1],
  ["Женские", "Женские шлёпанцы", "Розовая отделка", "Белая рельефная стелька с ромбовидным рисунком и яркая розовая линия по краю подошвы. Удобная повседневная пара для дома.", 2500, "36–41", "/images/p2.jpg", false, 2],
  ["Мужские", "Мужские шлёпанцы", "Чёрная отделка", "Классическая белая модель с чёрной линией по краю подошвы и рельефной стелькой. Практичный вариант для дома и повседневной носки.", 2500, "40–45", "/images/p3.jpg", false, 3],
  ["Мужские", "Мужские гелевые шлёпанцы", "Серый, синий, белый", "Гелевые шлёпанцы с вентиляционными отверстиями и рельефной поверхностью. Три базовых цвета. Самая доступная модель для оптовых закупок.", 650, "40–45", "/images/p4.jpg", true, 4],
];
async function migrate() {
  await pool.query(SCHEMA);
  const { rows } = await pool.query("select count(*)::int as n from shop_products");
  if (rows[0].n === 0) {
    for (const s of SEED)
      await pool.query("insert into shop_products (category,name,color,description,price,sizes,image_url,is_popular,sort) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", s);
    console.log("Добавлены стартовые товары");
  }
}

// ── Корзина и состояние
async function getRow(uid) {
  const { rows } = await q("select items,state from shop_carts where telegram_user_id=$1", [uid]);
  return { items: rows[0]?.items ?? {}, state: rows[0]?.state ?? {} };
}
const save = (uid, items, state = {}) =>
  q(`insert into shop_carts (telegram_user_id,items,state) values ($1,$2::jsonb,$3::jsonb)
     on conflict (telegram_user_id) do update set items=excluded.items, state=excluded.state, updated_at=now()`,
    [uid, JSON.stringify(items), JSON.stringify(state)]);
// Сброс/установка только шага оформления (без чтения корзины)
const setState = (uid, state) =>
  q(`insert into shop_carts (telegram_user_id,state) values ($1,$2::jsonb)
     on conflict (telegram_user_id) do update set state=excluded.state, updated_at=now()`, [uid, JSON.stringify(state)]);
const resetState = (uid) =>
  q("update shop_carts set state='{}'::jsonb, updated_at=now() where telegram_user_id=$1", [uid])
    .catch((e) => console.error("БД недоступна:", safeErr(e)));

// Товары меняются редко: держим список в памяти 60 секунд (правки в таблице видны не позже чем через минуту)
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

// ── Экраны
const MENU = [
  [b("🛍 Каталог", "cat"), b("🧺 Корзина", "cart")],
  [b("↩️ Возврат и обмен", "ret"), b("❓ Поддержка", "sup")],
  [b("📞 Контакты", "ct")],
];
const WELCOME = "<b>ENOVA BRAND</b>\nОптовая продажа тапочек\nДоставка по всему Казахстану\n\nВыберите раздел:";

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

async function cartView(uid, known) {
  const items = known ?? (await getRow(uid)).items;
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
const who = (from) =>
  `<a href="tg://user?id=${from.id}">${esc([from.first_name, from.last_name].filter(Boolean).join(" ") || "Клиент")}</a>${from.username ? ` (@${esc(from.username)})` : ""}`;
const contactKb = (from, phone) => {
  const row = [];
  if (phone) row.push(u("WhatsApp клиента", `https://wa.me/${phone}`));
  if (from.username) row.push(u("Telegram клиента", `https://t.me/${from.username}`));
  return row.length ? [row] : [];
};

// ── Обработка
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
    resetState(uid); // без ожидания: ошибка БД не мешает ответу
    return;
  }
  const { items, state } = await getRow(uid);
  if (state.step === "phone") {
    const phone = normPhone(m.contact?.phone_number ?? text);
    if (!phone) return void tg("sendMessage", { chat_id: cid, text: "Не получилось распознать номер. Отправьте его в формате +7 702 123 4567 или нажмите кнопку." });
    await save(uid, items, { step: "note", phone });
    return void tg("sendMessage", { chat_id: cid, text: "Город доставки и комментарий к заказу? Если нечего добавить — отправьте «-».", reply_markup: { remove_keyboard: true } });
  }
  if (state.step === "note") {
    const note = text === "-" ? "" : text.slice(0, 500);
    await save(uid, items, { step: "confirm", phone: state.phone, note });
    const v = await cartView(uid, items);
    return void tg("sendMessage", {
      chat_id: cid, parse_mode: "HTML",
      text: `${v.text}\n\nТелефон: +${state.phone}${note ? `\nКомментарий: ${esc(note)}` : ""}\n\nОтправить заявку менеджеру?`,
      reply_markup: { inline_keyboard: [[b("✅ Отправить заявку", "send")], [b("✖️ Отмена", "m")]] },
    });
  }
  if (state.step === "ask") {
    if (!text) return;
    await save(uid, items, {});
    if (OWNER) await tg("sendMessage", { chat_id: OWNER, parse_mode: "HTML", text: `💬 <b>Вопрос от клиента</b>\n${who(from)}\n\n${esc(text.slice(0, 1500))}`, reply_markup: { inline_keyboard: contactKb(from) } });
    return void tg("sendMessage", { chat_id: cid, text: "✅ Сообщение отправлено менеджеру. Он ответит вам здесь или в Telegram.", reply_markup: { inline_keyboard: [[b("🏠 Меню", "m")]] } });
  }
  return void tg("sendMessage", { chat_id: cid, text: "Выберите действие в меню:", reply_markup: { inline_keyboard: MENU } });
}

async function onCallback(cq, from, cid, uid) {
  const mid = cq.message?.message_id;
  const [cmd, arg] = String(cq.data ?? "").split(":");
  const answer = (text) => tg("answerCallbackQuery", { callback_query_id: cq.id, text });
  if (cmd !== "add") answer(); // не ждём Telegram: обработка идёт параллельно
  const NEEDS_ROW = ["add", "inc", "dec", "cart", "co", "send"]; // остальным кнопкам БД не нужна
  const { items, state } = NEEDS_ROW.includes(cmd) ? await getRow(uid) : { items: {}, state: {} };

  switch (cmd) {
    case "noop": return;
    case "m": resetState(uid); return show(cid, mid, WELCOME, MENU);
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
      if (!p) return void answer("Товар недоступен");
      const total = Math.min((items[p.id] ?? 0) + p.pack_size, 100000);
      await Promise.all([save(uid, { ...items, [p.id]: total }, state), answer(`+${p.pack_size} пар. В корзине: ${total} пар`)]);
      return;
    }
    case "inc": case "dec": {
      const p = (await products([Number(arg)]))[0];
      let cur = items;
      if (p) {
        const next = (items[p.id] ?? 0) + (cmd === "inc" ? p.pack_size : -p.pack_size);
        const ni = { ...items }; if (next <= 0) delete ni[p.id]; else ni[p.id] = Math.min(next, 100000);
        await save(uid, ni, state); cur = ni;
      }
      const v = await cartView(uid, cur); return show(cid, mid, v.text + (v.note ? `\n${v.note}` : ""), v.kb);
    }
    case "cart": { const v = await cartView(uid, items); return show(cid, mid, v.text + (v.note ? `\n${v.note}` : ""), v.kb); }
    case "clear": await save(uid, {}, {}); return show(cid, mid, "🧺 Корзина очищена.", [[b("🛍 Каталог", "cat")], [b("🏠 Меню", "m")]]);
    case "co": {
      if (!Object.keys(items).length) { const v = await cartView(uid, items); return show(cid, mid, v.text, v.kb); }
      await setState(uid, { step: "phone" });
      return void tg("sendMessage", { chat_id: cid, text: "Оставьте номер телефона для связи: нажмите кнопку или напишите номер.",
        reply_markup: { keyboard: [[{ text: "📱 Отправить мой номер", request_contact: true }], [{ text: "Отмена" }]], resize_keyboard: true, one_time_keyboard: true } });
    }
    case "send": {
      if (state.step !== "confirm") return show(cid, mid, "Сессия устарела. Начните оформление заново.", [[b("🧺 Корзина", "cart")]]);
      const ps = await products(Object.keys(items).map(Number));
      const lines = ps.filter((p) => items[p.id] > 0).map((p) => ({ id: p.id, name: p.name, color: p.color, qty: items[p.id], price: Number(p.price) }));
      if (!lines.length) return show(cid, mid, "Корзина пуста.", [[b("🛍 Каталог", "cat")]]);
      const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
      const customer = { name: [from.first_name, from.last_name].filter(Boolean).join(" "), username: from.username ?? null, phone: state.phone, note: state.note ?? "" };
      await save(uid, {}, {}); // сразу очищаем: повторное нажатие не создаст вторую заявку
      let orderId;
      try {
        const r = await q("insert into shop_orders (telegram_user_id,customer,items,total) values ($1,$2::jsonb,$3::jsonb,$4) returning id", [uid, JSON.stringify(customer), JSON.stringify(lines), total]);
        orderId = r.rows[0].id;
      } catch (e) {
        console.error(e); await save(uid, items, state);
        return show(cid, mid, "❌ Не удалось сохранить заявку. Попробуйте ещё раз или напишите нам в WhatsApp.", [contactBtns[0]]);
      }
      const body = lines.map((l) => `• ${esc(l.name)}${l.color ? ` (${esc(l.color)})` : ""} — ${l.qty} пар × ${kzt(l.price)} = ${kzt(l.qty * l.price)}`).join("\n");
      if (OWNER) {
        const r = await tg("sendMessage", { chat_id: OWNER, parse_mode: "HTML",
          text: `🛍 <b>Новая заявка №${orderId}</b>\nКлиент: ${who(from)}\nТелефон: +${customer.phone}${customer.note ? `\nГород/комментарий: ${esc(customer.note)}` : ""}\n\n${body}\n\n<b>Итого: ${kzt(total)}</b>`,
          reply_markup: { inline_keyboard: contactKb(from, customer.phone) } });
        if (!r.ok) console.error("Не удалось отправить заявку владельцу:", JSON.stringify(r));
      } else console.error("OWNER_CHAT_ID не задан");
      return show(cid, mid, `✅ <b>Заявка №${orderId} принята!</b>\nМенеджер свяжется с вами в ближайшее время.\n\n${body}\n\n<b>Итого: ${kzt(total)}</b>`,
        [[u("Написать в WhatsApp", WA)], [b("🏠 Меню", "m")]]);
    }
    case "ret":
      return show(cid, mid, "↩️ <b>Возврат и обмен</b>\n\nВозврат возможен, если товар сохранил товарный вид и не использовался.\n\n<b>Возврат и обмен не принимаются:</b>\n• товар с браком — рассматривается отдельно, свяжитесь с менеджером;\n• разнопарки — тапочки одной пары, различающиеся по модели, цвету или размеру.\n\nЕсть вопрос? Свяжитесь с менеджером в WhatsApp.",
        [[u("Написать менеджеру в WhatsApp", WA)], [b("🏠 Меню", "m")]]);
    case "sup":
      return show(cid, mid, "❓ <b>Поможем с выбором, размерами и заказом</b>\n\nЧастые вопросы:", [
        ...FAQ.map((f, i) => [b(f[0], `q:${i}`)]), [b("✍️ Написать менеджеру", "ask")], [u("WhatsApp", WA), u("Telegram", TGU)], [b("🏠 Меню", "m")]]);
    case "q": { const f = FAQ[Number(arg)]; return f ? show(cid, mid, `<b>${f[0]}</b>\n\n${f[1]}`, [[b("◀️ К вопросам", "sup")], [b("🏠 Меню", "m")]]) : undefined; }
    case "ask": await setState(uid, { step: "ask" }); return show(cid, mid, "Напишите ваш вопрос одним сообщением — мы передадим его менеджеру.", [[b("✖️ Отмена", "m")]]);
    case "ct":
      return show(cid, mid, "📞 <b>Контакты</b>\nДоставка по всему Казахстану\n\nWhatsApp: +7 702 199 3211\nTelegram: @enovabrand\nКонсультант Нурболот — WhatsApp: +996 703 102 992\nПозвонить: +7 702 199 3211",
        [...contactBtns, [b("🏠 Меню", "m")]]);
  }
}

// ── HTTP-сервер
const seen = new Set(); // последние update_id: защита от повторной доставки
async function handleSafe(upd) {
  const id = upd?.update_id;
  if (id !== undefined) { if (seen.has(id)) return; seen.add(id); if (seen.size > 2000) seen.delete(seen.values().next().value); }
  try { await handle(upd); }
  catch (e) {
    console.error("Ошибка обработки обновления:", safeErr(e));
    const chat = (upd.message ?? upd.callback_query?.message)?.chat;
    if (chat?.type === "private")
      await tg("sendMessage", { chat_id: chat.id, text: "⚠️ Временная ошибка. Попробуйте ещё раз через минуту или напишите нам в WhatsApp.", reply_markup: { inline_keyboard: [contactBtns[0]] } });
  }
}
const readBody = (req) => new Promise((resolve, reject) => {
  let s = "";
  req.on("data", (c) => { s += c; if (s.length > 1_000_000) { reject(new Error("too large")); req.destroy(); } });
  req.on("end", () => resolve(s)); req.on("error", reject);
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/healthz") { res.writeHead(200); return res.end("ok"); }
    if (req.method === "GET" && url.pathname.startsWith("/images/")) {
      const name = url.pathname.slice("/images/".length);
      if (!Object.hasOwn(IMAGES, name)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" });
      return res.end(Buffer.from(IMAGES[name], "base64"));
    }
    if (req.method === "POST" && url.pathname === "/webhook") {
      if (!WH_SECRET || !safeEq(req.headers["x-telegram-bot-api-secret-token"] ?? "", WH_SECRET)) { res.writeHead(401); return res.end("forbidden"); }
      const body = await readBody(req);
      res.writeHead(200); res.end("ok"); // отвечаем сразу, чтобы Telegram не повторял запрос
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

const SECRET_OK = /^[A-Za-z0-9_-]{1,256}$/.test(WH_SECRET); // ограничение Telegram для secret_token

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

async function status() {
  const out = {
    node: process.version, token_set: !!TOKEN, webhook_secret_set: !!WH_SECRET, webhook_secret_valid: SECRET_OK,
    owner_chat_id_set: !!OWNER, public_url: BASE || null, database_url_set: !!E("DATABASE_URL"),
  };
  try { await q("select 1"); const { rows } = await pool.query("select count(*)::int as n from shop_products"); out.database = "ok"; out.products = rows[0].n; }
  catch (e) { out.database = "ERROR: " + safeErr(e); }
  const w = await tg("getWebhookInfo", {});
  out.webhook = w.ok
    ? { url: w.result.url, expected: BASE ? `${BASE}/webhook` : null, pending_updates: w.result.pending_update_count, last_error: w.result.last_error_message ?? null }
    : { error: w.description };
  return out;
}

async function startup() {
  checkEnv();
  // 1) Webhook регистрируется независимо от БД, иначе сбой базы «глушит» бота.
  if (TOKEN && BASE && SECRET_OK) {
    const me = await tg("getMe", {});
    if (me.ok) console.log(`Бот: @${me.result.username}`); else console.error("getMe не прошёл: токен неверный или отозван");
    const r = await tg("setWebhook", { url: `${BASE}/webhook`, secret_token: WH_SECRET, allowed_updates: ["message", "callback_query"] });
    console.log("setWebhook:", JSON.stringify(r));
  } else console.warn("Webhook НЕ подключён: исправьте настройки выше.");
  // 2) База данных и таблицы.
  try { await ensure(); console.log("База данных готова"); }
  catch (e) { console.error("Ошибка подключения к базе:", safeErr(e)); }
}

server.on("error", (e) => { console.error("Ошибка HTTP-сервера:", safeErr(e)); process.exit(1); });
server.listen(PORT, "0.0.0.0", () => { console.log("Слушаю порт", PORT); startup().catch((e) => console.error("Ошибка запуска:", safeErr(e))); });

// Корректное завершение (Render шлёт SIGTERM при перезапуске/деплое).
let closing = false;
function shutdown(sig) {
  if (closing) return; closing = true;
  console.log(`${sig}: завершаю работу`);
  setTimeout(() => process.exit(0), 8000).unref();
  server.close(() => pool.end().finally(() => process.exit(0)));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", safeErr(e)));
process.on("uncaughtException", (e) => console.error("uncaughtException:", safeErr(e)));
