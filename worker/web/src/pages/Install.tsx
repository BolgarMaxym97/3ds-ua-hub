import { useState } from "react";
import install from "virtual:install";
import { ContactLinks } from "../components/ContactModal";
import { CONTACTS } from "../contacts";

// How to put 3DS UA Hub on a console, for someone who has done it never: from
// Universal-Updater, or FBI scans the QR code.
export function Install() {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(install.url).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    });

  return (
    <main className="page page--narrow page--stack">
      <h1>Встановити 3DS UA Hub</h1>
      <p className="lead">Застосунок на консолі, з якого переклади з каталогу ставляться в кілька натискань. Встановлення займає хвилину.</p>

      <section className="box">
        <h2>Через Universal-Updater</h2>
        <p>
          Найпростіше, якщо <b>Universal-Updater</b> вже є на консолі: 3DS UA Hub є в його каталозі{" "}
          <a href={CONTACTS.universalDb} target="_blank" rel="noreferrer">
            Universal-DB
          </a>
          .
        </p>
        <ol className="install__steps">
          <li>Підключіть консоль до Wi-Fi й відкрийте Universal-Updater.</li>
          <li>
            Натисніть лупу ліворуч на нижньому екрані й знайдіть <b>3DS UA Hub</b>.
          </li>
          <li>
            Відкрийте «Доступні для завантаження» (хмаринка зі стрілкою) і виберіть файл <span className="mono">.cia</span>.
          </li>
          <li>Дочекайтеся кінця встановлення і вийдіть у HOME Menu: там з'явиться 3DS UA Hub.</li>
        </ol>
        <p className="small muted">Hub 1.5.0 і новіші оновлюються самі, прямо із застосунку; старіші оновіть так само, як ставили. Немає Universal-Updater? Скористайтеся QR-кодом нижче.</p>
      </section>

      <section className="box install">
        <div className="install__qr" dangerouslySetInnerHTML={{ __html: install.svg }} role="img" aria-label="QR-код для встановлення через FBI" />
        <div className="install__how">
          <h2>Через QR-код у FBI</h2>
          <ol className="install__steps">
            <li>Підключіть консоль до Wi-Fi: System Settings → Internet Settings.</li>
            <li>
              Відкрийте <b>FBI</b> → <b>Remote Install</b> → <b>Scan QR Code</b>.
            </li>
            <li>Наведіть камеру консолі на цей QR-код і підтвердіть встановлення (Yes).</li>
            <li>Дочекайтеся «Install succeeded» і вийдіть у HOME Menu: там з'явиться 3DS UA Hub.</li>
            <li>Запустіть Hub, виберіть гру й натисніть «Встановити».</li>
          </ol>
          <div className="install__url">
            <span className="mono small">{install.url}</span>
            <button type="button" className="button button--ghost button--small" onClick={copy}>
              {copied ? "Скопійовано" : "Копіювати"}
            </button>
          </div>
          <p className="small muted">Адресу можна ввести в FBI вручну: Remote Install → Receive URLs. Вона завжди веде на останню версію.</p>
        </div>
      </section>

      <section className="box">
        <h2>Що потрібно</h2>
        <p>
          Консоль з <b>Luma3DS</b> і <b>Universal-Updater</b> або <b>FBI</b>. Перевірте: увімкніть консоль, затиснувши SELECT, — має відкритися меню Luma. Якщо меню немає, спершу
          встановіть Luma3DS за інструкцією{" "}
          <a href="https://3ds.hacks.guide/" target="_blank" rel="noreferrer">
            3ds.hacks.guide
          </a>
          .
        </p>
        <p className="small muted">
          Щоб переклади запрацювали, у тому ж меню Luma має бути ввімкнено <b>Enable game patching</b>.
        </p>
      </section>

      <details className="box disclosure">
        <summary>
          <h2>Вручну, через SD-карту</h2>
        </summary>
        <ol className="install__steps">
          <li>
            <a href={CONTACTS.appCia} download>
              Завантажте 3ds-ua-hub.cia
            </a>{" "}
            на комп'ютер.
          </li>
          <li>
            Скопіюйте файл на SD-карту консолі в теку <span className="mono">cia</span> (створіть її, якщо немає).
          </li>
          <li>
            На консолі: FBI → SD → cia → 3ds-ua-hub.cia → <b>Install CIA</b>.
          </li>
        </ol>
      </details>

      <details className="box disclosure">
        <summary>
          <h2>Якщо не виходить</h2>
        </summary>
        <dl className="faq">
          <dt>Universal-Updater не знаходить 3DS UA Hub</dt>
          <dd>Перевірте, що відкрито Universal-DB, а не інший UniStore, і оновіть його в налаштуваннях: «Виберіть UniStore...».</dd>
          <dt>QR-код не сканується</dt>
          <dd>Збільште яскравість екрана, тримайте консоль за 20–30 см і без відблисків. Або введіть адресу вручну.</dd>
          <dt>«Помилка мережі» або завантаження не починається</dt>
          <dd>Перевірте Wi-Fi на консолі (System Settings → Internet Settings → Connection Test) і спробуйте ще раз.</dd>
          <dt>«Install failed»</dt>
          <dd>Найчастіше бракує місця на SD-карті. Звільніть місце або встановіть вручну через SD.</dd>
          <dt>Hub пише «Гру не знайдено на консолі»</dt>
          <dd>Гра має бути встановлена на консоль (цифрова версія) або картридж має бути вставлено.</dd>
          <dt>Hub пише «Переклад не для вашого регіону»</dt>
          <dd>Переклад зроблено для іншого регіону гри (наприклад, лише EUR), а файли ігор різних регіонів відрізняються.</dd>
        </dl>
        <p className="small muted">Не допомогло — напишіть мені:</p>
        <ContactLinks />
      </details>
    </main>
  );
}
