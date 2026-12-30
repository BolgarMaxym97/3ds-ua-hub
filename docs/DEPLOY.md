# Розгортання Worker (вручну, один раз)

Worker `3ds-ua-hub` віддає каталог, файли й приймає статистику. Код — у `worker/`, усі
команди звідти.

## Розробка

```bash
npm install
npm test                 # Vitest у рантаймі Workers, локальні D1 і R2
npm run typecheck
npx wrangler d1 migrations apply 3ds-ua-hub --local    # один раз перед `npm run dev`
npm run keygen && printf 'SIGNING_KEY=%s\n' "$(cat .signing-key.json)" > .dev.vars && rm .signing-key.json   # тестовий ключ для dev
printf 'TURNSTILE_SECRET=1x0000000000000000000000000000000AA\nIP_SALT_KEY=%s\nVERDICT_HMAC=%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" >> .dev.vars   # Turnstile, що завжди пропускає
npm run dev              # http://localhost:8787
```

## Перше розгортання

```bash
npx wrangler login

npx wrangler d1 create 3ds-ua-hub
```

Команда друкує `database_id`. Встав його у `wrangler.jsonc` замість нулів. Коли Wrangler
запропонує додати базу сам, відповідай «no», бо зв'язка вже прописана.

```bash
npx wrangler r2 bucket create 3ds-ua-hub-files
npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0001_catalog.sql ✅, 0002_events.sql ✅

npm run keygen
```

`keygen` робить дві речі:

1. **Приватний ключ** записує у файл `worker/.signing-key.json`. Файл git не бачить, а на
   екран ключ не виводиться, тож його неможливо випадково вставити в чат чи issue. Задай
   його Worker, збережи в менеджері паролів і видали з диска:
   ```bash
   npx wrangler secret put SIGNING_KEY < .signing-key.json
   rm .signing-key.json
   ```
2. **Публічний ключ (32 байти, hex)** друкує на екран. Він не секрет: його вшиваємо в
   застосунок (`app/source/catalog_key.h`).

Ключ генерується один раз. Новий ключ = нова версія застосунку, бо старі консолі перестануть
довіряти каталогу.

```bash
npx wrangler deploy                                      # друкує https://3ds-ua-hub.<акаунт>.workers.dev
curl http://3ds-ua-hub.<акаунт>.workers.dev/v1/health    # очікуй: ok
curl -sI http://3ds-ua-hub.<акаунт>.workers.dev/v1/catalog | grep -i x-signature
```

Адреса `http://3ds-ua-hub.<акаунт>.workers.dev` іде в застосунок (`HUB_URL` в
`app/source/paths.h`). Змінити її потім можна лише новою версією застосунку.

## Домен 3ds.uagamehub.com

Сайт живе на `https://3ds.uagamehub.com` (`routes` і `vars.SITE_URL` у `wrangler.jsonc`; DNS і
сертифікат створює `wrangler deploy`). Адреса `workers.dev` — той самий Worker, і вона **має працювати
завжди**: на неї ходять застосунок (http), QR-код FBI, вебхук Telegram, `HUB_URL` GitHub Actions і всі,
хто підключив MCP, RSS чи API до переїзду. Не вимикай `workers_dev` і не перейменовуй Worker.

- `vars.MOVED_STATUS`: `""` — сторінки відкриваються на обох адресах; `"302"` або `"301"` — сторінки
  зі старої адреси ведуть на нову. `/my` і `/submission/*` лишаються: їхні cookie прив'язані до адреси.
  API, файли, RSS і завантаження не редиректяться ніколи (`worker/src/seo.ts`).
- Віджет Turnstile має містити обидва домени: `uagamehub.com` (разом з піддоменами) і `workers.dev`-адресу.
- У зоні `uagamehub.com` не вмикай Always Use HTTPS і Bot Fight Mode: другий блокує RSS-читалки, ботів і MCP.

Головна `https://uagamehub.com` з посиланнями на обидва хаби — окремий маленький Worker у `landing/`:
`cd worker && npx wrangler deploy -c ../landing/wrangler.jsonc`.

## Оновлення застосунку з консолі

Останній опублікований рядок `hub_releases` іде в підписаний каталог (`hub`), і Hub від 1.5.0
пропонує цю версію. Один раз, **до** релізу 1.5.0 (старий Worker відхиляє подію `hub_update`):

```bash
npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0024_hub_releases.sql ✅
npx wrangler deploy
```

Кожен реліз, з кореня репозиторію, після `make cia`:

```bash
make hub-release NOTES=notes.txt        # звіряє CIA й нотатки, пише build/hub-release-<версія>/, у прод не ходить
build/hub-release-<версія>/upload.sh    # CIA в R2 і чернетка в D1
```

Спершу перевір на консолі, що саме цей CIA встановлюється й запускається. Потім опублікуй (з `worker/`):

```bash
npx wrangler d1 execute 3ds-ua-hub --remote --command "UPDATE hub_releases SET published = 1 WHERE version = '<версія>'"
```

Відкликати — те саме з `published = 0`: каталог повернеться до попередньої опублікованої версії.
Консолі, що вже оновились, лишаться на новій. Опублікований CIA не перезаписуй: випусти нову версію.

## Завантаження перекладів через сайт

Сайт (`worker/web`) збирається під час `wrangler deploy` і роздається тим самим Worker.
Форма «Додати переклад» потребує кількох налаштувань (один раз):

1. **Turnstile.** Dashboard → Turnstile → Add widget, домен `3ds-ua-hub.<акаунт>.workers.dev`,
   режим Managed. Site key встав у `wrangler.jsonc` → `vars.TURNSTILE_SITE_KEY` (зараз там
   тестовий ключ, з яким прод-секрет не пропустить жодної заявки). Secret key:
   ```bash
   npx wrangler secret put TURNSTILE_SECRET
   ```
2. **Сіль для лічильника заявок з IP** (будь-який довгий випадковий рядок, IP не зберігаються):
   ```bash
   openssl rand -hex 32 | npx wrangler secret put IP_SALT_KEY
   ```
3. **Листи зі статусом** (необов'язково). brevo.com → безкоштовний акаунт → Senders: підтвердь
   `bolgar.maxym@gmail.com` (`vars.EMAIL_FROM`) → SMTP & API → API key:
   ```bash
   npx wrangler secret put BREVO_API_KEY
   ```
   Без ключа листи не надсилаються, решта працює.
4. **Глибока перевірка (GitHub Action `validate-submission.yml`).** Workflow має бути в `main`.
   Fine-grained token лише на цей репозиторій, право **Contents: Read and write**:
   ```bash
   npx wrangler secret put GH_DISPATCH_TOKEN
   V=$(openssl rand -hex 32)
   printf %s "$V" | gh secret set VERDICT_HMAC --repo BolgarMaxym97/3ds-ua-hub
   printf %s "$V" | npx wrangler secret put VERDICT_HMAC
   unset V
   gh variable set HUB_URL --repo BolgarMaxym97/3ds-ua-hub --body https://3ds-ua-hub.<акаунт>.workers.dev
   ```
   Токен живе до року: коли він спливе, заявки падатимуть з «не вдалося запустити перевірку».
   Локально Action можна прогнати на заявці з `wrangler dev` (`VERDICT_HMAC` з `.dev.vars`):
   `HUB_URL=http://127.0.0.1:8787 SUBMISSION_ID=<id> VERDICT_HMAC=… npm run validate-submission`.
5. **Модерація в Telegram.** Бот від @BotFather (натисни в ньому Start), свій ID — від @userinfobot:
   ```bash
   npx wrangler secret put TG_BOT_TOKEN
   npx wrangler secret put ADMIN_TG_ID
   W=$(openssl rand -hex 32); printf %s "$W" | npx wrangler secret put TG_WEBHOOK_SECRET
   # після deploy:
   read -s T; curl -s "https://api.telegram.org/bot$T/setWebhook" -d url=https://3ds-ua-hub.bolgar-maxym.workers.dev/v1/tg/webhook \
     -d secret_token="$W" -d 'allowed_updates=["callback_query"]'; unset T W
   ```
   Бот пише `ADMIN_TG_ID` і слухає його кнопки. Якщо Telegram був недоступний, Cron
   надішле повідомлення ще раз протягом години.

   **Резервний модератор** (необов'язково). Заявку, яку основний модератор не вирішив за
   `vars.BACKUP_AFTER_HOURS` годин (24), щогодинний Cron надсилає другій людині з тими самими
   кнопками, без пошти автора. Далі вирішує той, хто натисне перший, інший отримує повідомлення.
   Ця людина має спершу натиснути **Start** у боті, інакше Telegram не дасть їй написати:
   ```bash
   npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0021_backup_moderator.sql ✅
   npx wrangler secret put BACKUP_TG_ID                     # її ID від @userinfobot
   npx wrangler deploy
   ```
   Вимкнути: `npx wrangler secret delete BACKUP_TG_ID`. Заявки з Game Shelf передаються так само,
   як із сайту. Повідомлення без кнопок (помилки перевірок, прив'язка Game Shelf, форма
   зворотного зв'язку) ідуть лише основному модератору.
6. **Прибирання R2.** Cron щогодини видаляє файли заявок, на які не дочекались файлів чи
   перевірки. Правило lifecycle — запасний варіант, якщо Cron колись не спрацює:
   ```bash
   npx wrangler r2 bucket lifecycle add 3ds-ua-hub-files incoming-cleanup --prefix incoming/ --expire-days 14
   ```
7. Міграція й деплой:
   ```bash
   npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0009_submissions.sql ✅, 0010_submission_notified.sql ✅
   npx wrangler deploy
   curl -s https://3ds-ua-hub.<акаунт>.workers.dev/v1/upload/status   # очікуй {"open":true,...}
   ```

Чому файли заявки не дійшли (`upload_error`: код, файл, скільки надіслано, чого бракує):

```bash
npx wrangler d1 execute 3ds-ua-hub --remote --command \
  "SELECT id, slug, status, created_at, upload_error FROM submissions WHERE upload_error IS NOT NULL ORDER BY created_at DESC LIMIT 20"
```

Закрити прийом: `vars.UPLOADS_ENABLED` будь-що, крім `"true"`, і `wrangler deploy`. Форма
закривається й сама, коли в R2 лишилося б менше 1 ГБ вільного місця з 10 ГБ.

## API для партнерів

Таблиці `partners` і `partner_usage`, маршрут `/v1/partner/*` (docs/PARTNER_API.md):

```bash
npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0013_partners.sql ✅
npx wrangler deploy                                      # ratelimit PARTNER_LIMIT і var PARTNER_DAILY_DOWNLOADS
curl -s -o /dev/null -w '%{http_code}\n' https://3ds-ua-hub.<акаунт>.workers.dev/v1/partner/catalog   # очікуй 401
```

Токени видаються вручну: `node scripts/partner-token.mjs "<назва>"` друкує токен і команду для D1.

## MCP: заявки без сайту

Агент автора надсилає заявку через `3ds-ua-hub-mcp` (docs/MCP.md): замість Turnstile — код з листа.
Нових секретів не треба: коди хешуються `IP_SALT_KEY`, листи шле `BREVO_API_KEY`.

```bash
npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0023_email_codes.sql ✅
npx wrangler deploy
```

Сам сервер викладається разом із сайтом (`worker/web/mcp-file.ts`), тож перед першим деплоєм
потрібен `npm ci` у `mcp/`.

## RSS і JSON про нові переклади

`/feed/` і `/api/v1/updates` (docs/FEED.md) читають таблицю `catalog_events`. Її ведуть тригери на
`translations`: публікація заявки, Game Shelf чи SQL вручну — подія з'являється сама, щойно
змінилась `version` або `published`. Міграція заповнює її тим, що вже є в каталозі.

```bash
npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0022_catalog_events.sql ✅
npx wrangler deploy
curl -s 'https://3ds-ua-hub.<акаунт>.workers.dev/api/v1/updates?limit=3' | python3 -m json.tool
```

Зайву подію (наприклад, помилково вписану версію) прибирають вручну:
`DELETE FROM catalog_events WHERE id = <число з id події>`.

## Імпорт з Game Shelf

Щогодинний Cron читає каталог хабу на Game Shelf (`GAMESHELF_URL`) і бере переклади, яких у нас
ще немає (ні slug, ні Title ID). Не більше `GAMESHELF_PER_RUN` за годину він запускає Action
`import-gameshelf.yml`. Той робить із перекладу звичайну заявку:
- `patch.zip` з `luma/titles/<TID>/`;
- іконку й банер з обкладинки;
- скріни 400×480.

Далі заявка йде як з сайту: `validate-submission.yml` → Telegram з ✅/❌. CIA не беруться.

Новий файл (інша `revision`) перекладу, опублікованого з Game Shelf, приходить так само, як
«🔄 Оновлення»:
- оновлюються файли, версія, «що нового», відсотки й автори; назва, опис, картинки й версії гри
  лишаються як у каталозі;
- якщо версія на Game Shelf не більша за нашу, наша зростає сама: 1.2 → 1.2.1;
- поки попередня заявка чекає на рішення, наступна не створюється;
- ті самі файли, що вже в каталозі, заявки не створюють (`check.txt` не порівнюється);
- якщо в новому архіві немає `check.txt`, лишається той, що в каталозі;
- оновлення, яке прибрало б гру з каталогу або додало б гру з іншого перекладу, відхиляється з ⚠️;
- переклади, що потрапили в каталог інакше (`skipped`, «Уже в каталозі.»), не чіпаються, доки їх
  не прив'язано.

**Прив'язка** такого перекладу до Game Shelf (лише Luma-патч без власника, один `gs_id` на переклад;
решту відхиляє сама база):

```bash
node scripts/gameshelf-link.mjs 274 metroid-samus-returns   # друкує команду для D1
node scripts/gameshelf-link.mjs 274 --unlink                # відв'язати
```

Наступний Cron звіряє Title ID, запам'ятовує нинішній файл і пише в Telegram «🔗 Прив'язано» з
авторами обох сторін. Нічого не імпортує: оновленням стане лише наступний новий файл. Автори в
прив'язаних перекладах лишаються як у каталозі.

Невдачі приходять у Telegram одним рядком, і заявки з
сайту теж.

Ключ `gsh_…` створюється в кабінеті Game Shelf → «3DS Хаб» → «API хабу». Він живе лише в
секретах Worker: файли Action бере через Worker (`/v1/import/gs/<id>/file/<key>`).

```bash
npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0014_gameshelf.sql ✅
npx wrangler secret put GAMESHELF_KEY                    # gsh_…; без нього імпорт вимкнений
npx wrangler deploy                                      # vars GAMESHELF_URL, GAMESHELF_PER_RUN
```

Action використовує ті самі `HUB_URL` (variable) і `VERDICT_HMAC` (secret), що й перевірка, а
запускає його той самий `GH_DISPATCH_TOKEN`.

```bash
# що прийшло з Game Shelf і що з ним сталося
npx wrangler d1 execute 3ds-ua-hub --remote --command \
  "SELECT gs_id, title, status, note, attempts, submission_id FROM gameshelf_items ORDER BY updated_at DESC LIMIT 20"
# спробувати ще раз (наприклад, після виправлення на Game Shelf): наступний Cron прочитає
# каталог заново й поставить переклад у чергу
npx wrangler d1 execute 3ds-ua-hub --remote --command \
  "DELETE FROM gameshelf_items WHERE gs_id = 231; UPDATE gameshelf_state SET etag = NULL"
```

## Форма «Повідомити про проблему» (/feedback)

Заявки ніде не зберігаються: Worker (`src/feedback.ts`) одразу шле їх у Telegram того самого
бота (`TG_BOT_TOKEN`, `ADMIN_TG_ID`), а заявку про переклад з `owner_email` ще й листом автору
(Brevo, Reply-To на пошту людини, якщо вона її вказала). Листів авторам не більше 10 на переклад
і 50 на все за добу, лічильник у `feedback_sends`. Turnstile той самий, що й у формі завантаження.

```bash
npx wrangler d1 migrations apply 3ds-ua-hub --remote     # очікуй 0018_feedback_sends.sql ✅
npx wrangler deploy
```

## Чому HTTP, а не HTTPS

Вбудований TLS 3DS не може підключитися до workers.dev, це перевірено на 3ds-ua-stats. Тому
консоль ходить по HTTP, але нічого не приймає на віру:

- каталог підписаний Ed25519, а застосунок перевіряє підпис вшитим публічним ключем;
- у каталозі є sha256 кожного файлу, і архів з іншим хешем застосунок не встановить.

## Статистика

```bash
# усе про одну консоль (ID з екрана «Допомога», без дефіса)
npx wrangler d1 execute 3ds-ua-hub --remote --command \
  "SELECT received_at, event, slug, variant_region, title_id, manual, risky, error_code, error_stage FROM events WHERE install_id = 'K7QM29XD' ORDER BY received_at"

# встановлення за українізаторами
npx wrangler d1 execute 3ds-ua-hub --remote --command \
  "SELECT slug, COUNT(DISTINCT install_id) AS consoles FROM events WHERE event = 'install' GROUP BY slug ORDER BY consoles DESC"

# які ігри люди вибирають вручну: кандидати в нові Title ID
npx wrangler d1 execute 3ds-ua-hub --remote --command \
  "SELECT slug, title_id, COUNT(*) FROM events WHERE manual = 1 GROUP BY slug, title_id ORDER BY 3 DESC"
```

Workers Logs вимкнено (`observability.enabled: false`), тож Cloudflare теж не зберігає IP.
