// The tools. The person decides twice: they agree to the summary the agent shows, and they read the
// code from the letter to the agent. The texts below are what tells the agent so.

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { isEmail, REGIONS, type UploadPart } from "../../worker/src/submission-form";
import { sha256 } from "../../worker/src/validate/deep";
import { Hub, HubError } from "./hub";
import { prepare, type Prepared } from "./prepare";
import { Store, type Saved } from "./store";

const RESUME_MINUTES = 55; // the Hub waits 60 for the files

const INSTRUCTIONS = `3DS UA Hub — каталог українських перекладів ігор Nintendo 3DS. Порядок:
1. find_translation — чи є вже переклад цієї гри (тоді це може бути оновлення).
2. check_submission — перевірка файлів і даних на комп'ютері; виправте всі problems.
3. Покажіть людині підсумок і запитайте прямо: чи все правильно; чи вона автор перекладу або має дозвіл; чи дозволяє розміщувати переклад на партнерських платформах; на яку пошту надіслати код. Не вирішуйте цього за неї.
4. request_code — код іде на її пошту. Попросіть людину назвати код; самі в пошту не заходьте.
5. submit з тими самими даними. Якщо завантаження обірвалось — ще раз submit без жодних змін.
6. submission_status — перевірка триває кілька хвилин, далі заявку дивиться модератор, зазвичай протягом доби.
В архіві лише змінені файли перекладу: без самої гри, CIA, code.bin. Вимоги: https://github.com/BolgarMaxym97/3ds-ua-hub/blob/main/docs/UPLOAD.md`;

const FIELDS = {
  kind: z.enum(["new", "update"]).describe("new — нового перекладу ще немає в каталозі; update — нова версія перекладу цього ж автора"),
  slug: z.string().optional().describe("Лише для update: slug з find_translation"),
  format: z.enum(["patch", "cia"]).default("patch").describe("patch — Luma-патч у ZIP; cia — власна homebrew-програма за прямим посиланням"),
  title: z.string().describe("Оригінальна назва гри латиницею, як на коробці"),
  version: z.string().describe("Версія перекладу: 1.0 або 1.0.0"),
  authors: z.string().describe("Автори перекладу, 2–120 символів"),
  authors_url: z.string().optional().describe("Сторінка авторів, https://"),
  description: z.string().describe("Опис українською, 20–2000 символів: що перекладено, особливості"),
  changelog: z.string().optional().describe("Що нового в цій версії"),
  text_pct: z.number().int().min(0).max(100).optional().describe("Скільки тексту перекладено, %"),
  textures_pct: z.number().int().min(0).max(100).optional().describe("Скільки текстур з написами перекладено, %"),
  variants: z
    .array(
      z.object({
        tid: z.string().describe("Title ID гри, 16 hex, напр. 0004000000053F00"),
        region: z.enum(REGIONS).describe("Регіон гри. ALL — одна гра на всі регіони (код гри закінчується на A, напр. CTR-P-EKJA)"),
        game_version: z.string().optional().describe("Технічна версія оновлення гри, під яке зроблено патч: порожньо — будь-яка, 0 — без оновлень, інакше як у FBI, напр. 7.7.0. Це не версія з титульного екрана гри (та — game_version_name). З code.ips вкажіть версію"),
        game_version_name: z.string().optional().describe("Те саме оновлення, як його називає сама гра на титульному екрані, напр. 1.4 (у FBI це 7.7.0). Не знаєте — запитайте людину, не вгадуйте"),
        qr_url: z.string().optional().describe("Сторінка гри для тих, у кого її немає"),
      }),
    )
    .optional()
    .describe("Ігри з архіву, по одній на кожну теку з TID. Для cia не потрібно"),
  patch: z.string().optional().describe("Шлях до ZIP до 50 МБ з текою luma/titles/<TID>/ або <TID>/"),
  cia_url: z.string().optional().describe("Лише для cia: пряме посилання https:// на файл"),
  icon: z.string().describe("Шлях до PNG 48×48"),
  banner: z.string().describe("Шлях до PNG 400×120"),
  screenshots: z
    .array(z.object({ path: z.string(), caption: z.string().optional().describe("Підпис до 80 символів") }))
    .max(6)
    .optional()
    .describe("PNG 400×480: верхній екран 400×240 над нижнім 320×240 по центру"),
  web_image: z.string().optional().describe("Обкладинка для сайту: JPEG або PNG, сторони 300–1600 px, до 1 МБ"),
};

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const say = (text: string): Result => ({ content: [{ type: "text", text }] });
const refuse = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });
const list = (title: string, lines: string[]) => (lines.length > 0 ? `${title}:\n${lines.map((l) => `- ${l}`).join("\n")}` : "");
const joined = (...parts: string[]) => parts.filter(Boolean).join("\n\n");

// What went wrong, in the Hub's own words, for the agent to pass on.
async function guarded(work: () => Promise<Result>): Promise<Result> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof HubError) return refuse(joined(`${e.code}: ${e.message}`, list("Зауваження", e.issues.map((i) => `${i.code}: ${i.message}`))));
    return refuse(e instanceof Error ? e.message : String(e));
  }
}

export function createServer(hub: Hub, store: Store, version: string): McpServer {
  const server = new McpServer({ name: "3ds-ua-hub", version }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "find_translation",
    {
      title: "Знайти переклад у каталозі",
      description: "Шукає переклади в каталозі 3DS UA Hub за назвою гри, slug або Title ID. Потрібно, щоб знати, чи це новий переклад, чи оновлення.",
      inputSchema: z.object({ query: z.string().min(2) }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ query }) =>
      guarded(async () => {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        const hits = (await hub.catalog()).filter((t) => {
          const text = [t.title, t.slug, t.slug.replaceAll("-", " "), ...t.variants.map((v) => v.tid)].join(" ").toLowerCase();
          return words.every((w) => text.includes(w));
        });
        if (hits.length === 0) return say(`За «${query}» у каталозі нічого немає.`);
        return say(
          hits
            .slice(0, 20)
            .map((t) => `${t.title} — slug ${t.slug}, ${t.kind}, v${t.version}, автори: ${t.authors ?? "не вказано"}, ігри: ${t.variants.map((v) => `${v.tid} (${v.region})`).join(", ") || "—"}\n${hub.url}/t/${t.slug}`)
            .join("\n\n"),
        );
      }),
  );

  server.registerTool(
    "check_submission",
    {
      title: "Перевірити заявку",
      description: "Перевіряє файли й дані заявки на цьому комп'ютері за тими самими правилами, що й Hub. Нічого не надсилає. Викликайте перед submit і виправляйте всі problems.",
      inputSchema: z.object(FIELDS),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (input) =>
      guarded(async () => {
        const [catalog, closed] = await Promise.all([hub.catalog(), hub.closed()]);
        const p = await prepare(input, catalog);
        const text = joined(
          p.problems.length > 0 ? list("Виправте (problems)", p.problems) : "Файли й дані в порядку.",
          list("Попередження для модератора", p.warnings),
          p.found.length > 0 ? `Ігри в архіві: ${p.found.join(", ")}` : "",
          p.tree,
          closed ? `Заявки зараз не приймаються: ${closed}.` : "",
          p.problems.length === 0 ? "Далі: покажіть людині підсумок, отримайте її згоду й пошту, потім request_code." : "",
        );
        return p.problems.length > 0 ? refuse(text) : say(text);
      }),
  );

  server.registerTool(
    "request_code",
    {
      title: "Надіслати код на пошту",
      description:
        "Надсилає 6-значний код на пошту автора (діє 15 хвилин, на одну заявку). Лише на адресу, яку назвала людина, і лише після успішного check_submission. Для оновлення — та сама пошта, що в першій заявці. Код має назвати людина.",
      inputSchema: z.object({ email: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ email }) =>
      guarded(async () => {
        const address = email.trim().toLowerCase();
        if (!isEmail(address)) return refuse("Це не схоже на адресу пошти.");
        const closed = await hub.closed();
        if (closed) return refuse(`Заявки зараз не приймаються: ${closed}. Код не надіслано.`);
        await hub.requestCode(address);
        return say(`Код надіслано на ${address}. Попросіть людину назвати 6 цифр з листа (перевірити й «Спам»). Діє 15 хвилин.`);
      }),
  );

  server.registerTool(
    "submit",
    {
      title: "Надіслати переклад у 3DS UA Hub",
      description:
        "Надсилає заявку і файли на модерацію. Лише після того, як людина побачила підсумок, підтвердила права на переклад, відповіла про партнерів і назвала код з листа. Якщо завантаження обірвалось, викличте ще раз з тими самими даними: заявка продовжиться без нового коду.",
      inputSchema: z.object({
        ...FIELDS,
        email: z.string().describe("Пошта, на яку надіслано код; стає поштою власника перекладу"),
        code: z.string().regex(/^\d{6}$/).optional().describe("Код з листа, який назвала людина. Не потрібен лише для продовження обірваного завантаження"),
        agree: z.literal(true).describe("Людина прямо підтвердила, що вона автор перекладу або має дозвіл його публікувати"),
        partners: z.boolean().describe("Відповідь людини: чи дозволяє розміщувати переклад на партнерських платформах"),
        owner_token: z.string().optional().describe("Лише для старих перекладів без пошти власника: токен uah_…, якщо Hub його попросить"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ code, owner_token, agree: _agree, ...input }) =>
      guarded(async () => {
        const saved = await store.list(hub.url);
        // The catalog may already say "taken" only for what is published, so a resumed one passes too.
        const p = await prepare(input, await hub.catalog());
        if (p.problems.length > 0) return refuse(joined("Нічого не надіслано.", list("Виправте (problems)", p.problems)));

        const form = await sha256(new TextEncoder().encode(JSON.stringify(p.body)));
        const freshAfter = new Date(Date.now() - RESUME_MINUTES * 60_000).toISOString();
        let entry = saved.find((s) => !s.sent && s.form === form && s.created > freshAfter);
        if (!entry) {
          if (!code) return refuse("Потрібен код з листа: викличте request_code і попросіть людину назвати код.");
          const made = await hub.create({ ...p.body, email_code: code, ...(owner_token ? { owner_token } : {}) });
          entry = {
            hub: hub.url, id: made.id, token: made.token, slug: made.slug, title: input.title, version: input.version,
            created: new Date().toISOString(), form, uploaded: [], sent: false,
          };
          await store.save(entry);
        }
        await send(hub, store, entry, p);
        // an old owner's token opens more than this submission: it is not put into a link
        const link = owner_token ? "" : `Статус: ${hub.url}/submission/${entry.id}?t=${entry.token}`;
        return say(joined(`Заявку #${entry.id} надіслано: ${input.title} v${input.version}.`, link, "Триває автоматична перевірка (кілька хвилин), далі — модерація, зазвичай протягом доби. Лист прийде на пошту. Стан: submission_status."));
      }),
  );

  server.registerTool(
    "submission_status",
    {
      title: "Стан заявок",
      description: "Стан заявок, надісланих з цього комп'ютера: зауваження перевірки, рішення модератора і причина відмови.",
      inputSchema: z.object({ id: z.string().optional().describe("Номер заявки; без нього — останні п'ять") }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ id }) =>
      guarded(async () => {
        const wanted = id?.replace(/^#/, "").trim();
        const saved = (await store.list(hub.url)).filter((s) => !wanted || s.id === wanted).slice(0, 5);
        if (saved.length === 0) return wanted ? refuse(`Заявки #${wanted} на цьому комп'ютері немає.`) : say("З цього комп'ютера ще нічого не надсилали.");
        const texts = await Promise.all(saved.map((s) => describe(hub, s)));
        return say(texts.join("\n\n"));
      }),
  );

  return server;
}

// The files that are not there yet, then finalize.
async function send(hub: Hub, store: Store, entry: Saved, p: Prepared): Promise<void> {
  let step: UploadPart | "finalize" = "finalize";
  try {
    for (const [part, bytes] of p.files) {
      if (entry.uploaded.includes(part)) continue;
      step = part;
      await hub.upload(entry.id, entry.token, part, bytes);
      entry.uploaded.push(part);
      await store.save(entry);
    }
    step = "finalize";
    await hub.finalize(entry.id, entry.token);
  } catch (e) {
    // finalize may have got through with only its answer lost
    if (e instanceof HubError && (e.code === "NOT_OPEN" || e.code === "NETWORK")) {
      const status = await hub.submission(entry.id, entry.token).then((s) => s.status, () => null);
      if (status === "validating" || status === "review" || status === "published") {
        await store.save({ ...entry, sent: true });
        return;
      }
    }
    await hub.problem(entry.id, entry.token, step, e);
    if (!(e instanceof HubError)) throw e;
    if (e.code === "MISSING_FILES") await store.save({ ...entry, uploaded: [] });
    // refused for good, or out of time: the next try is a new submission
    const over = ["CHECK_FAILED", "CHECK_UNAVAILABLE", "NOT_OPEN", "NOT_FOUND"].includes(e.code);
    if (over) await store.save({ ...entry, sent: true });
    const next = over ? "Почніть заново: новий код через request_code." : "Викличте submit ще раз з тими самими даними: заявка продовжиться без нового коду (до години від початку).";
    throw new HubError(e.code, `${e.message} ${next}`, e.status, e.issues);
  }
  await store.save({ ...entry, sent: true });
}

const STATUS: Record<string, string> = {
  reserved: "чекає на файли",
  validating: "автоматична перевірка",
  review: "на модерації",
  published: "опубліковано",
  rejected: "відхилено",
  failed: "не пройшла перевірку",
  expired: "файли не надійшли вчасно",
};

async function describe(hub: Hub, s: Saved): Promise<string> {
  const head = `#${s.id} ${s.title} v${s.version}`;
  try {
    const view = await hub.submission(s.id, s.token);
    return [
      `${head} — ${STATUS[view.status] ?? view.status}`,
      view.status === "published" ? `${hub.url}/t/${view.slug}` : "",
      view.reason ? `Причина: ${view.reason}` : "",
      ...view.issues.map((i) => `- ${i.code}: ${i.message}`),
    ].filter(Boolean).join("\n");
  } catch (e) {
    return `${head} — ${e instanceof Error ? e.message : String(e)}`;
  }
}
