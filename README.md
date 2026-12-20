# ENOVA BRAND — Telegram-магазин (бот для клиентов)

Клиент открывает бота → выбирает ассортимент (Мужские / Женские / Популярные) → смотрит карточки с фото и ценой →
добавляет в корзину упаковками по 6 пар → оставляет телефон → **заявка приходит владельцу в Telegram** (с кнопками «WhatsApp клиента» и «Telegram клиента»).
Также в боте: Возврат и обмен, Поддержка / FAQ, «Написать менеджеру», Контакты (WhatsApp, Telegram, Нурболот, 2ГИС).

## Что внутри
```
supabase/migrations/20261220000001_shop.sql   таблицы + 4 товара как на сайте
supabase/functions/shop-bot/index.ts          код бота
supabase/config.toml                          verify_jwt = false (нужно для Telegram)
images/p1.jpg … p4.jpg                        фото товаров
```

## Запуск (всё через телефон или браузер, без установки программ)
1. **Supabase.** На supabase.com создайте проект (бесплатного тарифа достаточно).
2. **Таблицы.** SQL Editor → New query → вставьте `20261220000001_shop.sql` → Run.
3. **Фото.** В GitHub-репозитории сайта (`enovabrand`) нажмите Add file → Upload files, загрузите папку `images` с файлами p1–p4.jpg.
   Проверьте, что открывается `https://enovabrand.github.io/enovabrand/images/p1.jpg`. (Если фото нет, бот покажет карточки без фото.)
4. **Бот.** В Telegram откройте @BotFather → `/newbot` → задайте имя и username → получите **токен** (никому не показывайте; при утечке — `/revoke`).
5. **Ваш ID.** Откройте @userinfobot, он покажет ваш числовой ID (или отправьте `/id` вашему боту после шага 8).
6. **Секреты.** Supabase → Edge Functions → Secrets, добавьте:
   - `TELEGRAM_BOT_TOKEN` — токен из шага 4
   - `TELEGRAM_WEBHOOK_SECRET` — любая случайная строка (латиница, цифры, `_`, `-`; 32+ символа)
   - `OWNER_CHAT_ID` — ваш ID из шага 5
7. **Функция.** Edge Functions → Deploy a new function → Via Editor, имя `shop-bot`, вставьте код из `index.ts`, **выключите Verify JWT**, Deploy.
8. **Webhook.** Откройте в браузере (подставьте значения):
   `https://api.telegram.org/bot<ТОКЕН>/setWebhook?url=https://<ID_ПРОЕКТА>.supabase.co/functions/v1/shop-bot&secret_token=<TELEGRAM_WEBHOOK_SECRET>`
   В ответе должно быть `"ok":true`.
9. **Важно:** сами откройте бота и нажмите `/start`. Иначе бот не сможет писать вам заявки.
10. Сделайте тестовый заказ с другого аккаунта.

## Как менять товары (без кода)
Supabase → Table Editor → `shop_products`: меняйте цену, название, описание; добавьте строку — появится новый товар;
`is_active = false` скрывает товар; `is_popular` — раздел «Популярные»; `pack_size` — упаковка (мин. заказ).
Заявки хранятся в `shop_orders` (поле `status`: new / in_work / done / cancelled).

## Безопасность
- Токен и секреты только в Supabase Secrets, в код и на сайт не вставляются.
- Webhook принимает только запросы с вашим секретным заголовком.
- Таблицы закрыты для анонимного доступа, ими пользуется только бот.
- В заявках хранятся имя, телефон и Telegram клиента — не публикуйте базу.
