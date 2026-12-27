import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { unstable_startWorker } from "wrangler";
import { fakeGithub, mergePolicy } from "./pr-github.ts";

const aborted = new Map<
  string,
  ReturnType<typeof Promise.withResolvers<void>>
>();
const held = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const done = Promise.withResolvers<string>();
const updating = Promise.withResolvers<void>();
const resume = Promise.withResolvers<void>();
const updated = Promise.withResolvers<string>();
const github = fakeGithub({
  onFirstPull() {
    held.resolve();
    return release.promise;
  },
});
async function respond(req: IncomingMessage, res: ServerResponse) {
  if (req.url?.startsWith("/aborted/")) {
    aborted.get(req.url.slice("/aborted/".length))?.resolve();
    res.end();
    return;
  }
  if (req.url === "/hold") {
    updating.resolve();
    await resume.promise;
    res.end();
    return;
  }
  if (req.url?.startsWith("/done/")) {
    (req.url.includes("/close/") ? done : updated).resolve(req.url);
    res.end();
    return;
  }
  const answer = await github.respond("https://api.github.com" + req.url);
  res.writeHead(answer.status, { "content-type": "application/json" });
  res.end(await answer.text());
}
const server = createServer((req, res) => {
  void respond(req, res).catch((error: Error) => res.destroy(error));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(address && typeof address === "object");
const upstream = "http://127.0.0.1:" + address.port;
const key = () => randomBytes(32).toString("base64url");
const vars = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  FORGE_V3_PROJECTS: "a",
  ADMIN_TOKEN: key(),
  V3_SEAL_KEY: key(),
  GITHUB_REPOSITORY: "acme/forge",
  GITHUB_REPOSITORY_ID: "42",
  GITHUB_APP_ID: "11",
  GITHUB_APP_INSTALLATION_ID: "22",
  GITHUB_MERGE_POLICY: JSON.stringify(mergePolicy),
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
    modulusLength: 2048,
  }).privateKey.export({ format: "pem", type: "pkcs8" }),
};
try {
  const dev = await unstable_startWorker({
    config: join(import.meta.dirname, "../wrangler.test.jsonc"),
    entrypoint: join(import.meta.dirname, "disconnect-worker.ts"),
    build: { define: { LOCAL_GITHUB: JSON.stringify(upstream) } },
    bindings: Object.fromEntries(
      Object.entries(vars).map(([name, value]) => [
        name,
        { type: "plain_text", value },
      ]),
    ),
    dev: { persist: false, server: { port: 0 }, inspector: false },
  });
  try {
    const [event] = (await once(dev.raw, "reloadComplete")) as [
      { proxyData: { userWorkerUrl: { port: string } } },
    ];
    const base =
      "http://127.0.0.1:" + event.proxyData.userWorkerUrl.port + "/p/a/";
    let token = vars.ADMIN_TOKEN;
    async function call(route: string, body?: object) {
      const response = await fetch(base + route, {
        headers: {
          authorization: "Bearer " + token,
          ...(route === "test-v3"
            ? { "x-conformance-project": "a", "x-conformance-v3": "1" }
            : {}),
        },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text) as {
        value: {
          token: string;
          image: { outcome: Record<string, unknown>; head: number };
        };
        result: { status: string; title: string };
      };
    }
    await call("test-v3", {});
    token = (
      await call("devices", {
        device: "laptop",
        session: "fixture",
        ttlMs: 3600000,
      })
    ).value.token;
    const actor = { kind: "agent", id: "fixture" };
    const session = { id: "fixture" };
    const context = { actor, session, leaseGeneration: 1 };
    const id = "forge-1";
    await call("command", {
      op: "issue.create",
      requestId: "create",
      input: { title: "Before" },
      context: { actor },
    });
    await call("command", {
      op: "issue.claim",
      requestId: "claim",
      input: { id, ttlSeconds: 60 },
      context: { actor, session },
    });
    await call("command", {
      op: "issue.link",
      requestId: "link",
      input: {
        id,
        relation: "delivers",
        url: "https://github.com/acme/forge/pull/490",
      },
      context,
    });
    const before = (await call("test-v3")).value.image;
    async function disconnect(
      kind: string,
      input: object,
      waiting: Promise<void>,
    ) {
      const body = JSON.stringify({
        op: "issue." + kind,
        requestId: "disconnect-" + kind,
        input,
        context,
      });
      const socket = connect(Number(new URL(base).port), "127.0.0.1");
      socket.on("data", () =>
        assert.fail("Command answered before disconnect"),
      );
      socket.write(
        [
          "POST /p/a/command HTTP/1.1",
          "Host: localhost",
          "Authorization: Bearer " + token,
          "X-Disconnect: " + kind,
          "Content-Length: " + body.length,
          "",
          body,
        ].join("\r\n"),
      );
      await waiting;
      const observed = Promise.withResolvers<void>();
      aborted.set(kind, observed);
      socket.resetAndDestroy();
      await Promise.race([
        observed.promise,
        delay(1000, undefined, { ref: false }),
      ]);
    }
    await disconnect("close", { id, pr: 490 }, held.promise);
    release.resolve();
    const completion = await done.promise;
    const after = (await call("test-v3")).value.image;
    const show = await call("command", {
      op: "issue.show",
      requestId: "show",
      input: { id },
      context: { actor },
    });
    assert.equal(show.result.status, "open");
    assert.deepEqual(after.outcome, before.outcome);
    assert.equal(after.head, before.head);
    assert.equal(completion, "/done/close/true");
    await disconnect(
      "update",
      { id, expectRevision: 1, title: "After" },
      updating.promise,
    );
    resume.resolve();
    assert.equal(await updated.promise, "/done/update/true");
    const updatedIssue = await call("command", {
      op: "issue.show",
      requestId: "updated",
      input: { id },
      context: { actor },
    });
    assert.equal(updatedIssue.result.title, "After");
    console.log(
      "PASS disconnected close writes no receipt and ordinary update completes",
    );
  } finally {
    await dev.dispose();
  }
} finally {
  server.close();
}
