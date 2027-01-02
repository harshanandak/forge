import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { removeQuietly } from "../spawn-budget.ts";

const blockDir = resolve(import.meta.dirname, "../../examples/artifact-page");
const serverPath = join(blockDir, "server.mjs");

interface RpcReply {
  readonly id: number;
  readonly error?: { readonly code: number; readonly message: string };
  readonly result?: {
    readonly isError?: boolean;
    readonly content?: readonly { readonly text?: string }[];
    readonly structuredContent?: Record<string, unknown>;
    readonly tools?: readonly {
      readonly name: string;
      readonly inputSchema: unknown;
    }[];
  };
}

interface HttpReply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function sendHttp(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<HttpReply> {
  const target = new URL(url);
  return new Promise((done, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: `${target.pathname}${target.search}`,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function startServer(pageDir: string) {
  const child = spawn(process.execPath, [serverPath], {
    env: {
      PATH: process.env["PATH"],
      ARTIFACT_PAGE_DIR: pageDir,
      ...(process.env["SystemRoot"]
        ? { SystemRoot: process.env["SystemRoot"] }
        : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let nextId = 0;
  const pending = new Map<number, (reply: RpcReply) => void>();
  const urlWaiters: ((url: string) => void)[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line) as RpcReply;
    const resolveCall = pending.get(msg.id);
    if (resolveCall) {
      pending.delete(msg.id);
      resolveCall(msg);
    }
  });
  createInterface({ input: child.stderr }).on("line", (line) => {
    try {
      const ev = JSON.parse(line) as { event?: string; url?: string };
      if (ev.event === "artifact_page_open" && typeof ev.url === "string") {
        while (urlWaiters.length > 0) urlWaiters.shift()!(ev.url);
      }
    } catch {
      return;
    }
  });
  const call = (method: string, params?: Record<string, unknown>) =>
    new Promise<RpcReply>((done) => {
      const id = ++nextId;
      pending.set(id, done);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  const tool = (name: string, args: Record<string, unknown>) =>
    call("tools/call", { name, arguments: args });
  const waitUrl = () =>
    new Promise<string>((done) => {
      urlWaiters.push(done);
    });
  const exited = new Promise<number | null>((done) => {
    child.once("exit", (code) => done(code));
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      const killed = child.kill("SIGTERM");
      if (!killed && child.exitCode === null) child.kill();
    }
    await exited;
  };
  return { child, call, tool, waitUrl, exited, stop };
}

async function expectPortClosed(url: string) {
  let refused = false;
  try {
    await sendHttp(url);
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
}

test("artifact-page enforces schemas, versioning, link safety, revocation, and loopback HTTP security", async () => {
  const root = mkdtempSync(join(tmpdir(), "artifact-page-test-"));
  const srv = startServer(root);
  try {
    const init = await srv.call("initialize", {
      protocolVersion: "2024-11-05",
    });
    expect(init.result).toBeDefined();

    const listed = await srv.call("tools/list");
    const schemaFiles = [
      ["publish_page", "publish.input.schema.json"],
      ["patch_page", "patch.input.schema.json"],
      ["open_page", "open.input.schema.json"],
      ["answer_page", "answer.input.schema.json"],
      ["revoke_page", "revoke.input.schema.json"],
    ] as const;
    for (const [name, file] of schemaFiles) {
      const entry = listed.result?.tools?.find((t) => t.name === name);
      expect(entry?.inputSchema).toEqual(
        JSON.parse(readFileSync(join(blockDir, file), "utf8")),
      );
    }

    const badLink = await srv.tool("publish_page", {
      title: "Unsafe",
      kind: "plan",
      data: [
        {
          type: "link",
          label: "Click",
          url: "javascript:alert(1)",
        },
      ],
    });
    expect(badLink.result?.isError).toBe(true);

    const scriptText = "</script><script>alert(1)</script>";
    const pub = await srv.tool("publish_page", {
      title: `Plan ${scriptText}`,
      kind: "decisions",
      data: [
        { type: "heading", text: "Overview", level: 2 },
        { type: "paragraph", text: scriptText },
        { type: "list", ordered: true, items: ["first", "second"] },
        {
          type: "table",
          headers: ["Col A", "Col B"],
          rows: [["1", "2"]],
        },
        { type: "link", label: "Docs", url: "https://example.org/docs" },
        {
          type: "choice",
          id: "pick",
          prompt: "Choose one",
          mode: "single",
          options: [
            { value: "ship", label: "Ship" },
            { value: "hold", label: "Hold" },
          ],
        },
      ],
    });
    expect(pub.result?.isError).toBeUndefined();
    const pageId = String(pub.result?.structuredContent?.["pageId"]);
    expect(pub.result?.structuredContent?.["version"]).toBe(1);

    const badPatchLink = await srv.tool("patch_page", {
      pageId,
      baseVersion: 1,
      data: [{ type: "link", label: "Bad", url: "javascript:void(0)" }],
    });
    expect(badPatchLink.result?.isError).toBe(true);

    const patched = await srv.tool("patch_page", {
      pageId,
      baseVersion: 1,
      data: [
        { type: "paragraph", text: scriptText },
        {
          type: "choice",
          id: "pick",
          prompt: "Choose one",
          mode: "single",
          options: [
            { value: "ship", label: "Ship" },
            { value: "hold", label: "Hold" },
          ],
        },
      ],
    });
    expect(patched.result?.structuredContent?.["version"]).toBe(2);

    const stale = await srv.tool("patch_page", {
      pageId,
      baseVersion: 1,
      data: [{ type: "paragraph", text: "stale" }],
    });
    expect(stale.result?.isError).toBe(true);
    const stored = JSON.parse(
      readFileSync(join(root, `${pageId}.json`), "utf8"),
    ) as { version: number; data: { text?: string }[] };
    expect(stored.version).toBe(2);
    expect(stored.data[0]?.text).toBe(scriptText);

    const urlPromise = srv.waitUrl();
    const openPromise = srv.tool("open_page", { pageId, timeoutMs: 15_000 });
    const url = await urlPromise;
    const parsed = new URL(url);
    expect(parsed.hostname).toBe("127.0.0.1");
    const origin = `http://${parsed.host}`;
    const answerUrl = `${url}/answer`;

    const wrongHost = await sendHttp(url, {
      headers: { Host: "evil.example" },
    });
    expect(wrongHost.status).toBe(421);

    const wrongToken = await sendHttp(`${origin}/p/wrong-token`);
    expect(wrongToken.status).toBe(403);

    const htmlRes = await sendHttp(url);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers["cache-control"]).toBe("no-store");
    const csp = String(htmlRes.headers["content-security-policy"] ?? "");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'nonce-");
    expect(csp).not.toContain("unsafe-inline");
    expect(htmlRes.body).not.toContain(scriptText);
    expect(htmlRes.body).toContain("\\u003c/script");
    expect(htmlRes.body).not.toMatch(/\son[a-z]+=/i);

    const otherOrigin = await sendHttp(answerUrl, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ version: 2, choices: { pick: "ship" } }),
    });
    expect(otherOrigin.status).toBe(403);

    const missingOrigin = await sendHttp(answerUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: 2, choices: { pick: "ship" } }),
    });
    expect(missingOrigin.status).toBe(403);

    const oversized = await sendHttp(answerUrl, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pad: "x".repeat(20_000) }),
    });
    expect(oversized.status).toBe(413);

    const validPost = sendHttp(answerUrl, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ version: 2, choices: { pick: "ship" } }),
    });
    const secondPost = sendHttp(answerUrl, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ version: 2, choices: { pick: "hold" } }),
    });
    const postStatuses = (await Promise.all([validPost, secondPost]))
      .map((r) => r.status)
      .sort((a, b) => a - b);
    expect(postStatuses).toEqual([200, 409]);

    const opened = await openPromise;
    expect(opened.result?.structuredContent).toMatchObject({
      pageId,
      status: "answered",
      version: 2,
    });
    await expectPortClosed(url);

    const secondAnswer = await srv.tool("answer_page", {
      pageId,
      choices: { pick: "hold" },
    });
    expect(secondAnswer.result?.isError).toBe(true);

    const revoked = await srv.tool("revoke_page", { pageId });
    expect(revoked.result?.structuredContent?.["status"]).toBe("revoked");
    const revokedAgain = await srv.tool("revoke_page", { pageId });
    expect(revokedAgain.result?.structuredContent?.["status"]).toBe("revoked");
    expect(
      (
        await srv.tool("patch_page", {
          pageId,
          baseVersion: 2,
          data: [],
        })
      ).result?.isError,
    ).toBe(true);
    expect(
      (
        await srv.tool("answer_page", {
          pageId,
          choices: {},
        })
      ).result?.isError,
    ).toBe(true);
    expect((await srv.tool("open_page", { pageId })).result?.isError).toBe(
      true,
    );
    expect(readdirSync(root).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  } finally {
    await srv.stop();
    removeQuietly(root);
  }
}, 45_000);

test("stopping an open page process leaves no listener behind", async () => {
  const root = mkdtempSync(join(tmpdir(), "artifact-page-stop-"));
  const srv = startServer(root);
  try {
    const pub = await srv.tool("publish_page", {
      title: "Stop check",
      kind: "report",
      data: [{ type: "paragraph", text: "hello" }],
    });
    const pageId = String(pub.result?.structuredContent?.["pageId"]);
    const urlPromise = srv.waitUrl();
    void srv.tool("open_page", { pageId, timeoutMs: 30_000 });
    const url = await urlPromise;
    const before = await sendHttp(url);
    expect(before.status).toBe(200);
    await srv.stop();
    expect(srv.child.exitCode !== null || srv.child.signalCode !== null).toBe(
      true,
    );
    await expectPortClosed(url);
  } finally {
    await srv.stop();
    removeQuietly(root);
  }
}, 30_000);
