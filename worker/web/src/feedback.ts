// The website's side of worker/src/feedback.ts: the form goes as multipart, screenshots shrunk to
// JPEG here first, so even a phone's full-size screenshot goes fast and fits the Worker's limits.

import { ApiError } from "./submissions";

export type FeedbackKind = "app" | "site" | "translation" | "other";

export const FEEDBACK_KINDS: { id: FeedbackKind; label: string }[] = [
  { id: "translation", label: "Переклад гри" },
  { id: "app", label: "Додаток 3DS UA Hub" },
  { id: "site", label: "Сайт" },
  { id: "other", label: "Інше" },
];

// Keep in step with worker/src/feedback.ts.
export const MIN_TEXT = 10;
export const MAX_TEXT = 3000;
export const MAX_SHOTS = 5;
const MAX_SHOT_BYTES = 1_500_000;
const MAX_SIDE = 1920;

export interface FeedbackForm {
  kind: FeedbackKind;
  slug: string;
  text: string;
  email: string;
  appId: string;
  page: string;
  turnstile: string;
  shots: Blob[];
}

export async function feedbackKey(api: string): Promise<string> {
  const response = await fetch(`${api}/feedback`).catch(() => null);
  if (!response?.ok) throw new ApiError("NETWORK", "Не вдалося відкрити форму. Оновіть сторінку.");
  return ((await response.json()) as { turnstile: string }).turnstile;
}

export async function sendFeedback(api: string, form: FeedbackForm): Promise<void> {
  const body = new FormData();
  body.append("kind", form.kind);
  if (form.kind === "translation") body.append("slug", form.slug);
  body.append("text", form.text);
  body.append("email", form.email);
  if (form.kind === "app" || form.kind === "translation") body.append("app_id", form.appId);
  body.append("page", form.page);
  body.append("turnstile", form.turnstile);
  form.shots.forEach((shot, i) => body.append(`shot${i + 1}`, shot, `shot${i + 1}.jpg`));

  let response: Response;
  try {
    response = await fetch(`${api}/feedback`, { method: "POST", body });
  } catch {
    throw new ApiError("NETWORK", "Немає зв'язку з сервером. Перевірте інтернет і спробуйте ще раз.");
  }
  if (response.ok) return;
  const error = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
  throw new ApiError(error?.error ?? `HTTP_${response.status}`, error?.message ?? "Сервер відповів помилкою.", response.status);
}

// Any picture the browser can open -> a JPEG, the longer side at most MAX_SIDE. Pixel art (a 3DS
// screenshot is 400x480) is scaled without smoothing so its letters stay sharp.
export async function compressImage(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("Це не картинка або браузер не може її відкрити.");
  });
  let quality = 0.85;
  let side = MAX_SIDE;
  for (;;) {
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff"; // a transparent PNG would turn black in a JPEG
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = scale < 1;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob) throw new Error("Не вдалося обробити картинку.");
    if (blob.size <= MAX_SHOT_BYTES || side < 600) {
      bitmap.close();
      return blob;
    }
    quality = Math.max(0.6, quality - 0.1);
    side = Math.round(side * 0.8);
  }
}
