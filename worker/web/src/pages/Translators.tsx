import skills from "virtual:skills";
import { formatDate } from "../api";
import { Link } from "../router";

// For translators: the AI skills and how to bring a finished translation into the catalog.
export function Translators() {
  return (
    <main className="page page--narrow page--stack">
      <h1>Для перекладачів</h1>
      <p className="lead">Як зробити українізатор 3DS-гри з ШІ-агентом і додати його в каталог.</p>

      <section className="box">
        <h2>Скіли для ШІ-агента</h2>
        <p>
          Покрокові інструкції для ШІ-агента (Claude Code та інших), з якими він веде переклад від дампу власної гри до готового Luma-патча: пошук і витяг
          тексту, літери <b>і ї є ґ</b> у шрифті гри, вміщення тексту в пікселі, переклад пакетами з глосарієм, текстури з написами, перевірка в емуляторі
          й на консолі. На кожному етапі агент зупиняється й показує результат.
        </p>
        <ul className="plain-list">
          <li>
            <b>Claude Code:</b> розпакуйте архів і скопіюйте теку <span className="mono">{skills.skills[0]}</span> у{" "}
            <span className="mono">~/.claude/skills/</span>. Далі просто попросіть агента зробити українізатор гри.
          </li>
          <li>
            <b>Інші агенти:</b> додайте <span className="mono">SKILL.md</span> і файли з <span className="mono">references/</span> як інструкції до проєкту.
          </li>
          <li>Працюйте лише з власною легально здампленою копією гри. У релізі — тільки змінені файли, без файлів гри.</li>
        </ul>
        <div className="box__actions">
          <a className="button" href={skills.url} download>
            Завантажити скіли (.zip)
          </a>
          <span className="small muted">
            {Math.ceil(skills.size / 1024)} КБ · оновлено {formatDate(skills.updated)}
          </span>
        </div>
      </section>

      <section className="box">
        <h2>Переклад готовий?</h2>
        <p>
          Надішліть Luma-патч, іконку й банер через сайт: автоматична перевірка займе кілька хвилин, а після модерації переклад з'явиться в каталозі й у
          застосунку 3DS UA Hub.
        </p>
        <div className="box__actions">
          <Link href="/upload" className="button button--ghost">
            Додати переклад
          </Link>
        </div>
      </section>

      <section className="box">
        <h2>Надіслати з ШІ-агента</h2>
        <p>
          MCP-сервер дає агенту змогу самому перевірити патч і надіслати заявку, без форми на сайті. Перед відправкою агент покаже підсумок, а вам на пошту
          прийде код: без нього нічого не надішлеться.
        </p>
        <div className="box__actions">
          <Link href="/mcp" className="button button--ghost">
            Як підключити MCP
          </Link>
        </div>
      </section>
    </main>
  );
}
