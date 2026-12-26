import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Install } from "./pages/Install";
import { Mcp } from "./pages/Mcp";
import { Translators } from "./pages/Translators";

// The pages of instructions as HTML, made at build time (../prerender.ts) for crawlers that do not
// run JS: the Worker puts it inside #root (worker/src/seo.ts). Only pages that need nothing from the
// API or the browser to render.
const PAGES: Record<string, ReactElement> = {
  "/install": <Install />,
  "/translators": <Translators />,
  "/mcp": <Mcp />,
};

export function prerender(): Record<string, string> {
  return Object.fromEntries(Object.entries(PAGES).map(([path, page]) => [path, withoutEmail(renderToStaticMarkup(page))]));
}

// The address stays in the page React draws: here it would only feed spam bots.
function withoutEmail(html: string): string {
  return html.replace(/<a [^>]*href="mailto:[^>]*>.*?<\/a>/gs, "");
}
