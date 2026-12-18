import { useEffect, useRef } from "react";
import { CONTACTS } from "../contacts";
import { Link } from "../router";

export interface ContactReason {
  title: string;
  text: string;
  code?: string; // shown so a message about the problem can quote it
}

// Every failure on the site ends here: the person gets three ways to reach the maintainer.
export function ContactModal({ reason, onClose }: { reason: ContactReason; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!el.open) el.showModal();
    // Escape closes a modal <dialog> by itself; keep React's state in step with it.
    const handle = () => close.current();
    el.addEventListener("close", handle);
    return () => el.removeEventListener("close", handle);
  }, []);

  return (
    <dialog ref={dialog} className="modal" aria-labelledby="contact-title" onClick={(e) => e.target === dialog.current && dialog.current?.close()}>
      <div className="modal__body">
        <div className="modal__head">
          <h2 id="contact-title">{reason.title}</h2>
          <button type="button" className="icon-button" aria-label="Закрити" onClick={() => dialog.current?.close()}>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M4 4l10 10M14 4L4 14" />
            </svg>
          </button>
        </div>
        <p className="muted">{reason.text}</p>
        <Link
          href={`/feedback?k=site${reason.code ? `&code=${encodeURIComponent(reason.code)}` : ""}`}
          className="button"
          onClick={() => dialog.current?.close()}
        >
          Описати проблему у формі
        </Link>
        <p className="small muted">Або напишіть мені напряму:</p>
        <ContactLinks />
        {reason.code && (
          <p className="small muted">
            Код: <span className="mono">{reason.code}</span> — додайте його в повідомлення
          </p>
        )}
      </div>
    </dialog>
  );
}

export function ContactLinks() {
  return (
    <div className="contact-links">
      <a className="contact-link" href={`mailto:${CONTACTS.email}`}>
        <span className="muted">Пошта</span> · {CONTACTS.email}
      </a>
      <a className="contact-link" href={`https://t.me/${CONTACTS.telegram}`} target="_blank" rel="noreferrer">
        <span className="muted">Telegram</span> · @{CONTACTS.telegram}
      </a>
      <a className="contact-link" href={CONTACTS.issues} target="_blank" rel="noreferrer">
        <span className="muted">GitHub</span> · створити issue
      </a>
    </div>
  );
}
