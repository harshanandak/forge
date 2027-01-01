import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import * as sqlite from "../../src/adapters/store-sqlite/index.ts";
import * as http from "../../src/adapters/http/index.ts";
import { spyOn } from "bun:test";
import * as io from "../../src/adapters/fs/durable-io.ts";
import * as backup from "../../src/assembly/serve/backup.ts";
import * as servers from "../../src/serve/server.ts";
import { homeMachine } from "../../src/assembly/serve/home-machine.ts";
import { acquireSqliteLock } from "../../src/adapters/store-sqlite/index.ts";
import * as processes from "../../src/adapters/process/index.ts";
import { processStartTime } from "../../src/adapters/process/index.ts";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveUp } from "../../src/assembly/serve/commands.ts";
import { service } from "./approval-service.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { OperationDeclaration } from "../../src/generated/types.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import inputSchema from "../../src/blocks/serve/schemas/up-input.json" with { type: "json" };
const target: McpCandidate = {
  op: "serve.up",
  admitted: true,
  declaration: manifest.operations[
    "serve.up"
  ] as unknown as OperationDeclaration,
  docs: { title: "serve.up", summary: "Start" },
  inputSchema,
};

const root = process.env.HOME!;
const input = JSON.parse(process.argv.at(-1)!) as Record<string, unknown>;
const controller = new AbortController();
const mode = process.env.TEST_MODE!;
if (mode.startsWith("foreground-") && mode.endsWith("-plain")) {
  for (const key of [...AGENT_MARKERS, "FORGE_HARNESS"])
    delete process.env[key];
}
const launch = process.env.FORGE_SERVE_LAUNCH;
const exits = mode === "confirmed-exit" || mode === "record-missing-gone";
if (!launch && (exits || mode.startsWith("record-"))) {
  const read = io.readPrivateText;
  let tries = 0;
  let record = "";
  const waitForExit = () => {
    const { pid, started } = JSON.parse(record) as {
      pid: number;
      started: string;
    };
    for (let n = 0; !processes.processIsGone(pid, started); n++) {
      if (n === 200) process.exit(3);
      Bun.sleepSync(25);
    }
  };
  spyOn(io, "readPrivateText").mockImplementation((...args) => {
    if (
      args[1] === join(root, "home", "serve.log") &&
      existsSync(join(root, "observed"))
    ) {
      const { folder } = JSON.parse(
        readFileSync(join(root, "observed"), "utf8"),
      ) as { folder: string };
      if (existsSync(join(tmpdir(), folder, "confirmed"))) {
        writeFileSync(join(root, "injected"), String(++tries));
        if (exits) waitForExit();
        if (mode.startsWith("record-missing"))
          throw Object.assign(Error(), { code: "ENOENT" });
        if (mode === "record-invalid") return "{";
        if (mode === "record-once" && tries === 1)
          throw Object.assign(Error(), { code: "EIO" });
      } else record = read(...args) ?? "";
    }
    return read(...args);
  });
}
const listeners = () =>
  ["SIGINT", "SIGTERM"].map((name) => process.listenerCount(name)).join();
const before = listeners();
if (mode === "foreground-health-close" || mode === "foreground-health-failed") {
  const connect = await sqlite.loadBinding();
  spyOn(sqlite, "loadBinding").mockResolvedValue((path, readOnly) => {
    const db = connect(path, readOnly);
    if (path.endsWith("serve-meta.sqlite")) {
      const close = db.close.bind(db);
      spyOn(db, "close").mockImplementation(() => {
        close();
        throw Error(root);
      });
    }
    return db;
  });
}
if (mode.startsWith("foreground-health")) {
  const send = http.defaultCloudFetch;
  spyOn(http, "defaultCloudFetch").mockImplementation(async (url, init) => {
    if (mode === "foreground-health-project" && url.endsWith("/members"))
      throw Error("unexpected project probe");
    const response = await send(url, init);
    if (url.endsWith("/healthz") && response.ok) {
      if (mode === "foreground-health-failed") throw Error("probe failed");
      if (mode === "foreground-health-close") controller.abort();
      else if (mode === "foreground-health-term") {
        if (!process.emit("SIGTERM") || process.emit("SIGINT"))
          throw Error("SIGINT handler survived SIGTERM");
      } else if (mode === "foreground-health-mixed") {
        if (!process.emit("SIGINT") || process.emit("SIGTERM"))
          throw Error("SIGTERM handler survived SIGINT");
      } else if (!process.emit("SIGINT") || process.emit("SIGINT"))
        throw Error("only the first signal may be handled");
    }
    return response;
  });
  const write = io.writePrivateTextAtomic;
  spyOn(io, "writePrivateTextAtomic").mockImplementation((...args) => {
    if (args[0] === join(root, "home", "serve.log"))
      writeFileSync(join(root, "published"), "");
    return write(...args);
  });
}
if (
  mode === "foreground-health-failed" ||
  mode === "foreground-ready" ||
  mode === "foreground-health-close" ||
  mode === "foreground-close" ||
  mode === "foreground-bind-error"
) {
  const create = servers.createServeServer;
  spyOn(servers, "createServeServer").mockImplementation((...args) => {
    const server = create(...args);
    if (mode === "foreground-bind-error")
      spyOn(server, "listen").mockImplementation(() => {
        controller.abort();
        throw Object.assign(Error(), { code: "EADDRINUSE" });
      });
    else {
      if (mode !== "foreground-ready") {
        const close = server.close.bind(server);
        spyOn(server, "close").mockImplementation(async () => {
          await close();
          throw Error("close failed");
        });
      }
      const timer = setInterval(() => {
        if (!existsSync(join(root, "home", "serve.log"))) return;
        clearInterval(timer);
        if (mode === "foreground-ready") process.emit("SIGINT");
        else controller.abort();
      }, 10);
      timer.unref();
    }
    return server;
  });
}
if (!launch && mode.startsWith("lookup-")) {
  const start = processes.processStartTime;
  let misses = 0;
  spyOn(processes, "processStartTime").mockImplementation((pid) => {
    const file = join(root, "observed");
    if (existsSync(file)) {
      const { folder } = JSON.parse(readFileSync(file, "utf8")) as {
        folder: string;
      };
      if (
        existsSync(join(tmpdir(), folder, "confirmed")) &&
        (mode !== "lookup-once" || misses++ === 0)
      ) {
        if (mode === "lookup-abort") controller.abort();
        writeFileSync(join(root, "injected"), "");
        return undefined;
      }
    }
    return start(pid);
  });
}
if (
  (launch || mode.startsWith("foreground-")) &&
  (mode.includes("opening") || mode.includes("binding"))
) {
  const cancel = () => {
    if (!launch) controller.abort();
    else
      io.replaceDurable(
        join(tmpdir(), launch, "parent"),
        join(tmpdir(), launch, "aborted"),
      );
    writeFileSync(join(root, "injected"), "");
  };
  const lock = backup.acquireServeUpLock;
  spyOn(backup, "acquireServeUpLock").mockImplementation(async (...args) => {
    const result = await lock(...args);
    if (mode.includes("opening")) cancel();
    return result;
  });
  const create = servers.createServeServer;
  spyOn(servers, "createServeServer").mockImplementation((...args) => {
    const server = create(...args);
    if (mode === "foreground-binding-close-plain") {
      const close = server.close.bind(server);
      spyOn(server, "close").mockImplementation(async () => {
        await close();
        throw Error(root);
      });
    }
    if (mode.includes("binding")) cancel();
    spyOn(server, "listen").mockImplementation(() => {
      writeFileSync(join(root, "listened"), "");
      throw Error("unexpected bind");
    });
    return server;
  });
}
if (launch && exits) {
  const replace = io.replaceDurable;
  spyOn(io, "replaceDurable").mockImplementation((from, to) => {
    replace(from, to);
    if (to === join(tmpdir(), launch, "confirmed")) process.exit(0);
  });
}
if (!launch && mode.startsWith("cleanup")) {
  const remove = io.removePrivateTreeNow;
  spyOn(io, "removePrivateTreeNow").mockImplementation((path) => {
    remove(path);
    throw Error(path);
  });
}
if (launch && mode === "read-error") {
  const read = io.readPrivateText;
  let failed = false;
  spyOn(io, "readPrivateText").mockImplementation((...args) => {
    if (
      !failed &&
      args[1] === join(tmpdir(), launch, "parent") &&
      existsSync(join(root, "observed"))
    ) {
      failed = true;
      writeFileSync(join(root, "injected"), "");
      throw Object.assign(Error("temporary"), { code: "EIO" });
    }
    return read(...args);
  });
}
let cancelled = 0;
if (!process.env.FORGE_SERVE_LAUNCH && mode.startsWith("abort")) {
  const timer = setInterval(() => {
    if (!existsSync(join(root, "cancel"))) return;
    clearInterval(timer);
    cancelled = performance.now();
    controller.abort();
  }, 10);
  timer.unref();
}
if (mode === "running" && !process.env.FORGE_SERVE_LAUNCH) {
  const dir = String(input.dataDir);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(
    join(dir, "serve.log"),
    JSON.stringify({
      pid: process.pid,
      started: processStartTime(process.pid),
      id: "running",
    }),
    { mode: 0o600 },
  );
}
const { fetch: request, signingPublicKey } = await service(
  mode === "cleanup" ? "denied" : mode,
  controller,
  () => {},
  (action) => {
    writeFileSync(
      join(root, "observed"),
      JSON.stringify({
        pid: process.pid,
        nonce: action.nonce,
        folder: process.env.FORGE_SERVE_LAUNCH,
        background: action.background,
        leak: [
          "https://example.org/sample",
          action.nonce,
          "BCDF-GHJK",
          "/device?code=",
          "a".repeat(43),
        ].some(
          (value) =>
            process.argv.join(" ").includes(value) ||
            Object.values(process.env).some((v) => v?.includes(value)),
        ),
      }),
    );
    if (["oversize", "count", "unknown"].includes(mode)) {
      writeFileSync(
        join(tmpdir(), process.env.FORGE_SERVE_LAUNCH!, "prompt"),
        JSON.stringify(
          mode === "count"
            ? Array(50).fill("a")
            : ["a".repeat(mode === "oversize" ? 5000 : 1)],
        ),
        { mode: 0o600 },
      );
      writeFileSync(
        join(tmpdir(), process.env.FORGE_SERVE_LAUNCH!, "approval"),
        JSON.stringify({
          kind: mode === "unknown" ? "other" : "approval",
          prompt: "prompt",
          seconds: 60,
          approved: false,
        }),
        { mode: 0o600 },
      );
      process.exit(0);
    }
  },
);
if ((mode === "owner" || mode === "late") && process.env.FORGE_SERVE_LAUNCH) {
  const target = { origin: "https://example.org", project: "sample" };
  const machine = await homeMachine(join(root, "device"), target);
  await machine.commit({
    ...target,
    signingPublicKey,
    ownerPrincipalId: "another",
    nonce: "a".repeat(64),
    expiresAt: Date.now() + 60000,
  });
}
const fetch: typeof request = async (url, init) => {
  const response = await request(url, init);
  if (mode === "abort-before") await Bun.sleep(1500);
  if (mode === "late" && !url.endsWith("loginstart")) {
    const lock = await acquireSqliteLock(
      join(root, "device", "device-access", "home.lock.sqlite"),
      "exclusive",
    );
    setTimeout(() => lock.release(), 3000);
  }
  return response;
};
try {
  const result = await serveUp({ fetch, now: () => 2000 })(
    {
      schemaVersion: "forge.invocation/1",
      requestId: "start",
      op: "serve.up",
      input,
      caller: "human",
      context: {},
    },
    target,
    {
      root,
      stateRoot: root,
      manifestRoot: root,
      deviceRoot: join(root, "device"),
    },
    controller.signal,
  );
  console.log(JSON.stringify(result));
} catch (e) {
  console.log(
    JSON.stringify(
      e instanceof ForgeFailure
        ? { ...e.error, elapsed: performance.now() - cancelled }
        : { message: String(e) },
    ),
  );
}
if (mode.startsWith("foreground-") && before !== listeners())
  throw Error("signal listener leaked");
