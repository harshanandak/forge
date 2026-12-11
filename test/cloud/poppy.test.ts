import { expect, test } from "bun:test";
import { poppyRoute } from "../../cloud/src/poppy.ts";
import { createWorker } from "../../cloud/src/worker.ts";

const ORIGIN = "https://w.example";
const ENDPOINT = "https://clerk.ci.test/v1/poppy/browser_sessions";

const poppyRequest = (method = "GET"): Request =>
  new Request(`${ORIGIN}/.well-known/poppy.json`, { method });

test("poppy.json is 404 when the browser session endpoint is unset", async () => {
  const worker = createWorker();
  const response = await worker.fetch(poppyRequest(), {} as never);
  expect(response.status).toBe(404);
  expect(poppyRoute(poppyRequest(), {})?.status).toBe(404);
}, 5_000);

test("poppy.json POST and HEAD are 404 when the browser session endpoint is unset", async () => {
  const worker = createWorker();
  for (const method of ["POST", "HEAD"]) {
    const response = await worker.fetch(poppyRequest(method), {} as never);
    expect(response.status).toBe(404);
  }
}, 5_000);

test("poppy.json is 404 when the browser session endpoint is not an absolute https URL", async () => {
  const worker = createWorker();
  for (const endpoint of [
    "",
    "not-a-url",
    "/v1/poppy/browser_sessions",
    "http://clerk.ci.test/v1/poppy/browser_sessions",
    "https://user@clerk.ci.test/v1/poppy/browser_sessions",
    "https://clerk.ci.test/v1/poppy/browser_sessions?x=1",
    "https://clerk.ci.test/v1/poppy/browser_sessions?",
    "https://clerk.ci.test/v1/poppy/browser_sessions#",
    "https://clerk.ci.test",
  ]) {
    const response = await worker.fetch(poppyRequest(), {
      POPPY_BROWSER_SESSION_ENDPOINT: endpoint,
    } as never);
    expect(response.status).toBe(404);
  }
}, 5_000);

test("poppy.json serves only the browser-session document with the configured endpoint", async () => {
  const worker = createWorker();
  const response = await worker.fetch(poppyRequest(), {
    POPPY_BROWSER_SESSION_ENDPOINT: ENDPOINT,
  } as never);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("application/json");
  expect(response.headers.get("Cache-Control")).toBe(
    "public, max-age=300, must-revalidate",
  );
  expect(await response.json()).toEqual({
    protocol_version: "1.0",
    organization: { name: "Forge", domain: "w.example" },
    web: { browser_session_endpoint: ENDPOINT },
  });
}, 5_000);

test("poppy.json answers HEAD with headers and no body", async () => {
  const worker = createWorker();
  const response = await worker.fetch(poppyRequest("HEAD"), {
    POPPY_BROWSER_SESSION_ENDPOINT: ENDPOINT,
  } as never);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("application/json");
  expect(await response.text()).toBe("");
}, 5_000);

test("poppy.json refuses POST with 405", async () => {
  const worker = createWorker();
  const response = await worker.fetch(poppyRequest("POST"), {
    POPPY_BROWSER_SESSION_ENDPOINT: ENDPOINT,
  } as never);
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET, HEAD");
}, 5_000);

test("poppy.json is 404 for a non-canonical https endpoint without //", () => {
  for (const endpoint of [
    "https:clerk.ci.test/v1/poppy/browser_sessions",
    "https:/clerk.ci.test/v1/poppy/browser_sessions",
  ]) {
    expect(
      poppyRoute(poppyRequest(), {
        POPPY_BROWSER_SESSION_ENDPOINT: endpoint,
      })?.status,
    ).toBe(404);
  }
}, 5_000);

test("other paths are not intercepted by the poppy route", () => {
  expect(
    poppyRoute(new Request(`${ORIGIN}/p/a/status`), {
      POPPY_BROWSER_SESSION_ENDPOINT: ENDPOINT,
    }),
  ).toBeUndefined();
}, 5_000);
