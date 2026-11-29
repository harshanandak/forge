import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  hasSecretPattern,
  redactSecretText,
} from "../../src/contract/errors.ts";
import { HOOK_PATHS } from "../../src/contract/hooks.ts";
import { HOST_KEY_PATTERN, HOST_KEY_PREFIX } from "../../src/contract/ids.ts";
import { a, fixture } from "../core/fixture.ts";
import { create } from "./admin-fixtures.ts";

setDefaultTimeout(30_000);
const timeout = 30_000;
const host = "127.0.0.1";
const basePath = "/hub";
const bin = fileURLToPath(new URL("../../bin/forge-hub.mjs", import.meta.url));
const observer = new URL("./serve-observer.fixture.mjs", import.meta.url).href;
type Route = keyof typeof HOOK_PATHS;

test("provisioned key reaches all three hooks through Node serve", async () => {
  const { config, db } = await fixture({
    basePath,
    allowedHosts: [host],
    slack: { mode: "off", buttons: false },
    hooks: { enabled: true },
    mcp: { enabled: false },
    people: [a],
    projects: [],
    doorbells: [],
  });
  const settings = join(config.dataDir, "settings.json");
  const credential = join(config.dataDir, "host-key");
  const ledger = join(config.dataDir, "hook-calls");
  await writeFile(settings, JSON.stringify(config));
  await writeFile(ledger, "");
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
  const env = { ...process.env, FORGE_HUB_TEST_LEDGER: ledger };
  const service = spawn("node", serve, { ...options, env });
  const lines = createInterface({ input: service.stdout });
  const closed = once(service, "close");
  let stderr = "";
  service.stderr.setEncoding("utf8").on("data", (part: string) => {
    stderr += part;
  });
  try {
    const ready: Promise<unknown[]> = once(lines, "line", { signal });
    const [port] = await Promise.race([
      ready,
      closed.then(() => {
        throw new Error(
          "Hub exited before listen\n" + redactSecretText(stderr),
        );
      }),
    ]);
    expect(typeof port === "string" && /^\d+$/.test(port)).toBe(true);
    const endpoint = "http://" + host + ":" + String(port) + basePath;
    const health = await fetch(endpoint + "/healthz", {
      signal,
      headers: { host },
    });
    expect(health.status).toBe(200);

    const mode = { host: "claude", hostSessionId: "fixture-session" };
    const inputs = {
      session: { ...mode, source: "startup" },
      mode,
      stop: { ...mode, text: "All done." },
    };
    async function send(route: Route, status = 200, auth = key, data?: string) {
      const body = data ?? JSON.stringify(inputs[route]);
      const res = await fetch(endpoint + HOOK_PATHS[route], {
        method: "POST",
        headers: {
          host,
          authorization: "Bearer " + auth,
          "content-type": "application/json",
        },
        body,
        signal,
      });
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(hasSecretPattern(text)).toBe(false);
      const reply = JSON.parse(text) as { result: Record<string, unknown> };
      const op = "hub.hook-" + route;
      expect(reply).toMatchObject({ op, ok: status === 200 });
      return reply;
    }
    const count = () =>
      db.prepare("SELECT COUNT(*) AS count FROM sessions").get()?.count;
    const wrong = HOST_KEY_PREFIX + "z".repeat(43);
    for (const route of ["session", "mode", "stop"] as const) {
      const invalid = JSON.stringify({ ...inputs[route], unexpected: true });
      for (const [status, code, auth, body] of [
        [401, "UNAUTHENTICATED", wrong],
        [400, "INPUT_INVALID", key, "{"],
        [400, "INPUT_INVALID", key, invalid],
      ] as const) {
        expect(await send(route, status, auth, body)).toMatchObject({
          error: { code },
        });
      }
    }
    expect(count()).toBe(0);
    expect(await readFile(ledger, "utf8")).toBe("");
    const { sessionId, mode: registeredMode } = (await send("session")).result;
    expect(typeof sessionId === "string" && /^ses_/.test(sessionId)).toBe(true);
    expect(registeredMode).toBe("normal");
    expect(count()).toBe(1);
    const registered = { sessionId, mode: "normal" };
    expect((await send("mode")).result).toMatchObject(registered);
    expect((await send("stop")).result).toEqual({ result: "skipped" });
    const expected = "hookSession\nhookMode\nhookStop\n";
    expect(await readFile(ledger, "utf8")).toBe(expected);
  } finally {
    lines.close();
    service.stdin.end();
    await closed;
  }
  expect(service.exitCode).toBe(0);
  expect(stderr.length).toBe(0);
});
