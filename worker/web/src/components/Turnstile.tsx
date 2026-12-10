import { useEffect, useRef } from "react";

// Cloudflare Turnstile, loaded only on the step that needs it. The token it gives goes with the
// form; the Worker checks it with siteverify (worker/src/outbound.ts).

interface TurnstileApi {
  render(el: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let script: Promise<TurnstileApi> | null = null;

function load(): Promise<TurnstileApi> {
  script ??= new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    el.async = true;
    el.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile")));
    el.onerror = () => {
      script = null;
      reject(new Error("turnstile"));
    };
    document.head.appendChild(el);
  });
  return script;
}

export function Turnstile({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const callback = useRef(onToken);
  callback.current = onToken;

  useEffect(() => {
    let id: string | null = null;
    let gone = false;
    load()
      .then((api) => {
        if (gone || !box.current) return;
        id = api.render(box.current, {
          sitekey: siteKey,
          action: "submit",
          theme: "dark",
          language: "uk",
          callback: (token: string) => callback.current(token),
          "expired-callback": () => callback.current(""),
          "error-callback": () => callback.current(""),
        });
      })
      .catch(() => box.current && (box.current.textContent = "Не вдалося завантажити перевірку «я не робот». Вимкніть блокувальник реклами для цього сайту й оновіть сторінку."));
    return () => {
      gone = true;
      if (id !== null) window.turnstile?.remove(id);
    };
  }, [siteKey]);

  return <div ref={box} className="turnstile" />;
}
