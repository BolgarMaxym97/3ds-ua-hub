// What the upload form sends, and the rules it must meet. The website runs these before it sends
// anything, the Worker again on what it receives; both show the same messages.

import { linkProblem } from "./link";
import { IMAGES, WEB_IMAGE } from "./validate/content";

export const MAX_PATCH_BYTES = 50 * 1024 * 1024;
// A CIA by link: the app keeps sizes in 32 bits.
export const MAX_CIA_BYTES = 0xffffffff;
// ALL: one game for every region (Pokémon X), or a CIA.
export const REGIONS = ["EUR", "USA", "JPN", "KOR", "CHN", "TWN", "ALL"] as const;
// What a submission brings: a Luma patch (a zip uploaded here) or a CIA by link to its author's server.
export const FORMATS = ["patch", "cia"] as const;
export type SubmissionFormat = (typeof FORMATS)[number];
export type Region = (typeof REGIONS)[number];

export interface SubmissionMeta {
  title: string;
  version: string;
  authors: string;
  authors_url: string | null;
  description: string;
  changelog: string | null;
  text_pct: number | null;
  textures_pct: number | null;
  // «Дозволити розміщувати на партнерських платформах»: false keeps it out of /v1/partner/*.
  // Submissions sent before the box existed lack it, and count as allowed.
  partners: boolean;
  older_version?: string; // an update from Game Shelf whose version there is lower than ours: a warning for the moderator
}

export interface SubmissionVariant {
  tid: string;
  region: Region;
  // The game's update the patch is made for, as the app compares it (AM format: v1.1.0 = 1040);
  // 0: only the game without updates; null: any version - what a patch without code.ips needs.
  game_version: number | null;
  // The same update as the game itself names it on its title screen ("1.4" for 7.7.0): only shown,
  // never compared. null: not given, or no update is needed.
  game_version_name: string | null;
  // The game's page for whoever does not have it; the app shows it as a QR code (variants.qr_url,
  // migrations/0007). null: none.
  qr_url: string | null;
}

// What the app accepts (app/source/catalog.c parse_qr): http(s), printable ASCII, no spaces.
const QR_URL = /^https?:\/\/[!-~]+$/;
export const MAX_QR_URL = 200;

export function qrUrlProblem(url: string): string | null {
  if (url === "") return null;
  if (url.length > MAX_QR_URL) return `посилання до ${MAX_QR_URL} символів.`;
  if (!QR_URL.test(url)) return "посилання має починатися з http:// або https:// і бути без пробілів і кирилиці.";
  return null;
}

// Empty -> null (any version); "0", "1.1.0" as FBI shows it, or the number itself -> the AM number;
// false when it is none of these.
export function parseGameVersion(value: unknown): number | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 && value <= 0xffff ? value : false;
  if (typeof value !== "string") return false;
  const text = value.trim().replace(/^v/i, "");
  if (text === "") return null;
  if (/^\d{1,5}$/.test(text)) return parseGameVersion(Number(text));
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{1,2})$/.exec(text);
  if (!m || Number(m[2]) > 63 || Number(m[3]) > 15) return false;
  return Number(m[1]) * 1024 + Number(m[2]) * 16 + Number(m[3]);
}

// "1.4", "v1.4" or "Ver. 1.4" from the game's title screen -> "1.4"; empty -> null; else false.
export function parseGameVersionName(value: unknown): string | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return false;
  const text = value.trim().replace(/^v(?:er)?\.?\s*/i, "");
  if (text === "") return null;
  return /^\d{1,2}(?:\.\d{1,2}){1,2}$/.test(text) ? text : false;
}

export function formatGameVersion(n: number | null, name: string | null = null): string {
  if (n === null) return "будь-яка версія";
  if (n === 0) return "без оновлень";
  const technical = `v${n >> 10}.${(n >> 4) & 63}.${n & 15}`;
  return name === null ? technical : `${name} (${technical})`;
}

// The version from the game's title screen easily lands in the technical field, and then the app
// calls the right update a wrong one. They may be equal, so this only asks to look again.
export function gameVersionWarning(n: number | null, name: string | null): string | null {
  if (n === null || n === 0) return null;
  const technical = formatGameVersion(n);
  if (name === null) return `Технічна версія ${technical}: перевірте, що це число з FBI, а не з екрана гри, і додайте версію, як у грі.`;
  if (parseGameVersion(name.split(".").length === 2 ? `${name}.0` : name) !== n) return null;
  return `Технічна версія ${technical} така сама, як у грі (${name}). Так буває рідко: перевірте число у FBI.`;
}

export interface DeclaredFile {
  size: number;
  sha256: string;
}

export interface DeclaredShot extends DeclaredFile {
  caption: string | null;
}

export interface SubmissionForm {
  meta: SubmissionMeta;
  email: string | null; // null: imported (src/gameshelf.ts), nobody to write to
  format: SubmissionFormat;
  // a CIA: the link; its size and Title ID the Worker and the GitHub Action find out
  cia_url: string | null;
  variants: SubmissionVariant[]; // a CIA: none; the Action reads its Title ID, the region is ALL
  files: { patch: DeclaredFile | null; icon: DeclaredFile; banner: DeclaredFile }; // patch: null for a CIA
  shots: DeclaredShot[]; // optional; in the order the app shows them
  web: DeclaredFile | null; // the website's picture; optional
}

export interface FieldError {
  field: string;
  message: string;
}

export const PARTS = ["patch", "icon", "banner"] as const;
export type Part = (typeof PARTS)[number];

export const PART_LIMITS: Record<Part, number> = {
  patch: MAX_PATCH_BYTES,
  icon: IMAGES.icon.maxBytes,
  banner: IMAGES.banner.maxBytes,
};

export const MAX_SHOTS = 6;
export const SHOT_PARTS = ["shot1", "shot2", "shot3", "shot4", "shot5", "shot6"] as const;
export type ShotPart = (typeof SHOT_PARTS)[number];
// Every file a submission can upload: the three it must, its screenshots and the website's picture.
export type UploadPart = Part | ShotPart | "web";

export function isShot(part: UploadPart): part is ShotPart {
  return part.startsWith("shot");
}

export function uploadLimit(part: UploadPart): number {
  if (part === "web") return WEB_IMAGE.maxBytes;
  return isShot(part) ? IMAGES.shot.maxBytes : PART_LIMITS[part];
}

// A caption the app can draw: its font has Ukrainian and Latin letters, digits and common
// punctuation, «», …, ʼ - and no button glyphs.
const CAPTION = /^[A-Za-z0-9А-ЩЬЮЯҐЄІЇа-щьюяґєії ʼ'’.,:;!?()«»"…—–\-+%/№#&]*$/;
export const MAX_CAPTION = 80;

export function captionProblem(caption: string): string | null {
  if (caption.length > MAX_CAPTION) return `підпис до ${MAX_CAPTION} символів.`;
  if (!CAPTION.test(caption)) return "у підписі лише літери, цифри й звичайні розділові знаки — інших немає в шрифті застосунку.";
  return null;
}

const APP_TID = /^00040000[0-9A-F]{8}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/;
const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
// Control characters, zero-width ones and bidi overrides: they hide or reorder text in the catalog.
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿]/g;

export function clean(value: unknown, multiline = false): string {
  if (typeof value !== "string") return "";
  let text = value.replace(/\r\n?/g, "\n").replace(INVISIBLE, "");
  if (!multiline) text = text.replace(/\n/g, " ");
  return text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

export function isEmail(email: string): boolean {
  return email.length <= 254 && EMAIL.test(email);
}

// The catalog's key for a translation: from the game's title, Latin letters and digits only.
export function slugify(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
}

function percent(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : undefined;
}

// Cleans what came in and lists what is wrong with it; `form` is only set when nothing is.
// `imported`: made by the Game Shelf import, which has no email and no one to tick «agree».
export function checkForm(raw: unknown, { imported = false } = {}): { form: SubmissionForm | null; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const add = (field: string, message: string) => errors.push({ field, message });
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const m = (typeof body.meta === "object" && body.meta !== null ? body.meta : {}) as Record<string, unknown>;

  const meta: SubmissionMeta = {
    title: clean(m.title),
    version: clean(m.version),
    authors: clean(m.authors),
    authors_url: clean(m.authors_url) || null,
    description: clean(m.description, true),
    changelog: clean(m.changelog, true) || null,
    text_pct: null,
    textures_pct: null,
    partners: m.partners !== false,
  };
  if (meta.title.length < 2 || meta.title.length > 80) add("title", "Назва гри: від 2 до 80 символів.");
  else if (slugify(meta.title).length < 2) add("title", "Вкажіть оригінальну назву гри латиницею, як на коробці.");
  if (!VERSION.test(meta.version)) add("version", "Версія у форматі 1.0 або 1.0.0.");
  if (meta.authors.length < 2 || meta.authors.length > 120) add("authors", "Автори: від 2 до 120 символів.");
  if (meta.authors_url !== null && !isHttpsUrl(meta.authors_url)) add("authors_url", "Посилання має починатися з https:// і бути не довшим за 200 символів.");
  if (meta.description.length < 20 || meta.description.length > 2000) add("description", "Опис: від 20 до 2000 символів.");
  if (meta.changelog !== null && meta.changelog.length > 2000) add("changelog", "«Що нового»: до 2000 символів.");
  const text = percent(m.text_pct);
  const textures = percent(m.textures_pct);
  if (text === undefined) add("text_pct", "Відсоток тексту — ціле число від 0 до 100.");
  else meta.text_pct = text;
  if (textures === undefined) add("textures_pct", "Відсоток текстур — ціле число від 0 до 100.");
  else meta.textures_pct = textures;

  const email = imported ? null : clean(body.email).toLowerCase();
  if (email !== null && !isEmail(email)) add("email", "Вкажіть справжню адресу пошти.");

  const format: SubmissionFormat = !imported && body.format === "cia" ? "cia" : "patch";
  const cia = format === "cia";
  const ciaUrl = cia ? (typeof body.cia_url === "string" ? body.cia_url.trim() : "") : null;
  if (ciaUrl !== null) {
    const problem = ciaUrl === "" ? "Вкажіть пряме посилання на CIA." : linkProblem(ciaUrl);
    if (problem) add("cia_url", problem);
  }

  const variants: SubmissionVariant[] = [];
  const rawVariants = cia ? [] : Array.isArray(body.variants) ? body.variants : [];
  if (!cia && (rawVariants.length === 0 || rawVariants.length > 8)) add("variants", "Потрібно від 1 до 8 ігор (TID) в архіві.");
  const seen = new Set<string>();
  for (const v of rawVariants.slice(0, 8)) {
    const item = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
    const tid = typeof item.tid === "string" ? item.tid.toUpperCase() : "";
    const region = item.region as Region;
    const gameVersion = parseGameVersion(item.game_version);
    const gameVersionName = parseGameVersionName(item.game_version_name);
    const qrUrl = typeof item.qr_url === "string" ? item.qr_url.trim() : "";
    if (!APP_TID.test(tid)) add("variants", `${tid || "TID"}: це не звичайна гра 3DS.`);
    else if (seen.has(tid)) add("variants", `${tid} вказано двічі.`);
    else if (!REGIONS.includes(region)) add("variants", `${tid}: виберіть регіон гри.`);
    else if (gameVersion === false) add("variants", `${tid}: технічна версія оновлення — порожньо, 0 або як у FBI, напр. 7.7.0.`);
    else if (gameVersionName === false) add("variants", `${tid}: версія, як у грі, — порожньо або числа через крапку, напр. 1.4.`);
    else if (gameVersion === null && gameVersionName !== null) add("variants", `${tid}: додайте й технічну версію оновлення з FBI: за нею застосунок упізнає гру.`);
    else if (qrUrlProblem(qrUrl)) add("variants", `${tid}: ${qrUrlProblem(qrUrl)}`);
    else variants.push({ tid, region, game_version: gameVersion, game_version_name: gameVersion ? gameVersionName : null, qr_url: qrUrl || null });
    seen.add(tid);
  }

  const rawFiles = (typeof body.files === "object" && body.files !== null ? body.files : {}) as Record<string, unknown>;
  const files = { patch: null } as SubmissionForm["files"];
  for (const part of PARTS) {
    if (part === "patch" && cia) continue;
    const f = (typeof rawFiles[part] === "object" && rawFiles[part] !== null ? rawFiles[part] : {}) as Record<string, unknown>;
    const size = f.size;
    const sha256 = f.sha256;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > PART_LIMITS[part]) {
      add(part, `${PART_LABELS[part]}: розмір до ${formatLimit(PART_LIMITS[part])}.`);
    } else if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
      add(part, `${PART_LABELS[part]}: немає контрольної суми.`);
    } else {
      files[part] = { size, sha256 };
    }
  }

  const shots: DeclaredShot[] = [];
  const rawShots = Array.isArray(body.shots) ? body.shots : [];
  if (rawShots.length > MAX_SHOTS) add("shots", `Не більше ${MAX_SHOTS} скріншотів.`);
  rawShots.slice(0, MAX_SHOTS).forEach((s, i) => {
    const f = (typeof s === "object" && s !== null ? s : {}) as Record<string, unknown>;
    const caption = clean(f.caption);
    if (typeof f.size !== "number" || !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > IMAGES.shot.maxBytes) {
      add("shots", `Скріншот ${i + 1}: розмір до ${formatLimit(IMAGES.shot.maxBytes)}.`);
    } else if (typeof f.sha256 !== "string" || !SHA256.test(f.sha256)) {
      add("shots", `Скріншот ${i + 1}: немає контрольної суми.`);
    } else if (captionProblem(caption)) {
      add("shots", `Скріншот ${i + 1}: ${captionProblem(caption)}`);
    } else {
      shots.push({ size: f.size, sha256: f.sha256, caption: caption || null });
    }
  });

  let web: DeclaredFile | null = null;
  if (body.web !== undefined && body.web !== null) {
    const f = (typeof body.web === "object" ? body.web : {}) as Record<string, unknown>;
    if (typeof f.size !== "number" || !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > WEB_IMAGE.maxBytes) {
      add("web", `${WEB_IMAGE.label}: розмір до ${formatLimit(WEB_IMAGE.maxBytes)}.`);
    } else if (typeof f.sha256 !== "string" || !SHA256.test(f.sha256)) {
      add("web", `${WEB_IMAGE.label}: немає контрольної суми.`);
    } else {
      web = { size: f.size, sha256: f.sha256 };
    }
  }

  if (!imported && body.agree !== true) add("agree", "Підтвердьте, що маєте право публікувати переклад.");
  return { form: errors.length === 0 ? { meta, email, format, cia_url: ciaUrl, variants, files, shots, web } : null, errors };
}

export const PART_LABELS: Record<Part, string> = { patch: "Архів", icon: "Іконка", banner: "Банер" };

function isHttpsUrl(value: string): boolean {
  if (value.length > 200) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.includes(".") && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function formatLimit(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} МБ` : `${bytes / 1024} КБ`;
}
