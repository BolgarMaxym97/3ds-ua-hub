# Як додати українізатор у каталог

Каталог наповнюється вручну: файли кладуться в R2, рядки — в D1. Застосунок бачить лише
те, що опубліковано (`published = 1`). Приклад нижче — Super Mario 3D Land 1.0.0, де один
українізатор має два варіанти: європейську й американську гру.

Усі команди запускаються з папки `worker/`. Щоб спершу потренуватися локально, заміни
`--remote` на `--local`, а `wrangler dev` покаже результат на `http://localhost:8787`.

## Що таке «варіант»

Один українізатор — один рядок у `translations`. Кожна гра, під яку він зроблений, — окремий
рядок у `variants` і окремий файл у R2:

| Регіон | Title ID | Код гри | Файл у R2 |
|---|---|---|---|
| EUR | `0004000000053F00` | `CTR-P-AREP` | `super-mario-3d-land/patch/1.0.0/eur.zip` |
| USA | `0004000000054000` | `CTR-P-AREE` | `super-mario-3d-land/patch/1.0.0/usa.zip` |

Застосунок сам знаходить на консолі гру з одним із цих Title ID і ставить відповідний
архів. Якщо такої гри немає, людина вибирає гру вручну, і застосунок підбирає варіант за
кодом гри (`P` = EUR, `E` = USA, `J` = JPN).

## Як лежать файли в R2

Бакет `3ds-ua-hub-files`, корінь — slug гри:

```
super-mario-3d-land/
  banner.png                    400×120, PNG
  icon.png                      48×48, PNG
  shots/1.png … shots/6.png     400×480, PNG (необов'язково, див. 4а)
  patch/1.0.0/eur.zip
  patch/1.0.0/usa.zip
some-cia-game/
  cia/1.0/eur.cia
```

- **slug:** латиниця в нижньому регістрі, цифри й дефіси (`super-mario-3d-land`).
- **Версія в шляху:** обов'язкова. Новий випуск — нова папка, старий файл ніколи не
  перезаписується. Так консоль, що качала 1.0.0, не отримає половину 1.0.1.
- **Інші шляхи:** Worker не віддасть.

## 1. Зібрати архів патча

Архів містить те, що лежить **всередині** `luma/titles/<TID>/`, без самої папки з Title ID:

```bash
cd <переклад>/dist/eur/luma/titles/0004000000053F00
zip -qrXD ~/hub-upload/eur.zip .

cd <переклад>/dist/usa/luma/titles/0004000000054000
zip -qrXD ~/hub-upload/usa.zip .
```

- **`-X -D`:** без macOS-атрибутів і записів папок, лишаються тільки файли.
- **`unzip -l eur.zip`:** має показати вміст теки гри в корені: `locale.txt` і `romfs/...` (або
  `code.ips` з текою, яку він читає, як `ua/...` у Zelda: A Link Between Worlds).
- **Що може бути в архіві:**
  - `romfs/...` — замінені файли гри;
  - `code.ips` — патч коду, якщо є;
  - інша тека з файлами, якщо `code.ips` сам підміняє файли гри (Zelda ALBW: `ua/`, без LayeredFS-підвисань на Old 3DS);
  - `locale.txt` — якщо є;
  - `check.txt` — необов'язково, див. «Для ручного вибору гри».

**CIA** кладеться як є: `some-cia-game/cia/1.0/eur.cia`.

## 2. Порахувати розмір і sha256

```bash
cd ~/hub-upload
for f in *.zip banner.png icon.png; do echo "$f  $(stat -f %z "$f")  $(shasum -a 256 "$f" | cut -c1-64)"; done
```

Розмір і хеш потрапляють у підписаний каталог. Застосунок відкине файл, якщо хоч один байт
не збігся. Тому **рахуй після останньої зміни файлу** й завантажуй саме цей файл. Якщо
перезібрав zip, хеш зміниться: дата файлів пишеться всередину.

## 3. Завантажити файли в R2

```bash
npx wrangler r2 object put 3ds-ua-hub-files/super-mario-3d-land/patch/1.0.0/eur.zip --file ~/hub-upload/eur.zip --remote
npx wrangler r2 object put 3ds-ua-hub-files/super-mario-3d-land/patch/1.0.0/usa.zip --file ~/hub-upload/usa.zip --remote
npx wrangler r2 object put 3ds-ua-hub-files/super-mario-3d-land/banner.png --file ~/hub-upload/banner.png --remote
npx wrangler r2 object put 3ds-ua-hub-files/super-mario-3d-land/icon.png  --file ~/hub-upload/icon.png  --remote
```

Можна й мишкою в Cloudflare Dashboard → R2 → `3ds-ua-hub-files` → Upload. Тоді папки
створюй руками, точно як у шляху вище.

## 4. Банер та іконка

- **Банер:** рівно 400×120 PNG (10:3), на всю ширину верхнього екрана (400×240). Назву гри й
  регіони застосунок пише сам на темній плашці внизу ліворуч, а тип (патч чи CIA) — у правому
  верхньому куті. Тому логотип у кадрі не потрібен, краще сцена з героями, і важливе не повинно
  лежати в лівому нижньому куті. З великої картинки (напр. 1600×800) виріж прямокутник 10:3 і
  зменш:
  ```bash
  magick img.png -crop 950x285+650+150 +repage -resize '400x120!' -strip banner.png
  ```
  `-crop ШxВ+X+Y` — прямокутник у вихідній картинці; Ш:В має бути 10:3 (950×285, 1000×300,
  1600×480). Подивись результат перед завантаженням.
- **Іконка:** 48×48 PNG, як у меню HOME (у списку застосунок показує її 26 px, на сторінці гри 32 px). Найпростіше взяти іконку гри з її SMDH (GodMode9 →
  гра → `Show title info`, або FBI) і зберегти як PNG.
- **Якщо поки немає:** у SQL пиши `NULL` замість хешу, і застосунок покаже кольоровий квадрат
  з літерами.

## 4б. Обкладинка для сайту (необов'язково)

Застосунок її не використовує, лише сайт (каталог і сторінка перекладу). JPEG або PNG, кожна
сторона 300–1600 px, до 1 МБ; для сайту досить 800 px по довшій стороні.

```bash
npx wrangler r2 object put 3ds-ua-hub-files/<slug>/web.jpg --file cover.jpg --content-type image/jpeg --remote
```

```sql
UPDATE translations SET web_image_sha256 = '<sha256 cover.jpg>', web_image_type = 'jpg' WHERE slug = '<slug>';
```

## 4а. Скріншоти (необов'язково)

До 6 скріншотів перекладу в грі. На сторінці перекладу з'являється підказка `R Скріншоти`,
R відкриває галерею: скріншот на весь верхній екран, внизу підпис і мініатюри, L/R гортають.
Застосунок качає скріншоти, лише коли відкривають сторінку перекладу.

- **Формат:** PNG рівно 400×480 — обидва екрани консолі, як вони стоять: верхній 400×240
  зверху, нижній 320×240 під ним по центру (по 40 px чорного з боків). Без рамок і проміжку між
  екранами. До 512 КБ на файл.
- **Порядок:** `position` 1–6, так їх і гортають. Перший — найкраще видно переклад.
- **Підпис:** що на скріншоті, коротко (`Вибір файлу: «НОВА ГРА»`), або `NULL`. Лише літери, які є
  в шрифті застосунку: кирилиця, латиниця, «», …, ʼ; без символів кнопок на кшталт Ⓐ.
- **R2:** `<slug>/shots/<position>.png`. Заміна скріншота — новий файл на те саме місце й новий
  sha256 у базі.

```bash
npx wrangler r2 object put 3ds-ua-hub-files/super-mario-3d-land/shots/1.png --file ~/hub-upload/shots/1.png --remote
```

```sql
DELETE FROM screenshots WHERE slug = 'super-mario-3d-land';
INSERT INTO screenshots (slug, position, sha256, caption) VALUES
  ('super-mario-3d-land', 1, '<sha256 1.png>', 'Титульний екран: «Натисни A»'),
  ('super-mario-3d-land', 2, '<sha256 2.png>', 'Вибір файлу: «НОВА ГРА»');
```

## 5. Записати рядки в D1

Візьми шаблон `docs/examples/super-mario-3d-land.sql`, підстав розміри й хеші з кроку 2,
збережи копію й виконай:

```bash
npx wrangler d1 execute 3ds-ua-hub --remote --file=~/hub-upload/super-mario-3d-land.sql
```

Поля `translations`:

| Поле | Що писати |
|---|---|
| `slug` | як у R2 |
| `title` | назва гри, як люди її шукають |
| `kind` | `patch` (на SD, потрібна гра) або `cia` (окрема гра) |
| `version` | версія **перекладу**; та сама, що в шляху R2. Для CIA краще, щоб збігалася з версією самого CIA (`makerom -major -minor -micro`): тоді Хаб упізнає CIA, поставлений без нього (FBI, Universal-Updater), як встановлений |
| `text_pct`, `textures_pct` | 0–100 або `NULL` — тоді в застосунку «невідомо» |
| `third_party` | `1` для чужих українізаторів |
| `pinned` | `1` — завжди першим у списку застосунку, хай яке сортування (так стоїть українізатор системи `3ds-ua`); інакше `0` |
| `changelog` | що нового у цій версії, 1–2 речення |
| `min_app` | `NULL` — ставиться будь-яким Hub. Версія (`0.2.0`), якщо переклад потребує новішого Hub: старіші його показують, але «Встановити» заблоковано з «Потрібна v0.2.0» |
| `published` | `0` чернетка, `1` у каталозі |

Поля `variants`:

| Поле | Що писати |
|---|---|
| `region` | `EUR`, `USA`, `JPN`, `KOR`, `CHN`, `TWN` |
| `title_id` | 16 символів, **великі** літери. Для CIA — Title ID самої CIA |
| `product_code` | код гри, напр. `CTR-P-AREP`; для ручного вибору |
| `game_version` | `NULL` = будь-яка; число = потрібна версія оновлення гри у форматі AM (`major·1024 + minor·16 + micro`, тож v1.1.0 = 1040; дивись нижче) |
| `file_key`, `file_size`, `file_sha256` | з кроків 2–3; sha256 **малими** літерами |
| `data_key`, `data_size`, `data_sha256`, `data_dir` | лише для порту з файлами на SD-карті, див. нижче; інакше `NULL` |

База сама відкине типові помилки: малі літери в Title ID, хеш не тієї довжини, відсоток понад 100,
пробіл у slug, варіант для неіснуючого slug.

## 6. Опублікувати й перевірити

```bash
npx wrangler d1 execute 3ds-ua-hub --remote --command "UPDATE translations SET published = 1 WHERE slug = 'super-mario-3d-land'"
curl -s https://3ds-ua-hub.<акаунт>.workers.dev/v1/catalog | python3 -m json.tool | head -40
curl -sI https://3ds-ua-hub.<акаунт>.workers.dev/v1/f/super-mario-3d-land/patch/1.0.0/eur.zip
```

У каталозі мають бути обидва варіанти, а `HEAD` на кожен файл має повернути `200` і той самий
`Content-Length`, що в базі. Перевірити все одним запитом:

```bash
npx wrangler d1 execute 3ds-ua-hub --remote --command "SELECT slug, region, title_id, file_key, file_size FROM variants ORDER BY slug, region"
```

## Окрема гра з файлами на SD-карті (порт)

Деякі порти — CIA-рушій, який читає саму гру з теки на SD-карті (так працює butterscotch для
Undertale: `SD:/3ds/butterscotch/undertale/`). Такий варіант має, крім CIA, ще й **дані**: zip,
який застосунок качає після програми й розпаковує в `data_dir`.

- **Архів даних:** вміст теки гри без самої теки (`data.win`, `mus_*.ogg`, `cache/...` у корені zip),
  `zip -qrXD`. Ключ у R2: `<slug>/data/<version>/<region>.zip`.
- **`data_dir`:** шлях від кореня SD-карти, тільки під `3ds/`, без `/` на кінці й без `..`, не
  `3ds/3ds-ua-hub`. Напр. `3ds/butterscotch/undertale`.
- **Збереження** гри, якщо рушій пише їх у ту саму теку, застосунок не чіпає: при оновленні
  переносить у нову версію, при видаленні лишає.

```sql
INSERT INTO variants (slug, region, title_id, file_key, file_size, file_sha256,
                      data_key, data_size, data_sha256, data_dir) VALUES
  ('undertale', 'EUR', '0004000000EFAD00', 'undertale/cia/1.0/eur.cia', 2280896, '<sha256 cia>',
   'undertale/data/1.0/eur.zip', 142154315, '<sha256 zip>', '3ds/butterscotch/undertale');
```

`data_dir` задається тільки разом з трьома іншими полями даних (база не пропустить інакше).
На консолі потрібно місця: CIA + zip + розпаковані файли.

## CIA на сервері автора (`file_url`)

Так публікуються CIA, надіслані через сайт посиланням (homebrew): варіант має звичайний ключ
`<slug>/cia/<version>/all.cia`, але файлу в R2 немає — `GET /v1/f/<key>` бере його з `file_url`
(з Range, нічого не зберігає). Регіон `ALL`: застосунок бере варіант на будь-якій консолі.
`file_size` і `file_sha256` — того файлу, що був під час перевірки; інший застосунок не встановить.

- `file_url` тільки для ключа з `/cia/` і без даних на SD (`data_*`).
- Cron щогодини пробує посилання, не перевірені добу (до 20 за раз): бите → `link_broken_at`,
  варіант зникає з каталогу, повідомлення в Telegram; ожило → повертається.
- Вручну: `curl -I $HUB/v1/f/<slug>/cia/<version>/all.cia` → 200 і розмір; 502 з
  `X-Fallback-Error` — що не так із посиланням.

## Гра для тих, у кого її немає (fallback, необов'язково)

Якщо на консолі немає гри для патча, застосунок пропонує «Завантажити гру»: качає CIA гри, ставить
її в меню HOME, потім ставить патч. Посилання на CIA веде на **чужий сервер**: у R2 ми гру не
кладемо, у базі лише посилання. Консоль качає файл через Worker (`/v1/fallback/<slug>/<TID>`),
бо сама до сучасного HTTPS не достукається.

- **Лише CIA, які дозволено поширювати.**
- **Тільки для патчів** і тільки для варіанта з `game_version` `NULL` або `0`: CIA приносить гру без
  оновлень, тож патч під оновлення (`game_version` більше 0) на неї не стане.
- **Той самий Title ID**, що й у варіанта: застосунок звіряє його з CIA й відкине іншу програму.
- **Посилання має віддавати сам файл** (не сторінку з кнопкою «Завантажити»), бажано з підтримкою
  `Range`, щоб консоль докачувала після обриву. Редиректи — можна.
- **Розмір і sha256** — самого файлу за посиланням. Застосунок рахує хеш, поки качає, і відкидає
  інший файл («За посиланням інша гра»).

```bash
curl -L -o game.cia '<посилання>'
echo "$(stat -f %z game.cia)  $(shasum -a 256 game.cia | cut -c1-64)"
```

```sql
UPDATE variants
SET fallback_url = '<посилання>', fallback_size = <розмір>, fallback_sha256 = '<sha256>'
WHERE slug = 'super-mario-3d-land' AND region = 'EUR';
```

Три поля задаються разом (база не пропустить інакше). Прибрати посилання — усі три в `NULL`.
Перевірити, що Worker бачить файл:

```bash
curl -I http://3ds-ua-hub.bolgar-maxym.workers.dev/v1/fallback/super-mario-3d-land/0004000000053F00
```

`200` з `Content-Length` розміру файлу — добре. `502` — у заголовку `X-Fallback-Error` причина:
`status-404` (файлу нема), `html` (сторінка замість файлу), `size-<n>` (інший розмір),
`unreachable` (сервер не відповідає). Те саме бачать гравці на екрані «Посилання на гру не працює»
і приходить у статистику як `FALLBACK_GONE` / `FALLBACK_CHANGED`.

### Лише сторінка гри: QR-код (`qr_url`)

Якщо прямого посилання на файл немає (сховище віддає CIA тільки зі своєї сторінки), можна вказати
**сторінку гри** — `qr_url`. Hub покаже її QR-кодом: людина сканує телефоном, завантажує CIA
саме цієї гри й ставить через FBI (з SD-карти або FBI → Remote Install → Scan QR Code).

- Показується, лише коли гри на консолі немає і в варіанта **немає** `fallback_url`.
- `http://` або `https://`, до 200 символів, без пробілів і кирилиці (закодуйте як `%D0%…`).
- Лише ігри, які дозволено поширювати.

```sql
UPDATE variants SET qr_url = 'https://<сховище>/<сторінка гри>'
WHERE slug = 'super-mario-3d-land' AND region = 'EUR';
```

Прибрати — `qr_url = NULL`.

## Новий випуск перекладу

1. Новий архів у **нову** папку: `super-mario-3d-land/patch/1.0.1/eur.zip`.
2. У SQL: `version = '1.0.1'`, нові `file_key`, `file_size`, `file_sha256`, `changelog`.
3. Виконати SQL (шаблон сам замінює рядки цього slug), `published = 1`.
4. Консолі з 1.0.0 побачать «Є оновлення» при наступному запуску.

Старі файли можна лишити в R2 або видалити, коли ніхто вже не качає (`wrangler r2 object delete`).

## Для ручного вибору гри: `check.txt` (необов'язково)

Якщо людина вибирає гру вручну, застосунок може переконатися, що файли гри ті самі, під які
зроблено переклад. Для цього в архів кладеться `check.txt`: sha256 **оригінальних** файлів,
які замінює патч. Береться з власного розпакованого дампу:

```bash
cd ~/dumps/super-mario-3d-land-eur     # тут romfs/ оригінальної гри
shasum -a 256 romfs/LocalizedData/EuRussian/LayoutData/Font.szs \
              romfs/LocalizedData/EuRussian/MessageData/SystemMessage.szs \
              romfs/LocalizedData/EuRussian/MessageData/LayoutMessage.szs > check.txt
```

Без `check.txt` ручний вибір усе одно працює. Тоді застосунок завжди попереджає «на свій ризик».

## Код гри й версія оновлення: звідки взяти

- **Код гри:** FBI → Titles → гра → Product code. Або GodMode9 → `Show title info`. Остання
  літера коду (`CTR-P-ARE`**`P`**) — регіон: `P` EUR, `E` USA, `J` JPN, `K` KOR, `C` CHN, `W` TWN.
- **Версія оновлення:** FBI → Titles → оновлення гри (`0004000E…`) → Version. Якщо FBI показує
  `1.1.0`, переведи в число: `1·1024 + 1·16 + 0 = 1040`.

## Типові помилки

| Що бачиш | Причина |
|---|---|
| `CHECK constraint failed` | опечатка: Title ID малими літерами, хеш не 64 символи, відсоток понад 100 |
| `FOREIGN KEY constraint failed` | варіант додано раніше за рядок у `translations` |
| у каталозі порожньо | `published = 0` |
| файл `404` | шлях у R2 не збігається з `file_key` (регістр, версія, `.zip`) |
| застосунок пише «Файл пошкодився» | sha256 чи розмір у базі від іншої збірки zip |
