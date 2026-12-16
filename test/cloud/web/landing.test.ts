import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { escapeHtml, errorPage } from "../../../cloud/src/web/shell.ts";

setDefaultTimeout(15_000);
await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createConfiguredWorker } =
  await import("../../../cloud/src/adapters/workers-oauth/compose.ts");

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(root + path, "utf8");
const ORIGIN = "https://w.example";
const worker = createConfiguredWorker();
const get = (path: string, method = "GET") =>
  worker.fetch(new Request(ORIGIN + path, { method }), {} as never);

const CSP =
  "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; style-src 'self'; script-src 'self'; img-src 'self'";
const ALLOWED_URLS = new Set([
  "https://nodejs.org",
  "https://github.com/harshanandak/forge",
]);

function expectPageHeaders(reply: Response) {
  expect(reply.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(reply.headers.get("content-security-policy")).toBe(CSP);
  expect(reply.headers.get("x-content-type-options")).toBe("nosniff");
  expect(reply.headers.get("x-frame-options")).toBe("DENY");
  expect(reply.headers.get("referrer-policy")).toBe("same-origin");
  expect(reply.headers.get("cache-control")).toContain("public");
}

test("the landing page is HTML with the exact security headers", async () => {
  const reply = await get("/");
  expect(reply.status).toBe(200);
  expectPageHeaders(reply);
  const head = await get("/", "HEAD");
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(head.headers.get("content-security-policy")).toBe(CSP);
});

test("the landing page has no inline script, style or handler and one external host", async () => {
  const html = await (await get("/")).text();
  expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/i);
  expect(html).not.toMatch(/<style/i);
  expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  expect(html).not.toMatch(/\sstyle\s*=/i);
  const urls = new Set(html.match(/https?:\/\/[^\s"'<>)]+/g) ?? []);
  for (const url of urls) expect(ALLOWED_URLS.has(url)).toBe(true);
  expect(urls.has("https://nodejs.org")).toBe(true);
  const assets =
    (await (await get("/site/forge.css")).text()) +
    (await (await get("/site/landing.js")).text());
  expect(assets).not.toMatch(/https?:\/\//);
});

test("the landing page draws nothing: no illustration, glass, accordion or Docs link", async () => {
  const html = await (await get("/")).text();
  const css = await (await get("/site/forge.css")).text();
  for (const svg of html.match(/<svg[^>]*>/g) ?? [])
    expect(svg).toMatch(/^<svg class="icon" aria-hidden="true"/);
  expect((html.match(/<svg/g) ?? []).length).toBeLessThanOrEqual(2);
  expect(html).not.toMatch(/<(img|canvas|details|summary|iframe)/i);
  expect(css).not.toMatch(/backdrop-filter|blur\(/);
  expect(html).not.toMatch(/Docs|Sign in|Read the story/);
});

test("the landing page keeps the approved copy and the Node note", async () => {
  const html = await (await get("/")).text();
  expect(html).toContain("Many agents.");
  expect(html).toContain("Zero collisions.");
  expect(html).toContain(
    "Forge Cloud is in private beta; testers get an invite link.",
  );
  expect(html).toContain("Needs Git and Node 24.15+ (or Node 26)");
  expect(html).toContain('href="https://nodejs.org"');
  expect(html).toContain("Pause");
  for (const os of ["macOS", "Windows", "Linux"]) expect(html).toContain(os);
  expect(html).toContain('<link rel="stylesheet" href="/site/forge.css">');
  expect(html).toContain('<script src="/site/landing.js" defer></script>');
});

test("every command on the landing page is a real forge command", async () => {
  const html = await (await get("/")).text();
  const pkg = JSON.parse(read("package.json")) as {
    name: string;
    bin: Record<string, string>;
  };
  expect(Object.keys(pkg.bin)).toEqual(["forge"]);
  expect(html).toContain(`npm i -g ${pkg.name}`);
  const declared = [
    ...readdirSync(root + "src/blocks")
      .map((block) => `src/blocks/${block}/forge.block.json`)
      .filter((manifest) => existsSync(root + manifest))
      .map(read),
    read("src/core/config/operations.json"),
    read("src/core/catalog/operations.ts"),
  ].join("\n");
  const commands = [...html.matchAll(/\bforge ([a-z]+) ([a-z-]+)/g)].map(
    ([, noun, verb]) => `${noun}.${verb}`,
  );
  expect(commands.length).toBeGreaterThan(8);
  for (const op of new Set(commands)) expect(declared, op).toContain(`"${op}"`);
  expect(html).toContain("forge check gate --pr 42");
  expect(html).toContain("forge memory add --level project");
});

test("the landing page shows no version number", async () => {
  const html = await (await get("/")).text();
  expect(html).not.toMatch(/\bv?\d+\.\d+\.\d+\b/);
});

test("the stylesheet and script are served with their content types", async () => {
  const css = await get("/site/forge.css");
  expect(css.status).toBe(200);
  expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(css.headers.get("x-content-type-options")).toBe("nosniff");
  expect(css.headers.get("cache-control")).toContain("public");
  const js = await get("/site/landing.js");
  expect(js.status).toBe(200);
  expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(js.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await get("/site/forge.css", "HEAD")).status).toBe(200);
});

test("the stylesheet honours prefers-reduced-motion and the touch rules", async () => {
  const css = await (await get("/site/forge.css")).text();
  expect(css).toContain("prefers-reduced-motion: reduce");
  expect(css).toContain("hover: none");
  expect(css).toContain("--canvas: #0a0a0a");
});

test("no grid track can grow past the viewport on a phone", async () => {
  const css = await (await get("/site/forge.css")).text();
  expect(css).not.toMatch(/grid-template-columns:\s*(1fr|1fr 1fr)\s*[;}]/);
});

test("the script reads navigator.platform and respects reduced motion", async () => {
  const js = await (await get("/site/landing.js")).text();
  expect(js).toContain("navigator.platform");
  expect(js).toContain("prefers-reduced-motion");
});

test("the uninvited page is calm HTML with a copyable reason", async () => {
  const reply = await get("/uninvited");
  expect(reply.status).toBe(200);
  expectPageHeaders(reply);
  const html = await reply.text();
  expect(html).toMatch(/used, expired or not for this account/i);
  expect(html).toMatch(/ask the person who invited you for a new link/i);
  expect(html).toContain('data-copy="reason"');
  expect(html).not.toMatch(/<script(?![^>]*\ssrc=)|<style|\son[a-z]+\s*=/i);
});

test("the escape helper escapes all five characters", () => {
  expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
    "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
  );
  expect(escapeHtml("plain")).toBe("plain");
});

test("an error page escapes its text and is never cached", async () => {
  const reply = errorPage(
    410,
    "Gone <b>",
    "Link \"used\" & 'spent'",
    "Ask <someone>",
  );
  expect(reply.status).toBe(410);
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(reply.headers.get("content-security-policy")).toBe(CSP);
  const html = await reply.text();
  expect(html).toContain("Gone &lt;b&gt;");
  expect(html).toContain("Link &quot;used&quot; &amp; &#39;spent&#39;");
  expect(html).toContain("Ask &lt;someone&gt;");
  expect(html).not.toContain("<b>");
});

test("an unknown path keeps the JSON 404 envelope", async () => {
  for (const path of ["/nope", "/site/missing.css", "/site/", "/uninvited/x"]) {
    const reply = await get(path);
    expect(reply.status).toBe(404);
    expect(reply.headers.get("content-type")).toBe(
      "application/json;charset=utf-8",
    );
    expect(await reply.json()).toEqual({
      ok: false,
      error: {
        code: "UNKNOWN_COMMAND",
        message: "Routes are /p/<projectId>/<route>",
        retry: "never",
      },
    });
  }
});

test("project routes are unchanged", async () => {
  const reply = await get("/p/a/status");
  expect(reply.status).toBe(401);
  expect(await reply.json()).toEqual({
    ok: false,
    error: {
      code: "AUTH_REQUIRED",
      message: "A bearer token is required",
      retry: "never",
    },
  });
});

test("a write to a page route is refused with Allow", async () => {
  for (const path of ["/", "/uninvited", "/site/forge.css"]) {
    const reply = await get(path, "POST");
    expect(reply.status).toBe(405);
    expect(reply.headers.get("allow")).toBe("GET, HEAD");
  }
});

test("the site never answers an app route, by path or traversal", async () => {
  const paths = [
    "/device",
    "/device/approve",
    "/callback",
    "/authorize",
    "/oauth/token",
    "/register",
    "/.well-known/oauth-authorization-server",
    "/app",
    "/app/sign-in",
    "/promote-approval",
    "/p/a/status",
    "/site/../device",
  ];
  for (const path of paths) {
    for (const method of ["GET", "POST"] as const) {
      const reply = await get(path, method);
      expect(reply.headers.get("content-security-policy")).not.toBe(CSP);
      expect(await reply.text()).not.toContain("Many agents.");
      expect(
        reply.status === 405 && reply.headers.get("allow") === "GET, HEAD",
      ).toBe(false);
    }
  }
  for (const path of ["/uninvited", "/site/forge.css", "/site/landing.js"]) {
    expect(await (await get(path, "HEAD")).text()).toBe("");
  }
});
