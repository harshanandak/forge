import { expect, mock, test } from "bun:test";

await mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { createConfiguredWorker } =
  await import("../../../cloud/src/adapters/workers-oauth/compose.ts");

const ORIGIN = "https://w.example";
const worker = createConfiguredWorker();

async function send(path: string, method = "GET") {
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method }),
    {} as never,
  );
  return {
    status: response.status,
    text: await response.text(),
    headers: response.headers,
  };
}

test("GET and HEAD serve the invite page with the strict invite policy", async () => {
  const page = await send("/invite");
  expect(page.status).toBe(200);
  expect(page.text).toContain("You're invited");
  expect(page.text).toContain(
    '<form id="invite-form" method="post" action="/invite">',
  );
  expect(page.text).toContain('type="hidden" name="secret"');
  expect(page.text).toContain('<script src="/site/invite.js" defer></script>');
  expect(page.text).not.toMatch(/<script(?![^>]*\ssrc=)/i);
  expect(page.text).not.toMatch(/\son[a-z]+\s*=/i);
  const head = await send("/invite", "HEAD");
  expect([head.status, head.text]).toEqual([200, ""]);
  for (const reply of [page, head]) {
    const policy = reply.headers.get("content-security-policy")!;
    expect(policy).not.toContain("form-action");
    expect(policy).not.toContain("unsafe-inline");
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("style-src 'self'");
    expect(reply.headers.get("referrer-policy")).toBe("no-referrer");
    expect(reply.headers.get("cache-control")).toBe("no-store");
  }
}, 30_000);

test("every other method on the invite page is 405 with the allowed set", async () => {
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const refused = await send("/invite", method);
    expect(refused.status).toBe(405);
    expect(refused.headers.get("allow")).toBe("GET, HEAD, POST");
    expect(refused.text).toContain("method_not_allowed");
  }
}, 30_000);

test("the invite script asset is GET and HEAD only", async () => {
  const script = await send("/site/invite.js");
  expect(script.status).toBe(200);
  expect(script.text).toContain("location.hash");
  expect(script.text).toContain("history.replaceState");
  expect(script.text).toContain("form.submit()");
  const head = await send("/site/invite.js", "HEAD");
  expect([head.status, head.text]).toEqual([200, ""]);
  const refused = await send("/site/invite.js", "POST");
  expect(refused.status).toBe(405);
  expect(refused.headers.get("allow")).toBe("GET, HEAD");
}, 30_000);
