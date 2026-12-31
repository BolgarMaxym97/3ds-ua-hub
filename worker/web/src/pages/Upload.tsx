import { useEffect, useRef, useState, type ReactNode } from "react";
import { linkProblem } from "../../../src/link";
import {
  captionProblem, checkForm, gameVersionWarning, MAX_CAPTION, MAX_QR_URL, MAX_SHOTS, parseGameVersion, parseGameVersionName, PART_LIMITS, qrUrlProblem, REGIONS,
  type FieldError, type Part, type Region, type SubmissionFormat, type SubmissionMeta, type UploadPart,
} from "../../../src/submission-form";
import type { Issue } from "../../../src/validate/rules";
import { checkPatch, checkPicture, checkWebPicture, mb, type PatchCheck } from "../checkFiles";
import type { ContactReason } from "../components/ContactModal";
import { Link } from "../router";
import { fetchCatalog, regionLabel, type CatalogItem } from "../api";
import { ApiError, createSubmission, finalizeSubmission, reportProblem, requestOwnerCode, uploadPart, uploadStatus, verifyOwnerCode, type NewSubmission } from "../submissions";
import { Turnstile } from "../components/Turnstile";

const STEPS = ["Правила", "Файли", "Інформація", "Відправка"];

interface Picked<T> {
  file: File;
  check: T | null; // null while it is being checked
}

type PictureCheck = Awaited<ReturnType<typeof checkPicture>>;

interface ShotPick {
  key: string;
  file: File;
  check: PictureCheck | null; // null while it is being checked
  caption: string;
}

// Websites that take the catalog through /v1/partner/* (docs/PARTNER_API.md), named in the hint by
// the «partner platforms» box. Add one here when its token is handed out.
const PARTNER_SITES = ["gameshelf.com.ua"];

const EMPTY_META = { title: "", version: "1.0.0", authors: "", authors_url: "", description: "", changelog: "", text_pct: "100", textures_pct: "" };
type MetaFields = typeof EMPTY_META;

export function Upload({ api, onContact }: { api: string; onContact: (reason: ContactReason) => void }) {
  const [step, setStep] = useState(1);
  const [gate, setGate] = useState<{ open: boolean; turnstile: string } | null>(null);
  const [patch, setPatch] = useState<Picked<PatchCheck> | null>(null);
  const [icon, setIcon] = useState<Picked<PictureCheck> | null>(null);
  const [banner, setBanner] = useState<Picked<PictureCheck> | null>(null);
  const [shots, setShots] = useState<ShotPick[]>([]);
  const [web, setWeb] = useState<Picked<PictureCheck> | null>(null);
  const [regions, setRegions] = useState<Record<string, Region | "">>({});
  const [versions, setVersions] = useState<Record<string, string>>({});
  const [versionNames, setVersionNames] = useState<Record<string, string>>({});
  const [qrUrls, setQrUrls] = useState<Record<string, string>>({});
  const [meta, setMeta] = useState<MetaFields>(EMPTY_META);
  // «Дозволити розміщувати на партнерських платформах»: on unless the author says otherwise.
  const [partners, setPartners] = useState(true);
  const [email, setEmail] = useState("");
  const [errors, setErrors] = useState<FieldError[]>([]);
  // An update of a translation already in the catalog: which one, and how its owner proved it -
  // a code sent to their email, or the owner's token for a translation published before that.
  const [mode, setMode] = useState<"new" | "update">(() => (new URLSearchParams(location.search).has("update") ? "update" : "new"));
  const [catalog, setCatalog] = useState<CatalogItem[] | null>(null);
  const [target, setTarget] = useState(() => new URLSearchParams(location.search).get("update") ?? "");
  const [ownerToken, setOwnerToken] = useState("");
  const [owner, setOwner] = useState<OwnerProof>("email");
  const current = catalog?.find((t) => t.slug === target) ?? null;
  // A Luma patch (zip uploaded here) or a CIA by link (homebrew on its author's server). An update
  // stays what the translation is.
  const [chosenFormat, setFormat] = useState<SubmissionFormat>("patch");
  const format: SubmissionFormat = mode === "update" && current ? current.kind : chosenFormat;
  const cia = format === "cia";
  const [ciaUrl, setCiaUrl] = useState("");
  const ciaProblem = ciaUrl.trim() === "" ? null : linkProblem(ciaUrl.trim());

  useEffect(() => {
    if (mode !== "update" || catalog) return;
    fetchCatalog(api)
      .then(setCatalog)
      .catch((e: unknown) => onContact(failure(e)));
  }, [api, mode, catalog, onContact]);

  // What the catalog says now is the starting point of the update's form.
  useEffect(() => {
    if (!current) return;
    setMeta({
      title: current.title,
      version: current.version,
      authors: current.authors ?? "",
      authors_url: current.authors_url ?? "",
      description: current.description ?? "",
      changelog: "",
      text_pct: current.text === null ? "" : String(current.text),
      textures_pct: current.textures === null ? "" : String(current.textures),
    });
    setPartners(current.partners !== false);
  }, [current]);

  useEffect(() => {
    uploadStatus(api)
      .then((s) => {
        setGate({ open: s.open, turnstile: s.turnstile });
        if (!s.open) onContact(closedReason(s.reason));
      })
      .catch((e: unknown) => {
        setGate({ open: false, turnstile: "" });
        onContact(failure(e));
      });
  }, [api, onContact]);

  const pick = async (part: Part, file: File) => {
    if (part === "patch") {
      setPatch({ file, check: null });
      const check = await checkPatch(file);
      setPatch({ file, check });
      setRegions((old) => Object.fromEntries(check.tids.map((tid) => [tid, old[tid] ?? ""])));
      setVersions((old) => Object.fromEntries(check.tids.map((tid) => [tid, old[tid] ?? ""])));
    } else {
      const set = part === "icon" ? setIcon : setBanner;
      set({ file, check: null });
      set({ file, check: await checkPicture(part, file) });
    }
  };

  // Screenshots are checked again whenever their order changes: the messages name their number.
  const addShots = async (files: File[]) => {
    const room = MAX_SHOTS - shots.length;
    const picked = files.slice(0, room).map((file) => ({ key: crypto.randomUUID(), file, check: null, caption: "" }));
    setShots((old) => [...old, ...picked]);
    for (const p of picked) {
      const check = await checkPicture("shot", p.file);
      setShots((old) => old.map((s) => (s.key === p.key ? { ...s, check } : s)));
    }
  };
  const moveShot = (i: number, by: number) =>
    setShots((old) => {
      const next = [...old];
      [next[i], next[i + by]] = [next[i + by], next[i]];
      return next;
    });
  const shotIssues: Issue[] = shots.flatMap((s, i) => [
    ...(s.check?.issues ?? []).map((issue) => ({ ...issue, message: issue.message.replace(/^Скріншот/, `Скріншот ${i + 1}`) })),
    ...(captionProblem(s.caption.trim()) ? [{ level: "error" as const, code: "CAPTION", message: `Скріншот ${i + 1}: ${captionProblem(s.caption.trim())}` }] : []),
  ]);

  const pickWeb = async (file: File) => {
    setWeb({ file, check: null });
    const check = await checkWebPicture(file);
    setWeb((old) => (old?.file === file ? { file, check } : old));
  };

  const issues: Issue[] = [
    ...(patch?.check?.issues ?? []),
    ...(icon?.check?.issues ?? []),
    ...(banner?.check?.issues ?? []),
    ...(web?.check?.issues ?? []),
    ...shotIssues,
  ];
  const archiveReady = cia ? ciaUrl.trim() !== "" && !ciaProblem : !!patch?.check && patch.check.tids.length > 0;
  const filesReady =
    archiveReady && !!icon?.check && !!banner?.check && (!web || !!web.check) && shots.every((s) => s.check) && !issues.some((i) => i.level === "error");
  // code.ips is usually made for one build of the game's code, so the form asks for the version; empty stays
  // allowed for a code.ips that sorts out the game's versions itself (the moderator sees «гра будь-яка»).
  const needsVersion = (patch?.check?.ipsRecords ?? 0) > 0;
  const versionProblem = (tid: string): string | null => {
    const version = parseGameVersion(versions[tid]);
    const name = parseGameVersionName(versionNames[tid]);
    if (version === false) return "Технічна версія — три числа, як у FBI, напр. 7.7.0, або 0.";
    if (name === false) return "Версія, як у грі, — числа через крапку, напр. 1.4.";
    if (version === null && name !== null) return "Додайте й технічну версію з FBI: за нею застосунок упізнає гру.";
    return null;
  };
  const versionWarning = (tid: string): string | null => {
    const version = parseGameVersion(versions[tid]);
    const name = parseGameVersionName(versionNames[tid]);
    return version === false || name === false ? null : gameVersionWarning(version, name);
  };
  const qrProblem = (tid: string) => qrUrlProblem((qrUrls[tid] ?? "").trim());
  const regionsReady = filesReady && (cia || patch!.check!.tids.every((tid) => regions[tid] && !versionProblem(tid) && !qrProblem(tid)));

  const change = (field: keyof MetaFields, value: string) => {
    setMeta((old) => ({ ...old, [field]: value }));
    setErrors((old) => old.filter((e) => e.field !== field));
  };

  const cleanMeta = (): SubmissionMeta => ({
    ...meta,
    authors_url: meta.authors_url || null,
    changelog: meta.changelog || null,
    text_pct: meta.text_pct === "" ? null : Number(meta.text_pct),
    textures_pct: meta.textures_pct === "" ? null : Number(meta.textures_pct),
    partners,
  });

  const variants = () =>
    (cia ? [] : (patch?.check?.tids ?? [])).map((tid) => {
      const version = parseGameVersion(versions[tid]);
      return {
        tid,
        region: regions[tid] as Region,
        game_version: version === false ? null : version,
        game_version_name: parseGameVersionName(versionNames[tid]) || null,
        qr_url: (qrUrls[tid] ?? "").trim() || null,
      };
    });

  const toSend = () => {
    if ((!cia && !patch?.check) || !icon?.check || !banner?.check) return null;
    return {
      ...(mode === "update" ? { kind: "update" as const, slug: target, owner_token: ownerToken.trim() } : {}),
      meta: cleanMeta(),
      email,
      format,
      cia_url: cia ? ciaUrl.trim() : null,
      variants: variants(),
      files: {
        ...(cia || !patch?.check ? {} : { patch: { size: patch.file.size, sha256: patch.check.sha256 } }),
        icon: { size: icon.file.size, sha256: icon.check.sha256 },
        banner: { size: banner.file.size, sha256: banner.check.sha256 },
      },
      shots: shots.map((s) => ({ size: s.file.size, sha256: s.check!.sha256, caption: s.caption.trim() || null })),
      web: web?.check ? { size: web.file.size, sha256: web.check.sha256 } : null,
    };
  };

  const toStep4 = () => {
    const found = checkForm({ ...toSend(), agree: true }).errors;
    if (current && meta.version.trim() === current.version) found.push({ field: "version", message: `Версія ${current.version} уже в каталозі. Вкажіть нову.` });
    setErrors(found);
    if (found.length === 0) setStep(4);
  };

  return (
    <main className="page page--narrow">
      <h1>{mode === "update" ? "Оновити переклад" : "Додати переклад"}</h1>
      <p className="lead">
        Luma-патчі (LayeredFS) з перекладом гри або власні українські homebrew-ігри у CIA за посиланням. Після автоматичної перевірки заявку
        переглядає модератор, зазвичай протягом доби.
      </p>

      <ol className="steps" aria-label="Кроки">
        {STEPS.map((title, i) => (
          <li key={title} className={i + 1 <= step ? "steps__item steps__item--done" : "steps__item"} aria-current={i + 1 === step ? "step" : undefined}>
            <span className="steps__bar" />
            <span>
              {i + 1}. {title}
            </span>
          </li>
        ))}
      </ol>

      {step === 1 && (
        <section className="box">
          <div className="segmented mode-switch" aria-label="Що надсилаєте">
            <button type="button" aria-pressed={mode === "new"} onClick={() => setMode("new")}>
              Новий переклад
            </button>
            <button type="button" aria-pressed={mode === "update"} onClick={() => setMode("update")}>
              Оновлення мого перекладу
            </button>
          </div>
          {mode === "update" && (
            <div className="form update-target">
              <Field label="Переклад *">
                <select value={target} onChange={(e) => {
                    setTarget(e.target.value);
                    setOwner("email"); // another translation: its owner proves it again
                  }} disabled={!catalog}>
                  <option value="">{catalog ? "— виберіть —" : "Завантажуємо каталог…"}</option>
                  {catalog?.map((t) => (
                    <option key={t.slug} value={t.slug}>
                      {t.title} · v{t.version}
                    </option>
                  ))}
                </select>
              </Field>
              {current && (
                <OwnerCheck key={current.slug} api={api} slug={current.slug} email={email} onEmail={setEmail} proof={owner} onProof={setOwner} onContact={onContact} />
              )}
              {owner === "token" && (
                <Field label="Токен власника" hint="Його показали після першої заявки (uah_…). Якщо першу заявку надсилали з цього браузера, можна лишити порожнім.">
                  <input className="mono" value={ownerToken} maxLength={64} placeholder="uah_…" autoComplete="off" onChange={(e) => setOwnerToken(e.target.value)} />
                </Field>
              )}
              <p className="small muted">
                Оновлення замінить архів, іконку, банер і опис. Ігри, яких немає в новому архіві, зникнуть з каталогу. Переклади, додані до сайту вручну,
                так не оновити — напишіть мені.
              </p>
            </div>
          )}
          <h2>Що можна завантажувати</h2>
          <ul className="rules">
            <Rule ok>
              Архів ZIP до <b>{mb(PART_LIMITS.patch).replace(",0", "")}</b> з текою гри, як на карті пам'яті: <span className="mono">luma/titles/&lt;TID&gt;/…</span> (можна й просто <span className="mono">&lt;TID&gt;/…</span>). Кілька регіонів — кілька тек з TID в одному архіві
            </Rule>
            <Rule ok>Дозволено: romfs/, code.ips, locale.txt і додаткові теки для code.ips (наприклад ua/)</Rule>
            <Rule ok>exheader.bin можна, але модератор перевірить його окремо</Rule>
            <Rule>Заборонено в архіві: CIA та інші файли ігор і програм, code.bin, exefs/, системні тайтли</Rule>
            <Rule ok>Обов'язково: іконка PNG 48×48 і банер PNG 400×120</Rule>
          </ul>
          <h2>CIA за посиланням</h2>
          <ul className="rules">
            <Rule ok>
              Власна homebrew-гра чи програма українською: замість архіву — <b>пряме посилання</b> на CIA (до 4 ГБ) на вашому сервері, напр. GitHub
              Releases. Файл лишається у вас, застосунок отримує його через Hub
            </Rule>
            <Rule ok>Посилання має одразу віддавати файл. Не змінюйте файл за ним після публікації: для нової версії надішліть оновлення</Rule>
          </ul>
          <p className="small muted">
            Перекладаєте з ШІ? Є <Link href="/translators">скіли для агента</Link>: від дампу гри до готового патча.
          </p>
          <div className="box__actions box__actions--end">
            <button type="button" className="button" disabled={!gate?.open || (mode === "update" && (!current || owner === "email"))} onClick={() => setStep(2)}>
              {gate === null ? "Перевіряємо…" : "Далі"}
            </button>
          </div>
        </section>
      )}

      {step === 2 && (
        <section className="box">
          <h2>Файли</h2>
          <div className="segmented mode-switch" aria-label="Що надсилаєте">
            <button type="button" aria-pressed={!cia} disabled={mode === "update"} onClick={() => setFormat("patch")}>
              Luma-патч
            </button>
            <button type="button" aria-pressed={cia} disabled={mode === "update"} onClick={() => setFormat("cia")}>
              CIA за посиланням
            </button>
          </div>
          {cia && (
            <div className="form cia-link">
              <Field
                label="Пряме посилання на CIA *"
                hint="Посилання, що одразу завантажує .cia: GitHub Releases, свій сервер. Сторінки Google Drive, Mega, Dropbox не підійдуть. Сервер перевіримо під час відправки."
                error={ciaProblem ?? errorOf(errors, "cia_url")}
              >
                <input
                  className="mono"
                  type="url"
                  value={ciaUrl}
                  placeholder="https://github.com/…/releases/download/v1.0/game.cia"
                  maxLength={1000}
                  onChange={(e) => {
                    setCiaUrl(e.target.value);
                    setErrors((old) => old.filter((x) => x.field !== "cia_url"));
                  }}
                />
              </Field>
              <p className="small muted">
                Title ID і контрольну суму прочитає автоматична перевірка. Програма стане на консоль будь-якого регіону. Якщо файл за посиланням
                зміниться або посилання зламається, програму на час буде прибрано з каталогу.
              </p>
            </div>
          )}
          <div className="drops">
            {!cia && (
              <Drop label={`Патч ZIP · до ${mb(PART_LIMITS.patch).replace(",0", "")}`} accept=".zip,application/zip" picked={patch?.file} onPick={(f) => pick("patch", f)} wide>
                {patch && <span className="small muted">{patch.check ? `${mb(patch.file.size)} · ${patch.check.entries} файлів` : "Перевіряємо…"}</span>}
              </Drop>
            )}
            <Drop label="Іконка 48×48" accept="image/png" picked={icon?.file} onPick={(f) => pick("icon", f)}>
              {icon?.check && <img src={icon.check.url} width={48} height={48} alt="Іконка" className="game-icon" />}
            </Drop>
            <Drop label="Банер 400×120" accept="image/png" picked={banner?.file} onPick={(f) => pick("banner", f)}>
              {banner?.check && <img src={banner.check.url} alt="Банер" className="drop__banner" />}
            </Drop>
            <Drop label="Обкладинка для сайту · необов'язково" accept="image/jpeg,image/png" picked={web?.file} onPick={(f) => void pickWeb(f)}>
              {web?.check ? <img src={web.check.url} alt="Обкладинка" className="drop__cover" /> : <span className="small muted">JPEG або PNG, 300–1600 px, до 1 МБ</span>}
            </Drop>
          </div>
          {web && (
            <button type="button" className="link-like small drop__clear" onClick={() => setWeb(null)}>
              Прибрати обкладинку
            </button>
          )}

          <fieldset className="shot-picks">
            <legend>
              Скріншоти <span className="muted">· необов'язково, до {MAX_SHOTS}</span>
            </legend>
            <p className="small muted">
              PNG рівно <b>400×480</b>: обидва екрани консолі в одному файлі, верхній 400×240 над нижнім 320×240 по центру. Перший — той, де переклад
              видно найкраще. Застосунок показує їх у тому ж порядку.
            </p>
            {shots.length > 0 && (
              <ol className="shot-picks__list">
                {shots.map((s, i) => (
                  <li key={s.key} className="shot-picks__item">
                    {s.check ? <img src={s.check.url} alt={`Скріншот ${i + 1}`} className="shot-picks__img" /> : <div className="shot-picks__img" />}
                    <div className="shot-picks__side">
                      <span className="small strong">Скріншот {i + 1}</span>
                      <input
                        className="shot-picks__caption"
                        value={s.caption}
                        maxLength={MAX_CAPTION}
                        placeholder="Підпис, напр. Вибір файлу: «НОВА ГРА»"
                        onChange={(e) => setShots((old) => old.map((x) => (x.key === s.key ? { ...x, caption: e.target.value } : x)))}
                      />
                      <div className="shot-picks__actions">
                        <button type="button" className="button button--ghost button--small" disabled={i === 0} onClick={() => moveShot(i, -1)} aria-label="Вище">
                          ↑
                        </button>
                        <button type="button" className="button button--ghost button--small" disabled={i === shots.length - 1} onClick={() => moveShot(i, 1)} aria-label="Нижче">
                          ↓
                        </button>
                        <button type="button" className="button button--ghost button--small" onClick={() => setShots((old) => old.filter((x) => x.key !== s.key))}>
                          Прибрати
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ol>
            )}
            {shots.length < MAX_SHOTS && (
              <label className="button button--ghost shot-picks__add">
                Додати скріншоти
                <input
                  type="file"
                  accept=".png,image/png"
                  multiple
                  className="visually-hidden"
                  onChange={(e) => {
                    void addShots([...(e.target.files ?? [])]);
                    e.target.value = "";
                  }}
                />
              </label>
            )}
          </fieldset>

          {(cia ? issues.length > 0 : !!patch?.check) && (
            <div className="report">
              <div className="report__head">
                <span>Звіт перевірки</span>
                <span className={issues.some((i) => i.level === "error") ? "bad" : "good"}>
                  {issues.some((i) => i.level === "error") ? `${issues.filter((i) => i.level === "error").length} помилки` : "Можна відправляти"}
                </span>
              </div>
              {!cia && patch?.check && patch.check.tids.length > 0 && (
                <ReportLine level="ok">
                  ZIP коректний: {patch.check.entries} файлів, {mb(patch.check.unpacked)} після розпакування. Вміст: {patch.check.folders.join(", ")}
                </ReportLine>
              )}
              {!cia && patch?.check && patch.check.ipsRecords > 0 && <ReportLine level="ok">code.ips: валідний IPS, {patch.check.ipsRecords} записів</ReportLine>}
              {issues.map((issue, i) => (
                <ReportLine key={i} level={issue.level}>
                  {issue.message}
                </ReportLine>
              ))}
              <ReportLine level="info">{cia ? "Перевірка CIA і картинок запуститься після відправки" : "Глибока перевірка (розпаковка, CRC, картинки) запуститься після відправки"}</ReportLine>
            </div>
          )}

          {filesReady && !cia && (
            <fieldset className="regions">
              <legend>Кожна гра в архіві</legend>
              {patch!.check!.tids.map((tid) => (
                <div key={tid} className="regions__row">
                  <span className="mono">{tid}</span>
                  <div className="regions__fields">
                    <label>
                      <span className="visually-hidden">Регіон {tid}</span>
                      <select value={regions[tid] ?? ""} onChange={(e) => setRegions({ ...regions, [tid]: e.target.value as Region })}>
                        <option value="">— регіон —</option>
                        {REGIONS.map((r) => (
                          <option key={r} value={r}>
                            {regionLabel(r)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className={parseGameVersion(versions[tid]) === false ? "regions__version regions__version--bad" : "regions__version"}>
                      <span className="small muted">Технічна версія (FBI)</span>
                      <input className="mono" value={versions[tid] ?? ""} placeholder={needsVersion ? "0 / 7.7.0" : "будь-яка"} maxLength={8} onChange={(e) => setVersions({ ...versions, [tid]: e.target.value })} />
                    </label>
                    <label className={parseGameVersionName(versionNames[tid]) === false ? "regions__version regions__version--bad" : "regions__version"}>
                      <span className="small muted">Версія, як у грі</span>
                      <input className="mono" value={versionNames[tid] ?? ""} placeholder="1.4" maxLength={12} onChange={(e) => setVersionNames({ ...versionNames, [tid]: e.target.value })} />
                    </label>
                  </div>
                  {versionProblem(tid) && <span className="field__error">{versionProblem(tid)}</span>}
                  {versionWarning(tid) && <span className="regions__warning small">⚠️ {versionWarning(tid)}</span>}
                  <label className={qrProblem(tid) ? "regions__qr regions__qr--bad" : "regions__qr"}>
                    <span className="small muted">Сторінка гри для QR (hShop) · необов'язково</span>
                    <input
                      className="mono"
                      type="url"
                      value={qrUrls[tid] ?? ""}
                      placeholder="https://…"
                      maxLength={MAX_QR_URL}
                      onChange={(e) => setQrUrls({ ...qrUrls, [tid]: e.target.value })}
                    />
                    {qrProblem(tid) && <span className="field__error">{qrProblem(tid)}</span>}
                  </label>
                </div>
              ))}
              <p className="small muted">
                {needsVersion ? (
                  <>
                    В архіві є <b>code.ips</b>, а він зазвичай зроблений під конкретну версію коду гри, тож вкажіть її: <b>0</b> — гра без оновлень, інакше —
                    як показує FBI → Titles → оновлення гри (0004000E…) → Version, наприклад <span className="mono">7.7.0</span>. На іншій версії
                    застосунок попередить і поставить патч лише «на свій ризик». Лишайте порожнім, лише якщо ваш code.ips сам працює на будь-якій версії гри
                    (перевірено з оновленням і без).
                  </>
                ) : (
                  <>
                    Без code.ips версія гри зазвичай не важлива: лишіть порожнім, і переклад стане на будь-яку. Вкажіть версію (<b>0</b> — без оновлень,
                    або як у FBI, напр. <span className="mono">7.7.0</span>), лише якщо файли зроблено під конкретне оновлення гри.
                  </>
                )}
              </p>
              <p className="small muted">
                Це <b>різні числа</b>: оновлення Pokémon Alpha Sapphire гра на титульному екрані називає <span className="mono">1.4</span>, а FBI —{" "}
                <span className="mono">7.7.0</span>. Застосунок звіряє технічну версію, а людині показує обидві.
              </p>
              <p className="small muted">
                Сторінка гри для QR: якщо гри на консолі немає, застосунок покаже QR-код на цю сторінку — людина відкриє її з телефона й знайде, де взяти гру.
                Саме сторінка, не прямий файл. Модератор перевірить посилання.
              </p>
            </fieldset>
          )}

          {issues.some((i) => i.level === "error") && (
            <p className="small">
              Не розумієте, що не так?{" "}
              <button type="button" className="link-button" onClick={() => onContact({ title: "Допомога з архівом", text: "Напишіть мені, що саме не виходить, і додайте текст помилки." })}>
                Напишіть мені
              </button>
            </p>
          )}
          <div className="box__actions">
            <button type="button" className="button button--ghost" onClick={() => setStep(1)}>
              Назад
            </button>
            <button type="button" className="button" disabled={!regionsReady} onClick={() => setStep(3)}>
              Далі
            </button>
          </div>
        </section>
      )}

      {step === 3 && (
        <section className="box box--split">
          <div className="form">
            <h2>Інформація про переклад</h2>
            <Field label="Назва гри *" hint="Оригінальна назва латиницею" error={errorOf(errors, "title")}>
              <input value={meta.title} maxLength={80} onChange={(e) => change("title", e.target.value)} />
            </Field>
            <div className="form__pair">
              <Field label="Версія *" error={errorOf(errors, "version")}>
                <input className="mono" value={meta.version} maxLength={16} onChange={(e) => change("version", e.target.value)} />
              </Field>
              <Field label="Автори *" error={errorOf(errors, "authors")}>
                <input value={meta.authors} maxLength={120} onChange={(e) => change("authors", e.target.value)} />
              </Field>
              <Field label="Текст, %" error={errorOf(errors, "text_pct")}>
                <input type="number" min={0} max={100} value={meta.text_pct} onChange={(e) => change("text_pct", e.target.value)} />
              </Field>
              <Field label="Текстури, %" error={errorOf(errors, "textures_pct")}>
                <input type="number" min={0} max={100} value={meta.textures_pct} onChange={(e) => change("textures_pct", e.target.value)} />
              </Field>
            </div>
            <Field label="Посилання на авторів (https)" error={errorOf(errors, "authors_url")}>
              <input type="url" placeholder="https://t.me/…" value={meta.authors_url} maxLength={200} onChange={(e) => change("authors_url", e.target.value)} />
            </Field>
            <Field label="Опис *" error={errorOf(errors, "description")}>
              <textarea rows={4} placeholder="Що перекладено, особливості, подяки" maxLength={2000} value={meta.description} onChange={(e) => change("description", e.target.value)} />
            </Field>
            <Field label="Що нового">
              <textarea rows={2} placeholder="Один пункт на рядок" maxLength={2000} value={meta.changelog} onChange={(e) => change("changelog", e.target.value)} />
            </Field>
            <Field
              label="Email для статусу заявки *"
              hint={
                mode === "update" && owner === "confirmed"
                  ? "Пошта власника, підтверджена на першому кроці."
                  : "Після публікації стане поштою власника: з неї надсилатимете оновлення. Ніде не показується. Лист може потрапити в спам."
              }
              error={errorOf(errors, "email")}
            >
              <input type="email" placeholder="you@example.com" value={email} maxLength={254} readOnly={mode === "update" && owner === "confirmed"} onChange={(e) => {
                  setEmail(e.target.value);
                  setErrors((old) => old.filter((x) => x.field !== "email"));
                }} />
            </Field>
            <div className="check-row">
              <label className="check">
                <input type="checkbox" checked={partners} onChange={(e) => setPartners(e.target.checked)} />
                Дозволити розміщувати на партнерських платформах
              </label>
              {/* outside the label: a tap on «?» must not flip the box */}
              <span className="tip">
                <button type="button" className="tip__icon" aria-label="Що таке партнерські платформи" aria-describedby="partners-tip">
                  ?
                </button>
                <span role="tooltip" id="partners-tip" className="tip__body">
                  Сайти з українськими перекладами, які беруть каталог 3DS UA Hub: зараз це {PARTNER_SITES.join(", ")}, згодом можуть
                  додатися інші. Вони показують переклад з авторами й посиланням на Hub і роздають архів зі свого сервера. Якщо зняти
                  галочку, переклад буде лише тут і в застосунку на консолі.
                </span>
              </span>
            </div>
          </div>
          <aside className="preview">
            <div className="small muted strong-caps">ТАК ВИГЛЯДАТИМЕ В КАТАЛОЗІ</div>
            <div className="card">
              <div className="card__top">
                {icon?.check ? <img src={icon.check.url} width={48} height={48} alt="" className="game-icon" /> : <div className="game-icon" />}
                <div className="card__title">
                  <div className="strong">{meta.title || "Назва гри"}</div>
                  <div className="small muted">{meta.authors || "Автори"}</div>
                </div>
              </div>
              <div className="chips">
                <span className="chip chip--mono">v{meta.version}</span>
                {cia && <span className="chip">CIA</span>}
                {cia && <span className="chip">Усі регіони</span>}
                {[...new Set(variants().map((v) => v.region))].map((r) => (
                  <span key={r} className="chip">
                    {r}
                  </span>
                ))}
              </div>
            </div>
          </aside>
          <div className="box__actions box__actions--full">
            <button type="button" className="button button--ghost" onClick={() => setStep(2)}>
              Назад
            </button>
            <button type="button" className="button" onClick={toStep4}>
              Далі
            </button>
          </div>
        </section>
      )}

      {step === 4 && gate && (
        <Send
          api={api}
          siteKey={gate.turnstile}
          files={[["icon", icon!.file], ["banner", banner!.file], ...(web ? [["web", web.file] as [UploadPart, File]] : []), ...shots.map((s, i): [UploadPart, File] => [`shot${i + 1}` as UploadPart, s.file]), ...(cia ? [] : [["patch", patch!.file] as [UploadPart, File]])]}
          body={toSend()!}
          onBack={() => setStep(3)}
          onOwnerLost={() => {
            setOwner("email");
            setStep(1);
          }}
          onContact={onContact}
        />
      )}
    </main>
  );
}

function Send({
  api,
  siteKey,
  files,
  body,
  onBack,
  onOwnerLost,
  onContact,
}: {
  api: string;
  siteKey: string;
  files: [UploadPart, File][]; // in the order they are sent: the small ones first
  body: Omit<NewSubmission, "turnstile" | "agree">;
  onBack: () => void;
  onOwnerLost: () => void; // the confirmed code ran out before the update was sent
  onContact: (reason: ContactReason) => void;
}) {
  const [token, setToken] = useState("");
  const [agree, setAgree] = useState(false);
  const [sent, setSent] = useState(0);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ id: string } | null>(null);
  const [problems, setProblems] = useState<Issue[]>([]);
  const turnstileKey = useRef(0);
  const total = files.reduce((n, [, file]) => n + file.size, 0);

  const send = async () => {
    setBusy(true);
    setProblems([]);
    let created: { id: string; token: string } | null = null;
    let step: UploadPart | "finalize" = "finalize";
    let stepSent = 0;
    try {
      created = await createSubmission(api, { ...body, turnstile: token, agree });
      let before = 0;
      for (const [part, file] of files) {
        const offset = before;
        step = part;
        stepSent = 0;
        await uploadPart(api, created.id, created.token, part, file, (n) => {
          stepSent = n;
          setSent(offset + n);
        });
        before += file.size;
      }
      setSent(total);
      step = "finalize";
      stepSent = 0;
      await finalizeSubmission(api, created.id, created.token);
      setDone({ id: created.id });
    } catch (e) {
      if (created) void reportProblem(api, created.id, created.token, step, stepSent, e);
      if (e instanceof ApiError && ["CHECK_FAILED", "BAD_LINK", "LINK_TOO_BIG", "LINK_TOO_SMALL", "KIND_MISMATCH"].includes(e.code)) {
        setProblems([{ level: "error", code: e.code, message: e.message }]);
      }
      onContact(failure(e));
      if (e instanceof ApiError && e.code === "OWNER_NOT_CONFIRMED") onOwnerLost();
      // A Turnstile token works once: a new try needs a new widget.
      turnstileKey.current++;
      setToken("");
      setSent(0);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <section className="box">
        <h2>Відправка</h2>
        <Progress sent={total} total={total} />
        <div className="success">
          <div className="strong">Заявку прийнято. Перевірка триває кілька хвилин.</div>
          <p className="muted">
            Посилання на статус ми надіслали на email, а заявка вже є в «Моїх заявках» у цьому браузері. Оновлення перекладу надсилайте з цієї ж
            пошти: на неї прийде код підтвердження.
          </p>
          <Link href={`/submission/${done.id}`} className="strong">
            Перейти до статусу заявки →
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section className="box">
      <h2>Відправка</h2>
      <Turnstile key={turnstileKey.current} siteKey={siteKey} onToken={setToken} />
      <label className="check">
        <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
        {body.format === "cia"
          ? "Я автор цієї програми або маю дозвіл її публікувати. Це не комерційна гра."
          : "Я автор перекладу або маю дозвіл його публікувати. В архіві немає файлів гри, тільки змінені ресурси."}
      </label>
      {busy && <Progress sent={sent} total={total} />}
      {problems.length > 0 && (
        <div className="notice notice--error">
          {problems.map((p, i) => (
            <p key={i}>{p.message}</p>
          ))}
        </div>
      )}
      <div className="box__actions">
        <button type="button" className="button button--ghost" disabled={busy} onClick={onBack}>
          Назад
        </button>
        <button type="button" className="button" disabled={busy || !agree || !token} onClick={send}>
          {busy ? "Відправляємо…" : "Відправити заявку"}
        </button>
      </div>
    </section>
  );
}

function Progress({ sent, total }: { sent: number; total: number }) {
  return (
    <div className="progress">
      <div className="progress__label small">
        <span className="muted">Завантажено</span>
        <span>
          {mb(sent)} / {mb(total)}
        </span>
      </div>
      <div className="progress__track">
        <div className="progress__bar" style={{ width: `${Math.round((sent / total) * 100)}%` }} />
      </div>
    </div>
  );
}

function Rule({ ok = false, children }: { ok?: boolean; children: ReactNode }) {
  return (
    <li className="rule">
      <Mark level={ok ? "ok" : "error"} />
      <span>{children}</span>
    </li>
  );
}

function ReportLine({ level, children }: { level: "ok" | "info" | Issue["level"]; children: ReactNode }) {
  return (
    <div className="report__line">
      <Mark level={level} />
      <span>{children}</span>
    </div>
  );
}

function Mark({ level }: { level: "ok" | "info" | "warning" | "error" }) {
  if (level === "error") {
    return (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="#f87171" strokeWidth="2.2" role="img" aria-label="Помилка" className="mark">
        <circle cx="9" cy="9" r="7" />
        <path d="M6.5 6.5l5 5M11.5 6.5l-5 5" />
      </svg>
    );
  }
  if (level === "warning" || level === "info") {
    return (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="#facc15" strokeWidth="2.2" role="img" aria-label="Увага" className="mark">
        <path d="M9 3l7 12H2z" />
        <path d="M9 8v3" />
      </svg>
    );
  }
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="#60a5fa" strokeWidth="2.2" role="img" aria-label="OK" className="mark">
      <path d="M4 9l3 3 7-7" />
    </svg>
  );
}

function Drop({ label, accept, picked, onPick, wide = false, children }: { label: string; accept: string; picked?: File; onPick: (file: File) => void; wide?: boolean; children?: ReactNode }) {
  const [over, setOver] = useState(false);
  return (
    <label
      className={`drop${picked ? " drop--picked" : ""}${over ? " drop--over" : ""}${wide ? " drop--wide" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const file = e.dataTransfer.files[0];
        if (file) onPick(file);
      }}
    >
      <span className="drop__label">{label}</span>
      {children}
      <span className="mono small drop__name">{picked ? picked.name : "Перетягніть файл або натисніть"}</span>
      {picked && <span className="small link-like">Замінити файл</span>}
      <input type="file" accept={accept} className="visually-hidden" onChange={(e) => e.target.files?.[0] && onPick(e.target.files[0])} />
    </label>
  );
}

// "email": not proved yet; "confirmed": the code from the letter matched; "token": published before
// emails were kept, so the update goes with the owner's token.
type OwnerProof = "email" | "confirmed" | "token";

function OwnerCheck({
  api,
  slug,
  email,
  onEmail,
  proof,
  onProof,
  onContact,
}: {
  api: string;
  slug: string;
  email: string;
  onEmail: (email: string) => void;
  proof: OwnerProof;
  onProof: (proof: OwnerProof) => void;
  onContact: (reason: ContactReason) => void;
}) {
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500) onContact(failure(e));
      else if (e.code === "NO_OWNER_EMAIL") onProof("token");
      else setError(e.message);
      if (e instanceof ApiError && e.code === "CODE_EXPIRED") setSent(false);
    } finally {
      setBusy(false);
    }
  };

  const send = () =>
    run(async () => {
      await requestOwnerCode(api, slug, email.trim());
      setSent(true);
      setCode("");
    });
  const confirm = () =>
    run(async () => {
      await verifyOwnerCode(api, slug, email.trim(), code.trim());
      onEmail(email.trim().toLowerCase()); // as the Worker keeps it
      onProof("confirmed");
    });

  if (proof === "token") {
    return <p className="small muted">Цей переклад опубліковано ще до підтвердження поштою: оновіть його один раз із токеном власника, далі вистачить пошти.</p>;
  }
  if (proof === "confirmed") return <p className="small">✓ Пошту власника підтверджено: {email}</p>;
  return (
    <>
      <Field label="Пошта власника *" hint="Та сама, з якої надсилали переклад: на неї прийде код." error={sent ? undefined : error}>
        <input type="email" placeholder="you@example.com" value={email} maxLength={254} readOnly={sent} onChange={(e) => onEmail(e.target.value)} />
      </Field>
      {sent && (
        <Field label="Код з листа *" hint="6 цифр. Лист може потрапити в спам." error={error}>
          <input className="mono" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
        </Field>
      )}
      <div className="box__actions">
        {sent ? (
          <>
            <button type="button" className="button button--ghost" disabled={busy} onClick={send}>
              Надіслати ще раз
            </button>
            <button type="button" className="button" disabled={busy || code.trim().length !== 6} onClick={confirm}>
              Підтвердити
            </button>
          </>
        ) : (
          <button type="button" className="button" disabled={busy || !email.includes("@")} onClick={send}>
            {busy ? "Надсилаємо…" : "Надіслати код"}
          </button>
        )}
      </div>
    </>
  );
}

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <label className={error ? "field field--error" : "field"}>
      {label}
      {children}
      {error ? <span className="field__error">{error}</span> : hint && <span className="small muted">{hint}</span>}
    </label>
  );
}

function errorOf(errors: FieldError[], field: string): string | undefined {
  return errors.find((e) => e.field === field)?.message;
}

function closedReason(reason: string | null): ContactReason {
  if (reason === "full") return { title: "Місця немає", text: "У сховищі закінчується місце, тож прийом заявок на паузі. Напишіть мені — додам переклад вручну.", code: "UPLOAD_FULL" };
  if (reason === "busy") return { title: "Забагато заявок", text: "Зараз на перевірці багато заявок. Спробуйте за кілька годин або напишіть мені.", code: "UPLOAD_BUSY" };
  return { title: "Прийом вимкнено", text: "Прийом перекладів тимчасово вимкнено. Напишіть мені — додам вручну.", code: "UPLOAD_DISABLED" };
}

export function failure(e: unknown): ContactReason {
  if (e instanceof ApiError) return { title: "Не вдалося надіслати", text: e.message, code: e.code };
  return { title: "Не вдалося надіслати", text: "Щось пішло не так. Напишіть мені — розберемось або я додам переклад вручну.", code: "UNKNOWN" };
}
