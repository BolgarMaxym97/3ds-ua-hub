# API для сайтів-партнерів

Сайти, які хочуть показувати українські переклади 3DS-ігор з каталогу 3DS UA Hub, можуть забирати каталог і архіви через це API. Токен видає власник Hub: напишіть йому, контакти на [сторінці API](https://3ds.uagamehub.com/api-docs).

## Правила

- **Автори.** Біля кожного перекладу показуйте його авторів (`authors`, посилання `authors_url`) і посилання на сторінку перекладу в Hub (`page`).
- **Архіви зберігайте в себе.** Завантажте файл один раз на версію і роздавайте відвідувачам зі свого сервера. Не давайте їм прямих посилань на `url` з API: кожне таке завантаження йде в ліміт токена.
- **Токен тримайте на сервері.** Не вставляйте його в JavaScript сторінки. API не віддає CORS-заголовків, тож запити з браузера все одно не спрацюють.
- **Перевіряйте sha256.** Порівнюйте хеш кожного завантаженого файлу з `sha256` з каталогу.
- **Зниклий переклад приберіть.** Автор може не дозволити розміщувати свій переклад на інших сайтах. Такого перекладу немає в каталозі API, а його файли відповідають `404`. Якщо переклад зник із каталогу, приберіть його й у себе.

## Запити

Кожен запит передає токен у заголовку:

```
Authorization: Bearer uahp_…
```

| Запит | Що повертає |
|---|---|
| `GET /v1/partner/catalog` | Каталог (JSON, формат нижче). Підтримує `ETag` / `If-None-Match`. |
| `GET` або `HEAD /v1/partner/f/<key>` | Файл: zip-архів патча, іконку, банер, обкладинку чи скріншот. Підтримує `Range`. |

Адреса сервера: `https://3ds.uagamehub.com`. Попередня, `https://3ds-ua-hub.bolgar-maxym.workers.dev`,
працює далі так само: з тими самими токенами й без редиректів.

```bash
H="Authorization: Bearer $HUB_TOKEN"
# каталог; збережіть ETag і надсилайте його наступного разу
curl -s -D headers.txt -H "$H" https://3ds.uagamehub.com/v1/partner/catalog -o catalog.json
curl -s -H "$H" -H 'If-None-Match: "p1-…"' https://3ds.uagamehub.com/v1/partner/catalog   # 304, якщо нічого не змінилося
# архів: беріть url з каталогу
curl -s -H "$H" -o eur.zip "<variants[].url>" && shasum -a 256 eur.zip
```

## Формат каталогу (v1)

```json
{
  "v": 1,
  "updated": "2026-11-05T10:00:00Z",
  "items": [
    {
      "slug": "kirby",
      "title": "Kirby: Planet Robobot",
      "kind": "patch",
      "version": "1.2.0",
      "released": "2026-10-01",
      "updated": "2026-11-05T10:00:00Z",
      "description": "…",
      "changelog": "…",
      "authors": "Side Quest",
      "authors_url": "https://…",
      "text": 100,
      "textures": 80,
      "installs": 42,
      "page": "https://3ds.uagamehub.com/t/kirby",
      "icon":   { "url": "…/v1/partner/f/kirby/icon.png",   "sha256": "…" },
      "banner": { "url": "…/v1/partner/f/kirby/banner.png", "sha256": "…" },
      "image":  { "url": "…/v1/partner/f/kirby/web.jpg",    "sha256": "…" },
      "screenshots": [{ "url": "…/v1/partner/f/kirby/shots/1.png", "sha256": "…", "caption": "…" }],
      "variants": [
        {
          "region": "EUR",
          "tid": "0004000000183600",
          "product": "CTR-P-AT3P",
          "game_version": 7280,
          "game_version_name": "1.4",
          "url": "…/v1/partner/f/kirby/patch/1.2.0/eur.zip",
          "size": 1048576,
          "sha256": "…"
        }
      ]
    }
  ]
}
```

- `kind`: `patch` — Luma-патч (zip, який розпаковується в `luma/titles/<tid>/` на SD-карті); `cia` — окремий CIA-файл. Для `cia` у варіанті може бути `data` (`url`, `size`, `sha256`, `dir`): zip, який розпаковується в теку `dir` на SD-карті.
- `text`, `textures`: скільки перекладено, у відсотках; `null` — невідомо.
- `icon` (48×48), `banner` (400×120), `image` (обкладинка JPEG/PNG): можуть бути `null`.
- `game_version`: для якої версії гри патч: технічний номер оновлення (`major·1024 + minor·16 + micro`, тож 7280 — це 7.7.0 у FBI); `0` — без оновлень, `null` — будь-яка.
- `game_version_name`: те саме оновлення, як його називає сама гра (`1.4`); `null` — невідомо.
- Нові поля можуть з'являтися у v1 без попередження, тому ігноруйте невідомі. Якщо формат зміниться несумісно, `v` стане 2.

## Ліміти

| Що | Ліміт |
|---|---|
| Запити за хвилину на токен | 30 |
| Запити каталогу за добу (UTC) | 100 за замовчуванням |
| Архіви за добу (UTC) | 300 за замовчуванням |

- Не рахуються: відповідь `304` на каталог, запит `HEAD` і картинки (`.png`, `.jpg`: іконка, банер, обкладинка, скріншоти). Для картинок діє лише ліміт за хвилину. Зберігайте їх у себе і завантажуйте заново, тільки коли зміниться `sha256`.
- Рахується: кожен `GET` архіву (`.zip`, `.cia`), зокрема докачування з `Range`.
- Якщо потрібні більші ліміти, напишіть власнику Hub.

## Помилки

Відповідь з помилкою має вигляд `{"error": "<код>", "message": "<текст українською>"}`.

| Статус | Код | Що сталося |
|---|---|---|
| 401 | `NO_TOKEN` | немає заголовка `Authorization: Bearer …` |
| 401 | `BAD_TOKEN` | невідомий токен |
| 403 | `DISABLED` | доступ за токеном вимкнено |
| 404 | — | такого файлу немає |
| 429 | `RATE_LIMIT` | забагато запитів за хвилину |
| 429 | `DAILY_LIMIT` | вичерпано добовий ліміт токена |
| 429 | `GLOBAL_LIMIT` | вичерпано спільний добовий ліміт усіх партнерів |

Відповідь `429` містить `Retry-After`: через скільки секунд можна повторити запит.

---

## Для власника Hub: керування токенами

Токени зберігаються в таблиці `partners` (міграція `0013_partners.sql`) лише як sha256.

```bash
cd worker
# новий токен: скрипт друкує токен (передайте його партнеру приватно) і команду, яку треба виконати
node scripts/partner-token.mjs "Назва сайту" --downloads 300 --catalog 100

# список партнерів
npx wrangler d1 execute 3ds-ua-hub --remote --command \
  "SELECT id, name, daily_downloads, daily_catalog, disabled, created_at FROM partners"

# вимкнути / увімкнути
npx wrangler d1 execute 3ds-ua-hub --remote --command "UPDATE partners SET disabled = 1 WHERE id = 1"

# прибрати переклад від партнерів (або повернути: = 1); автор вирішує це галочкою у формі завантаження
npx wrangler d1 execute 3ds-ua-hub --remote --command "UPDATE translations SET partners_allowed = 0 WHERE slug = 'kirby'"

# змінити ліміти
npx wrangler d1 execute 3ds-ua-hub --remote --command "UPDATE partners SET daily_downloads = 1000 WHERE id = 1"

# використання за останні дні (partner_id 0 — усі партнери разом)
npx wrangler d1 execute 3ds-ua-hub --remote --command \
  "SELECT u.day, u.partner_id, p.name, u.catalog, u.downloads FROM partner_usage u LEFT JOIN partners p ON p.id = u.partner_id ORDER BY u.day DESC, u.partner_id LIMIT 50"
```

Як поводяться зміни:

- Вимкнення чи зміна лімітів починає діяти протягом хвилини (Worker тримає дані партнера в пам'яті до `CATALOG_CACHE_SECONDS`).
- Спільний ліміт усіх партнерів задає `vars.PARTNER_DAILY_DOWNLOADS` у `worker/wrangler.jsonc`, за замовчуванням 5000 файлів на добу.
- Історію використання старшу за 90 днів Cron видаляє щогодини.

Відкритими лишаються `/v1/catalog` і `/v1/f/`, бо їх читає застосунок на консолі. Тому токен не захищає дані. Він дає партнерам стабільний формат, облік використання і ліміти, а вам — можливість вимкнути партнера.
