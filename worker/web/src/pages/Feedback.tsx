import { FeedbackForm, type FeedbackStart } from "../components/FeedbackForm";
import { FEEDBACK_KINDS, type FeedbackKind } from "../feedback";

// /feedback?k=<kind>&t=<slug>&code=<error code>: the links on a translation's page and in the
// error dialog fill in what they know.
export function Feedback({ api }: { api: string }) {
  const query = new URLSearchParams(location.search);
  const k = query.get("k");
  const code = query.get("code");
  const start: FeedbackStart = {
    kind: FEEDBACK_KINDS.some((x) => x.id === k) ? (k as FeedbackKind) : "translation",
    slug: query.get("t") ?? "",
    page: code ? `код помилки ${code}` : "",
  };

  return (
    <main className="page page--narrow">
      <div className="page-head">
        <div>
          <h1>Повідомити про проблему</h1>
          <p className="lead">Знайшли помилку в перекладі, застосунку чи на сайті? Опишіть, що сталося, і додайте скріншоти: так виправити буде найшвидше.</p>
        </div>
      </div>
      <FeedbackForm api={api} start={start} />
    </main>
  );
}
