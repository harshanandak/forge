import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";

const timeout = 10_000;
const limit = 1024 * 1024;
const fixture = fileURLToPath(
  new URL("./listener.fixture.mjs", import.meta.url),
);

async function withListener(
  run: (
    url: URL,
    events: string[],
    nextEvent: () => Promise<unknown>,
  ) => Promise<void>,
  mode = "",
) {
  const child = spawn("node", [fixture, mode], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    windowsHide: true,
  });
  const closed = once(child, "close");
  const nextEvent = () =>
    once(child, "message", { signal: AbortSignal.timeout(3000) }).then(
      ([message]: unknown[]) => message,
    );
  const events: string[] = [];
  child.on("message", (message: unknown) => {
    if (typeof message === "string" && !message.startsWith("http:"))
      events.push(message);
  });
  try {
    const url = await Promise.race([nextEvent(), closed.then(() => undefined)]);
    if (typeof url !== "string")
      throw new Error("Board fixture did not start.");
    await run(new URL(url), events, nextEvent);
  } finally {
    child.kill();
    await closed;
  }
}

function exchange(
  url: URL,
  fields: string[],
  path = "/",
  body?: Buffer,
  end = true,
  method = body ? "POST" : "GET",
) {
  return new Promise<{
    status: number | undefined;
    body: unknown;
    headers: Record<string, string | string[] | undefined>;
  }>((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        path,
        headers: fields,
        setHost: false,
        signal: AbortSignal.timeout(3000),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          try {
            resolve({
              status: res.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString()) as unknown,
              headers: res.headers,
            });
          } catch (err) {
            reject(err instanceof Error ? err : new Error("Invalid JSON."));
          }
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    if (end) req.end();
  });
}

test(
  "requires exactly one allow-listed raw Host",
  () =>
    withListener(async (url) => {
      for (const headers of [
        [],
        ["Host", "other.test"],
        ["Host", url.host, "HOST", url.host],
      ])
        expect((await exchange(url, headers)).status).toBe(403);
      expect((await exchange(url, ["Host", url.host])).status).toBe(200);
    }),
  timeout,
);

test(
  "uses the caller's explicit Host allowlist",
  () =>
    withListener(async (url) => {
      expect((await exchange(url, ["Host", "BOARD.TEST"])).status).toBe(200);
      expect((await exchange(url, ["Host", url.host])).status).toBe(403);
    }, "allowlist"),
  timeout,
);

test(
  "rejects every Origin before dispatch and emits no CORS headers",
  () =>
    withListener(async (url, events) => {
      for (const origin of ["null", "", "https://board.test"]) {
        const result = await exchange(url, [
          "Host",
          url.host,
          "Origin",
          origin,
        ]);
        expect(result.status, origin).toBe(403);
        expect(
          Object.keys(result.headers).some((key) =>
            key.startsWith("access-control-"),
          ),
        ).toBe(false);
      }
      expect(events).toEqual([]);
    }),
  timeout,
);

test(
  "checks origin-form targets and literal or encoded dot segments",
  () =>
    withListener(async (url, events) => {
      for (const target of [
        "http://board.test/",
        "//board.test/",
        "/../x",
        "/a/.%2E/x",
        "/a/%",
        "/a#fragment",
      ])
        expect(
          (await exchange(url, ["Host", url.host], target)).status,
          target,
        ).toBe(400);
      expect(events).toEqual([]);
    }),
  timeout,
);

test(
  "passes the exact validated target and filters forwarding headers",
  () =>
    withListener(async (url) => {
      const result = await exchange(
        url,
        [
          "Host",
          url.host,
          "Forwarded",
          "host=other.test",
          "X-FoRwArDeD-Host",
          "other.test",
          "X-Forwarded-Proto",
          "https",
          "X-Forwarded-Other",
          "spoof",
          "X-Trace",
          "preserved",
        ],
        "/messages?tag=%2F&tag=%25",
      );
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        origin: url.origin,
        target: "/messages?tag=%2F&tag=%25",
        headers: { host: url.host, "x-trace": "preserved" },
      });
      for (const key of [
        "forwarded",
        "x-forwarded-host",
        "x-forwarded-proto",
        "x-forwarded-other",
      ])
        expect(result.body).not.toHaveProperty(`headers.${key}`);
    }),
  timeout,
);

test(
  "counts raw header fields including repeated names",
  () =>
    withListener(async (url) => {
      const headers = [
        "Host",
        url.host,
        "Connection",
        "close",
        ...Array.from({ length: 998 }, () => ["X", "1"]).flat(),
      ];
      expect((await exchange(url, headers)).status).toBe(200);
      const refused = await exchange(url, [...headers, "X", "1"]);
      expect(refused.status).toBe(431);
    }),
  timeout,
);

test(
  "refuses a declared oversized body before upload",
  () =>
    withListener(async (url, events) => {
      const result = await exchange(
        url,
        [
          "Host",
          url.host,
          "Content-Length",
          String(limit + 1),
          "Expect",
          "100-continue",
        ],
        "/",
        undefined,
        true,
        "POST",
      );
      expect(result).toMatchObject({
        status: 413,
        body: { error: { code: "too_large" } },
      });
      expect(events).toEqual([]);
    }),
  timeout,
);

test(
  "refuses an oversized chunked upload before its terminating chunk",
  () =>
    withListener(async (url, events) => {
      const result = await exchange(
        url,
        ["Host", url.host, "Transfer-Encoding", "chunked"],
        "/",
        Buffer.alloc(limit + 1),
        false,
      );
      expect(result).toMatchObject({
        status: 413,
        body: { error: { code: "too_large" } },
      });
      expect(events).toEqual([]);
    }),
  timeout,
);

test(
  "passes the full bytes at the exact chunked-body limit",
  () =>
    withListener(async (url) => {
      const body = Buffer.alloc(limit, 0xa7);
      const result = await exchange(
        url,
        ["Host", url.host, "Transfer-Encoding", "chunked"],
        "/",
        body,
      );
      expect(result).toMatchObject({
        status: 200,
        body: { digest: createHash("sha256").update(body).digest("hex") },
      });
    }),
  timeout,
);

test(
  "drops a partial upload without dispatch",
  () =>
    withListener(async (url, events, nextEvent) => {
      const socket = createConnection({
        host: url.hostname,
        port: Number(url.port),
      });
      const closed = once(socket, "close");
      await once(socket, "connect");
      socket.end(
        `POST / HTTP/1.1\r\nHost: ${url.host}\r\nContent-Length: 2\r\n\r\na`,
      );
      socket.resume();
      await closed;
      const healthy = nextEvent();
      expect((await exchange(url, ["Host", url.host])).status).toBe(200);
      expect(await healthy).toBe("dispatched");
      expect(events).toEqual(["dispatched"]);
    }),
  timeout,
);

test(
  "signals a dispatched handler on disconnect",
  () =>
    withListener(async (url, _events, nextEvent) => {
      const waiting = nextEvent();
      const req = request(url, { path: "/wait" });
      req.on("error", () => {});
      req.end();
      expect(await waiting).toBe("waiting");
      const aborted = nextEvent();
      req.destroy();
      await expect(aborted).resolves.toBe("aborted");
    }),
  timeout,
);

test(
  "the built Forge CLI exposes no board serve command",
  () => {
    const bin = fileURLToPath(
      new URL("../../../dist/bin/forge.js", import.meta.url),
    );
    const result = spawnSync("node", [bin, "board", "serve", "--help"], {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("No matching commands.");
  },
  timeout,
);
