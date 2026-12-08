const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

export const STYLESHEET = "/site/forge.css";
export const SCRIPT = "/site/landing.js";

export function pageHeaders(cache = "public, max-age=300, must-revalidate") {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy":
      "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; style-src 'self'; script-src 'self'; img-src 'self'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "Cache-Control": cache,
  };
}

export interface Page {
  title: string;
  description: string;
  main: string;
  footer?: string;
  script?: string;
}

export const page = ({
  title,
  description,
  main,
  footer = "",
  script = SCRIPT,
}: Page) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="description" content="${escapeHtml(description)}"><title>${escapeHtml(title)}</title><link rel="stylesheet" href="${STYLESHEET}"><script src="${script}" defer></script></head><body><header class="bar"><a class="mark" href="/"><span class="glyph" aria-hidden="true"></span>forge</a></header><main>${main}</main>${footer}</body></html>`;

export function htmlReply(
  method: string,
  html: string,
  status = 200,
  cache?: string,
) {
  return new Response(method === "HEAD" ? null : html, {
    status,
    headers: pageHeaders(cache),
  });
}

export const errorPage = (
  status: number,
  title: string,
  message: string,
  nextStep: string,
) =>
  htmlReply(
    "GET",
    page({
      title: `${title} · Forge`,
      description: message,
      main: `<section class="wrap calm"><h1 class="h-lg">${escapeHtml(title)}</h1><p class="lede">${escapeHtml(message)}</p><p class="note">${escapeHtml(nextStep)}</p></section>`,
    }),
    status,
    "no-store",
  );
