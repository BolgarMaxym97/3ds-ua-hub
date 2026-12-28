import { CONTACTS } from "../contacts";

// Donations: the monobank jar, opened in its own tab.
export function Support() {
  return (
    <main className="page page--narrow page--stack">
      <h1>Підтримати проєкт</h1>
      <p className="lead">3DS UA Hub безкоштовний і без реклами. Якщо переклади вам знадобились, можна підтримати роботу над новими.</p>

      <section className="box">
        <h2>Банка monobank</h2>
        <p>
          Донати йдуть на нові переклади ігор для Nintendo 3DS і на сервіс: сайт, каталог і застосунок. Будь-яка сума допомагає, а ще допомагає розповісти
          про хаб друзям.
        </p>
        <div className="box__actions">
          <a className="button" href={CONTACTS.jar} target="_blank" rel="noreferrer">
            Задонатити на банку
          </a>
        </div>
      </section>
    </main>
  );
}
