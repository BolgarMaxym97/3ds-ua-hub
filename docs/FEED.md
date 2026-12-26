# Нові переклади: RSS і JSON для ботів

3DS UA Hub віддає нові переклади й оновлення двома способами: RSS-стрічкою і JSON. Обидва публічні,
без ключів, лише на читання. Назви полів ті самі, що в API Game Shelf, тож один бот читає обидва сайти.

| | |
|---|---|
| Базова адреса | `https://3ds.uagamehub.com` (попередня, `https://3ds-ua-hub.bolgar-maxym.workers.dev`, працює далі) |
| Методи | `GET`, `HEAD` (і `OPTIONS` для CORS) |
| CORS | `Access-Control-Allow-Origin: *` |
| Дати | ISO 8601 в UTC: `2026-12-24T18:00:00Z` |
| Кешування | `ETag`, `Cache-Control: public, max-age=300`. Надсилайте `If-None-Match` — отримаєте `304` без тіла |

Події двох типів: `new` — у каталозі з'явився переклад; `update` — вийшла нова версія перекладу, який
уже був у каталозі.

## RSS

`/feed/` — останні 30 подій, найновіша перша. `?type=new` — лише нові переклади, `?type=update` —
лише оновлення.

У `<item>`: `title`, `link` (сторінка перекладу), `guid` (той самий, що `id` у JSON), `pubDate`,
`category` (3DS), `hub:titleId` (Title ID гри, по одному на кожен варіант перекладу; атрибут `region` — його регіон;
простір імен `https://3ds.uagamehub.com/ns/feed`), `description` (готовий текст без HTML), `content:encoded` (HTML з обкладинкою,
списком змін і Title ID), `enclosure` і `media:content` (обкладинка, якщо є).

## GET /api/v1/updates

| Параметр | За замовчуванням | Що робить |
|---|---|---|
| `since` | — | події, що з'явились **після** цієї дати (ISO 8601, `2026-12-24` або Unix-час) |
| `until` | — | події **до** цієї дати |
| `type` | `new,update` | `new`, `update` або обидва через кому |
| `limit` | 20 | 1–100 |
| `page` | 1 | номер сторінки, 1–1000 |

```json
{
  "items": [
    {
      "id": "update-42",
      "type": "update",
      "date": "2026-12-24T18:00:00Z",
      "title": "Оновлення перекладу: Super Mario 3D Land (3DS) — v1.1.0",
      "summary": "Оновлення перекладу: Super Mario 3D Land (3DS) — v1.1.0. Виправлено титри. Від Side Quest.",
      "url": "https://3ds.uagamehub.com/t/super-mario-3d-land",
      "game": {
        "slug": "super-mario-3d-land",
        "title": "Super Mario 3D Land",
        "platform": { "slug": "3ds", "name": "Nintendo 3DS", "short": "3DS" },
        "description": "…",
        "url": "https://3ds.uagamehub.com/t/super-mario-3d-land",
        "cover": "https://3ds.uagamehub.com/v1/f/super-mario-3d-land/web.jpg",
        "title_ids": [{ "region": "EUR", "title_id": "0004000000053F00" }]
      },
      "translation": { "by": "Side Quest", "authors_url": null, "progress_text": 100, "progress_gfx": 90 },
      "release": { "version": "1.1.0", "changelog_text": "Виправлено титри" }
    }
  ],
  "count": 1,
  "latest": "2026-12-24T18:00:00Z",
  "page": 1,
  "has_more": false,
  "next": null
}
```

Поля без значення приходять як `null`, а `game.title_ids` без варіантів — як `[]`. Жанрів, року й студій, як у Game Shelf, тут немає.

Типовий цикл бота:

1. Перший запуск: `GET /api/v1/updates?limit=20`, запам'ятати `latest`.
2. Раз на 15–60 хв: `GET /api/v1/updates?since=<latest>`.
3. Якщо `has_more: true` — пройти по `next`.
4. Зберегти `latest` з першої сторінки.

`date` — коли подія з'явилась у каталозі. У перекладів, доданих до появи стрічки, це дата публікації
заявки або релізу.

## Помилки

`{"error": {"code": "…", "message": "…"}}`: `400` `bad_type`, `bad_date`, `bad_limit`, `bad_page`;
`404` `not_found`; `405` `method_not_allowed`.

## Прохання

- Опитуйте не частіше ніж раз на 15 хв.
- Зберігайте `id` опублікованих подій: він не змінюється, навіть якщо текст поправили.
- Ведіть людей на `url`, а не на файл: там регіони, версії гри й встановлення.
- Вказуйте авторів (`translation.by`).
