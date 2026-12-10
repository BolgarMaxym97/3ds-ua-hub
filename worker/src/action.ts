// The GitHub Action's side of a submission (scripts/validate-submission.ts). Each request is signed
// with VERDICT_HMAC (src/action-auth.ts) and works only while the submission is `validating`.
//
// GET  /v1/submissions/<id>/action                 - what was declared: sizes, sha256, games
//                                                    (a CIA by link: format "cia" and {url, size})
// GET  /v1/submissions/<id>/action/<patch|icon|banner|shotN> - the uploaded file
// PUT  /v1/submissions/<id>/action/out/<name>      - what the Action made: <TID>.zip, icon.png,
//                                                    banner.png, shotN.png, filelist.txt
// POST /v1/submissions/<id>/verdict                - the result -> review or failed

import { verifyRequest } from "./action-auth";
import type { Outbound } from "./outbound";
import { failureOf, notifyFailure, notifyModerator } from "./telegram";
import { MAX_PATCH_BYTES, MAX_SHOTS, PART_LIMITS, PARTS, type SubmissionVariant, type UploadPart } from "./submission-form";
import { declaredShots, fail, incomingKey, json, notAllowed, removeIncoming, type Report, type SubmissionRow } from "./submissions";
import { IMAGES, WEB_IMAGE } from "./validate/content";
import type { Issue } from "./validate/rules";

const ROUTE = /^\/v1\/submissions\/([0-9a-f]{16})\/(?:action(?:\/(patch|icon|banner|shot[1-6]|web|out\/([0-9A-F]{16}\.zip|icon\.png|banner\.png|shot[1-6]\.png|web\.(?:jpg|png)|filelist\.txt)))?|(verdict))$/;
const MAX_VERDICT_BYTES = 64 * 1024;

export function outKey(id: string, name: string): string {
  return `incoming/${id}/out/${name}`;
}

function outLimit(name: string): number {
  if (name.endsWith(".zip")) return MAX_PATCH_BYTES + MAX_PATCH_BYTES / 4; // rebuilt, can come out a little larger
  if (name === "filelist.txt") return 1024 * 1024;
  if (name.startsWith("shot")) return IMAGES.shot.maxBytes;
  if (name.startsWith("web.")) return WEB_IMAGE.maxBytes;
  return name === "icon.png" ? PART_LIMITS.icon : PART_LIMITS.banner;
}

export async function handleAction(request: Request, env: Env, ctx: ExecutionContext, out: Outbound): Promise<Response | null> {
  const match = ROUTE.exec(new URL(request.url).pathname);
  if (!match) return null;
  const [, id, part, outName, verdict] = match;

  if (!(await verifyRequest(env.VERDICT_HMAC, request))) return fail(401, "BAD_SIGNATURE", "bad signature");
  const row = await env.DB.prepare("SELECT * FROM submissions WHERE id = ?").bind(id).first<SubmissionRow>();
  if (!row) return fail(404, "NOT_FOUND", "no such submission");
  if (row.status !== "validating") return fail(409, "NOT_VALIDATING", `status is ${row.status}`);

  if (verdict) return request.method === "POST" ? acceptVerdict(request, env, ctx, out, row) : notAllowed(["POST"]);
  if (outName) return request.method === "PUT" ? storeOutput(request, env, id, outName) : notAllowed(["PUT"]);
  if (request.method !== "GET") return notAllowed(["GET"]);
  if (part) return sendUpload(env, id, part as UploadPart);
  const cia = row.format === "cia";
  return json({
    id,
    format: row.format,
    cia: cia ? { url: row.cia_url, size: row.patch_size } : null,
    variants: JSON.parse(row.variants_json) as SubmissionVariant[],
    files: Object.fromEntries(PARTS.filter((p) => !cia || p !== "patch").map((p) => [p, { size: row[`${p}_size`], sha256: row[`${p}_sha256`] }])),
    shots: declaredShots(row).map(({ size, sha256 }) => ({ size, sha256 })),
    web: row.web_size ? { size: row.web_size, sha256: row.web_sha256 } : null,
  });
}

async function sendUpload(env: Env, id: string, part: UploadPart): Promise<Response> {
  const object = await env.FILES.get(incomingKey(id, part));
  if (!object) return fail(404, "NOT_FOUND", "file missing");
  return new Response(object.body, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(object.size) } });
}

async function storeOutput(request: Request, env: Env, id: string, name: string): Promise<Response> {
  const size = Number(request.headers.get("Content-Length"));
  if (!Number.isSafeInteger(size) || size <= 0 || size > outLimit(name) || request.body === null) return fail(413, "TOO_LARGE", "bad size");
  try {
    await env.FILES.put(outKey(id, name), request.body, { sha256: request.headers.get("X-Content-Sha256")! });
  } catch {
    return fail(400, "CHECKSUM", "checksum mismatch");
  }
  return new Response(null, { status: 204 });
}

interface Verdict {
  ok: boolean;
  issues: Issue[];
  stats: NonNullable<Report["stats"]>;
  tree: string;
  variants: { tid: string; size: number; sha256: string }[];
  icon: { size: number; sha256: string } | null;
  banner: { size: number; sha256: string } | null;
  shots: { size: number; sha256: string }[];
  web: { size: number; sha256: string; type: "jpg" | "png" } | null;
}

async function acceptVerdict(request: Request, env: Env, ctx: ExecutionContext, out: Outbound, row: SubmissionRow): Promise<Response> {
  const text = await request.text();
  if (text.length > MAX_VERDICT_BYTES || (await sha256hex(text)) !== request.headers.get("X-Content-Sha256")) {
    return fail(400, "BAD_BODY", "body does not match its hash");
  }
  const verdict = parseVerdict(text);
  if (!verdict) return fail(400, "BAD_VERDICT", "malformed verdict");

  const previous = row.report_json ? (JSON.parse(row.report_json) as Report) : { issues: [], entries: 0, unpacked: 0, titles: [] };
  const report: Report = { ...previous, issues: verdict.issues, stats: verdict.stats, tree: verdict.tree };

  if (verdict.ok) {
    const missing = await checkOutputs(env, row, verdict);
    if (missing) return fail(409, "OUTPUTS", missing);
    report.outputs = { variants: verdict.variants, icon: verdict.icon!, banner: verdict.banner!, shots: verdict.shots, web: verdict.web };
    // A CIA by link: now its Title ID and sha256 are known; it goes to every region.
    const cia = row.format === "cia" ? verdict.variants[0] : null;
    if (cia) report.issues.push(...(await sameTitle(env, row.slug, cia.tid)));
    const variantsJson = cia ? JSON.stringify([{ tid: cia.tid, region: "ALL", game_version: null, qr_url: null }]) : row.variants_json;
    const patchSha = cia ? cia.sha256 : row.patch_sha256;
    await env.DB.prepare(
      `UPDATE submissions SET status = 'review', report_json = ?, variants_json = ?, patch_sha256 = ?, expires_at = NULL,
              updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ? AND status = 'validating'`,
    ).bind(JSON.stringify(report), variantsJson, patchSha, row.id).run();
    const checked = { ...row, status: "review", report_json: JSON.stringify(report), variants_json: variantsJson, patch_sha256: patchSha };
    ctx.waitUntil(notifyModerator(env, out, checked, new URL(request.url).origin));
    return json({ status: "review" });
  }

  await env.DB.prepare(
    `UPDATE submissions SET status = 'failed', report_json = ?, email = NULL, expires_at = NULL,
            updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ? AND status = 'validating'`,
  ).bind(JSON.stringify(report), row.id).run();
  ctx.waitUntil(removeIncoming(env.FILES, row.id));
  const first = verdict.issues.find((i) => i.level === "error")?.message ?? "Перевірка не пройшла.";
  ctx.waitUntil(notifyFailure(env, out, failureOf(row, first)));
  if (row.email) {
    const link = `${new URL(request.url).origin}/3ds/my`;
    ctx.waitUntil(out.sendEmail(row.email, `Заявка #${row.id} не пройшла перевірку — UA HUB`, failedLetter(row.id, link)));
  }
  return json({ status: "failed" });
}

// A CIA installs over whatever has its Title ID: the moderator should know when that is a game or
// a program the catalog already has.
async function sameTitle(env: Env, slug: string, tid: string): Promise<Issue[]> {
  const { results } = await env.DB.prepare("SELECT DISTINCT slug FROM variants WHERE title_id = ? AND slug != ?").bind(tid, slug).all<{ slug: string }>();
  return results.length === 0
    ? []
    : [{ level: "warning", code: "CIA_TID_TAKEN", message: `Title ID ${tid} уже є в каталозі (${results.map((r) => r.slug).join(", ")}): CIA встановиться поверх тієї гри.` }];
}

// Every game of the form has its rebuilt zip in R2, and the pictures too, with the sizes and
// hashes the verdict names: publishing later only copies them. A CIA by link: one variant, the
// CIA's Title ID, of the size the link had; nothing of it in R2.
async function checkOutputs(env: Env, row: SubmissionRow, verdict: Verdict): Promise<string | null> {
  if (row.format === "cia") {
    if (verdict.variants.length !== 1) return "a CIA is one variant";
    if (verdict.variants[0].size !== row.patch_size) return "the CIA's size differs from the link's";
  } else {
    const declared = (JSON.parse(row.variants_json) as SubmissionVariant[]).map((v) => v.tid).sort().join();
    if (verdict.variants.map((v) => v.tid).sort().join() !== declared) return "games differ from the form";
  }
  if (!verdict.icon || !verdict.banner) return "pictures missing";
  if (verdict.shots.length !== declaredShots(row).length) return "screenshots differ from the form";
  if (Boolean(verdict.web) !== Boolean(row.web_size)) return "website picture differs from the form";
  const expected = [
    ...(row.format === "cia" ? [] : verdict.variants.map((v) => ({ name: `${v.tid}.zip`, ...v }))),
    { name: "icon.png", ...verdict.icon },
    { name: "banner.png", ...verdict.banner },
    ...verdict.shots.map((s, i) => ({ name: `shot${i + 1}.png`, ...s })),
    ...(verdict.web ? [{ name: `web.${verdict.web.type}`, size: verdict.web.size, sha256: verdict.web.sha256 }] : []),
  ];
  for (const file of expected) {
    const head = await env.FILES.head(outKey(row.id, file.name));
    const stored = head?.checksums.sha256 ? hex(head.checksums.sha256) : null;
    if (!head || head.size !== file.size || stored !== file.sha256) return `${file.name} missing or different`;
  }
  return null;
}

function parseVerdict(text: string): Verdict | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const file = (v: unknown) => {
    const f = v as { size?: unknown; sha256?: unknown } | null;
    return f && Number.isSafeInteger(f.size) && typeof f.sha256 === "string" && /^[0-9a-f]{64}$/.test(f.sha256)
      ? { size: f.size as number, sha256: f.sha256 }
      : null;
  };
  if (typeof raw.ok !== "boolean" || !Array.isArray(raw.issues) || !Array.isArray(raw.variants) || typeof raw.tree !== "string") return null;
  const issues: Issue[] = raw.issues.slice(0, 200).map((i) => {
    const issue = i as Record<string, unknown>;
    return {
      level: issue.level === "error" ? "error" : "warning",
      code: String(issue.code ?? "").slice(0, 40),
      message: String(issue.message ?? "").slice(0, 500),
    };
  });
  const variants = raw.variants.slice(0, 8).map((v) => {
    const tid = (v as { tid?: unknown }).tid;
    const f = file(v);
    return typeof tid === "string" && /^[0-9A-F]{16}$/.test(tid) && f ? { tid, ...f } : null;
  });
  if (variants.some((v) => v === null)) return null;
  const shots = (Array.isArray(raw.shots) ? raw.shots : []).slice(0, MAX_SHOTS).map(file);
  if (shots.some((s) => s === null)) return null;
  const s = (raw.stats ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (Number.isSafeInteger(v) ? (v as number) : 0);
  return {
    ok: raw.ok,
    issues,
    stats: { entries: n(s.entries), unpacked: n(s.unpacked), ipsRecords: n(s.ipsRecords), romfsFiles: n(s.romfsFiles), romfsSize: n(s.romfsSize) },
    tree: raw.tree.slice(0, 4000),
    variants: variants as Verdict["variants"],
    icon: file(raw.icon),
    banner: file(raw.banner),
    shots: shots as Verdict["shots"],
    web: (() => {
      const w = raw.web as { type?: unknown } | null | undefined;
      const f = file(w);
      return f && (w?.type === "jpg" || w?.type === "png") ? { ...f, type: w.type } : null;
    })(),
  };
}

function failedLetter(id: string, link: string): string {
  return [
    `Заявка #${id} не пройшла автоматичну перевірку, тож її не опубліковано.`,
    "",
    `Що саме не так, видно в «Моїх заявках» у браузері, з якого ви її надсилали: ${link}`,
    "або за посиланням з попереднього листа.",
    "",
    "Виправте архів і надішліть заявку ще раз. Якщо незрозуміло, що не так, просто відповідайте на цей лист.",
    "",
    "UA HUB — українські переклади ігор",
  ].join("\n");
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

