import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hasSecretPattern } from "../../src/contract/errors.ts";
import { HOOK_PATHS } from "../../src/contract/hooks.ts";
import { HOST_KEY_PATTERN, HOST_KEY_PREFIX } from "../../src/contract/ids.ts";
import { a, fixture } from "../core/fixture.ts";
import { create } from "./admin-fixtures.ts";

const timeout = 30_000;
setDefaultTimeout(timeout);
const host = "127.0.0.1";
const basePath = "/hub";
const bin = fileURLToPath(new URL("../../bin/forge-hub.mjs", import.meta.url));
const observer = fileURLToPath(
  new URL("./serve-observer.fixture.mjs", import.meta.url),
);

test("provisioned key reaches all three hooks through Node serve", async () => {
  const { config, db } = await fixture({
    basePath,
    listen: { host, port: 3775 },
    allowedHosts: [host],
    chat: { adapter: "off" },
    slack: { mode: "off", buttons: false },
    hooks: { enabled: true },
    mcp: { enabled: false },
    people: [a],
    projects: [],
    doorbells: [],
  });
  const settings = join(config.dataDir, "settings.json");
  const credential = join(config.dataDir, "host-key");
  await writeFile(settings, JSON.stringify(config));
  const args = [...create("host", credential), "--config", settings];
  const options = { timeout, windowsHide: true };
  const created = spawnSync("node", [bin, ...args], {
    ...options,
    encoding: "utf8",
  });
  if (created.error) throw created.error;
  expect(hasSecretPattern(created.stdout + created.stderr)).toBe(false);
  expect(created.status).toBe(0);
  const key = (await readFile(credential, "utf8")).trimEnd();
  expect(HOST_KEY_PATTERN.test(key)).toBe(true);

  const signal = AbortSignal.timeout(timeout);
  const serve = ["--import", observer, bin, "serve", "--config", settings];
  const service = spawn("node", serve, options);
  const lines = createInterface({ input: service.stdout });
  const closed = once(service, "close");
  let stderrBytes = 0;
  service.stderr.setEncoding("utf8").on("data", (part: string) => {
    stderrBytes += part.length;
  });
  try {
    const ready: Promise<unknown[]> = once(lines, "line", { signal });
    const [port] = await Promise.race([
      ready,
      closed.then(() => {
        throw new Error("Hub exited before listen");
      }),
    ]);
    expect(typeof port === "string" && /^\d+$/.test(port)).toBe(true);
    const origin = "http://" + host + ":" + String(port);
    const health = await fetch(origin + basePath + "/healthz", {
      signal,
      headers: { host },
    });
    expect(health.status).toBe(200);

    const post = (route: keyof typeof HOOK_PATHS, auth: string, body: string) =>
      fetch(origin + basePath + HOOK_PATHS[route], {
        method: "POST",
        headers: {
          host,
          authorization: "Bearer " + auth,
          "content-type": "application/json",
        },
        body,
        signal,
      });
    const mode = { host: "claude", hostSessionId: "fixture-session" };
    const inputs = {
      session: { ...mode, source: "startup" },
      mode,
      stop: { ...mode, text: "All done." },
    };
    const count = () =>
      db.prepare("SELECT COUNT(*) AS count FROM sessions").get()?.count;
    const wrong = HOST_KEY_PREFIX + "z".repeat(43);
    for (const route of ["session", "mode", "stop"] as const) {
      const schemaInvalid = { ...inputs[route], unexpected: true };
      for (const [auth, body, status, code] of [
        [wrong, JSON.stringify(inputs[route]), 401, "UNAUTHENTICATED"],
        [key, "{", 400, "INPUT_INVALID"],
        [key, JSON.stringify(schemaInvalid), 400, "INPUT_INVALID"],
      ] as const) {
        const response = await post(route, auth, body);
        expect(response.status).toBe(status);
        const text = await response.text();
        expect(hasSecretPattern(text)).toBe(false);
        expect(JSON.parse(text)).toMatchObject({
          op: "hub.hook-" + route,
          ok: false,
          error: { code },
        });
      }
    }
    expect(count()).toBe(0);
    async function succeeded(route: keyof typeof inputs) {
      const response = await post(route, key, JSON.stringify(inputs[route]));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(hasSecretPattern(text)).toBe(false);
      const body = JSON.parse(text) as { result: Record<string, unknown> };
      expect(body).toMatchObject({ op: "hub.hook-" + route, ok: true });
      return body.result;
    }
    const registration = await succeeded("session");
    const { sessionId, mode: registeredMode } = registration;
    expect(typeof sessionId === "string" && /^ses_/.test(sessionId)).toBe(true);
    expect(registeredMode).toBe("normal");
    expect(count()).toBe(1);
    expect(await succeeded("mode")).toMatchObject({
      sessionId,
      mode: "normal",
    });
    expect(await succeeded("stop")).toEqual({ result: "skipped" });
  } finally {
    lines.close();
    service.stdin.end();
    await closed;
  }
  expect(service.exitCode).toBe(0);
  expect(stderrBytes).toBe(0);
});
