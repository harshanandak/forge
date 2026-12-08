import { css } from "./css.ts";
import { js } from "./js.ts";
import { landing, uninvited } from "./landing.ts";
import { INVITE_SCRIPT, inviteScript } from "./invite.ts";
import { errorPage, htmlReply } from "./shell.ts";

const CACHE = "public, max-age=300, must-revalidate";
const asset = (type: string, body: string) => (method: string) =>
  new Response(method === "HEAD" ? null : body, {
    headers: {
      "Content-Type": type,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": CACHE,
    },
  });
const routes = new Map<string, (method: string) => Response>([
  ["/", (method) => htmlReply(method, landing())],
  ["/uninvited", (method) => htmlReply(method, uninvited())],
  ["/site/forge.css", asset("text/css; charset=utf-8", css)],
  ["/site/landing.js", asset("text/javascript; charset=utf-8", js)],
  [INVITE_SCRIPT, asset("text/javascript; charset=utf-8", inviteScript)],
]);

export function siteResponse({ url, method }: Request) {
  const route = routes.get(new URL(url).pathname);
  if (!route) return;
  if (method === "GET" || method === "HEAD") return route(method);
  const reply = errorPage(
    405,
    "Method not allowed",
    "This page can only be read.",
    "Use GET or HEAD.",
  );
  reply.headers.set("Allow", "GET, HEAD");
  return reply;
}
