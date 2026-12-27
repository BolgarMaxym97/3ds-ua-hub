import { useState } from "react";

// A command or a config with a button that copies it.
export function Snippet({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    });
  return (
    <div className="snippet">
      <pre className="mono small">{text}</pre>
      <button type="button" className="button button--ghost button--small" onClick={copy}>
        {copied ? "Скопійовано" : "Копіювати"}
      </button>
    </div>
  );
}
