import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  readdirSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  statSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import { freePort } from "./support.ts";

const cli = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const registry = new URL("../../dist/src/serve/registry.js", import.meta.url)
  .href;

function fixture(nested = false, folder = "data") {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-up-"));
  const home = join(root, "home");
  const data = join(root, nested ? "parent" : ".", folder);
  const file = join(data, "admin.token");
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { serve: { source: { builtin: "forge/serve" } } },
    }),
  );
  const preload = join(root, "interrupt.mjs");
  writeFileSync(
    preload,
    `
    const registry = "${registry}";
    const { Registry } = await import(registry);
    const step = process.env.INTERRUPT;
    if (step === "foreign") {
      const uid = process.geteuid();
      process.geteuid = () => uid + 1;
    } else if (step === "parallel") {
      process.umask(0);
      const { foreground } = await import(new URL("../assembly/serve/commands.js", registry));
      const up = foreground.get("serve.up");
      foreground.set("serve.up", async (...args) => {
        const first = up(...args);
        await up(...args).catch(error => process.stderr.write(error.error.message));
        return first;
      });
    } else if (step) {
      const original = Registry.prototype[step];
      Registry.prototype[step] = function (...args) {
        original.apply(this, args);
        process.stdout.write("Interrupted after " + step);
        process.exit(73);
      };
    }
    if (process.platform === "win32") {
      process.stdin.once("data", () => process.emit("SIGINT"));
      process.stdin.unref();
    }
  `,
  );
  const children = new Set<ReturnType<typeof spawn>>();
  const run = (
    port: number,
    project = "proj",
    interrupt = "",
    agent = false,
    host?: string,
    requests = false,
  ) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      FORGE_HOME: home,
      FORGE_DEVICE_ROOT: join(root, "device"),
      FORGE_DAEMON: "0",
      INTERRUPT: interrupt,
    };
    for (const key of [...AGENT_MARKERS, "FORGE_HARNESS"]) delete env[key];
    if (agent) env.FORGE_HARNESS = "codex";
    const child = spawn(
      "node",
      [
        "--import",
        "./interrupt.mjs",
        cli,
        "serve",
        "up",
        "--data-dir",
        data,
        "--project",
        project,
        "--port",
        String(port),
        ...(requests ? ["--device-requests", project] : []),
        ...(host === undefined ? [] : ["--host", host]),
      ],
      {
        cwd: root,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: requests ? 60000 : 15000,
      },
    );
    children.add(child);
    let output = "";
    const ready = Promise.withResolvers<void>();
    const capture = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("Forge ready at")) ready.resolve();
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    const closed = once(child, "close").then(() => {
      children.delete(child);
      if (existsSync(file))
        expect(output).not.toContain(readFileSync(file, "utf8").trim());
      expect(output).not.toContain("forge_admin_");
      if (child.exitCode === 1) expect(output).not.toContain(data);
      return { code: child.exitCode, output };
    });
    return {
      closed,
      async wait() {
        await Promise.race([
          ready.promise,
          closed.then(({ output }) => {
            throw new Error(output || "Stopped before readiness");
          }),
        ]);
        expect(output).toContain("admin.token");
        expect(output).not.toContain("forge remote connect");
        if (requests)
          expect(output).toContain("--host <private address of this device>");
      },
      async stop() {
        if (process.platform === "win32") child.stdin.end("stop");
        else child.kill("SIGINT");
        expect((await closed).code).toBe(0);
      },
    };
  };
  return {
    run,
    root,
    data,
    file,
    async cleanup() {
      await Promise.all(
        [...children].map(async (child) => {
          const closed = once(child, "close");
          child.kill("SIGKILL");
          await closed;
        }),
      );
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("serve up explains how to restore a missing admin token", async () => {
  const f = fixture();
  try {
    const port = await freePort();
    const first = f.run(port);
    await first.wait();
    await first.stop();
    rmSync(f.file);
    const result = await f.run(port).closed;
    expect(result.code).toBe(1);
    expect(result.output).toContain("Restore your private copy of admin.token");
    expect(result.output).toContain("forge serve up");
    expect(existsSync(f.file)).toBe(false);
  } finally {
    await f.cleanup();
  }
}, 30000);

for (const step of ["", "init", "register"]) {
  test(
    "serve up keeps its credential and registration after " +
      (step || "clean shutdown"),
    async () => {
      const f = fixture();
      try {
        const port = await freePort();
        const first = f.run(port, "proj", step);
        if (step) expect((await first.closed).code).toBe(73);
        else {
          await first.wait();
          await first.stop();
        }
        const token = readFileSync(f.file, "utf8").trim();
        expect(token).toStartWith("forge_admin_");
        const second = f.run(port);
        await second.wait();
        const response = await fetch(
          "http://127.0.0.1:" + port + "/p/proj/members",
          { headers: { authorization: "Bearer " + token } },
        );
        expect(response.status).toBe(200);
        await response.text();
        expect(readFileSync(f.file, "utf8").trim()).toBe(token);
        await second.stop();
        const wrong = await f.run(port, "other").closed;
        expect(wrong.code).toBe(1);
        expect(wrong.output).toContain("Different project");
      } finally {
        await f.cleanup();
      }
    },
    30000,
  );
}

test("port occupied by another program receives no credential and setup resumes", async () => {
  const f = fixture();
  const port = await freePort();
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.end('{"ok":true}');
  });
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const result = await f.run(port).closed;
    expect(result.code).toBe(1);
    expect(result.output).toContain("Port already in use");
    expect(result.output).not.toContain(f.data);
    expect(result.output).toContain("--data-dir <same folder>");
    expect(result.output).toContain("project registered");
    expect(result.output).toContain("forge serve up");
    expect(result.output).not.toContain("Forge ready");
    expect(requests).toBe(0);
  } finally {
    server.close();
    await f.cleanup();
  }
}, 30000);

test("a server for a different project cannot satisfy readiness", async () => {
  const a = fixture(),
    b = fixture();
  try {
    const port = await freePort();
    const running = a.run(port, "other");
    await running.wait();
    const result = await b.run(port).closed;
    expect(result.code).toBe(1);
    expect(result.output).not.toContain("Forge ready");
    await running.stop();
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
}, 30000);

test("agent refusal precedes home creation", async () => {
  const f = fixture();
  try {
    const result = await f.run(0, "proj", "", true).closed;
    expect(result.code).toBe(1);
    expect(existsSync(f.data)).toBeFalse();
  } finally {
    await f.cleanup();
  }
}, 30000);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "read-only home reports the failed step and continuation",
  async () => {
    const f = fixture();
    try {
      mkdirSync(f.data, { mode: 0o500 });
      const result = await f.run(0).closed;
      expect(result.code).toBe(1);
      expect(result.output).toContain("open home");
      expect(result.output).toContain("forge serve up");
    } finally {
      chmodSync(f.data, 0o700);
      await f.cleanup();
    }
  },
  30000,
);

for (const host of ["0.0.0.0", "::", "::ffff:0.0.0.0", "0"]) {
  test(
    "wildcard " + host + " cannot probe another listener",
    async () => {
      const f = fixture();
      let requests = 0;
      const server = createServer((_request, response) => {
        requests++;
        response.end('{"ok":true,"value":{"members":[]}}');
      });
      try {
        server.listen(0, host === "::" ? "::1" : "127.0.0.1");
        try {
          await once(server, "listening");
        } catch (error) {
          if (
            host === "::" &&
            ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          )
            return;
          throw error;
        }
        const address = server.address();
        if (!address || typeof address === "string") throw new Error();
        const result = await f.run(address.port, "proj", "", false, host)
          .closed;
        expect(result.code).toBe(6);
        expect(result.output).toContain("one address");
        expect(requests).toBe(0);
        expect(existsSync(f.data)).toBeFalse();
      } finally {
        server.close();
        await f.cleanup();
      }
    },
    30000,
  );
}

for (const host of [
  "user@example",
  "user@127.0.0.1",
  "127.0.0.1/x",
  "127.0.0.1:90",
  "127.0.0.1?q",
  "foo&bar",
  "127.1",
])
  test(
    "refuses host syntax " + host,
    async () => {
      const f = fixture();
      try {
        const result = await f.run(0, "proj", "", false, host).closed;
        expect(result.code).toBe(6);
        expect(result.output).toContain("--host");
        expect(result.output).not.toContain(f.data);
        expect(existsSync(f.data)).toBeFalse();
      } finally {
        await f.cleanup();
      }
    },
    30000,
  );

test("invalid project leaves no home", async () => {
  const f = fixture();
  try {
    expect((await f.run(0, "../bad").closed).code).toBe(6);
    expect(existsSync(f.data)).toBeFalse();
  } finally {
    await f.cleanup();
  }
}, 30000);

for (const mode of [0o775, 0o777])
  for (const filled of [false, true])
    test.skipIf(process.platform === "win32")(
      `up refuses an unchanged ${mode.toString(8)} folder, filled=${filled}`,
      async () => {
        const f = fixture();
        try {
          mkdirSync(f.data);
          chmodSync(f.data, mode);
          const name = "serve-meta.sqlite";
          const path = join(f.data, name);
          if (filled) writeFileSync(path, "unchanged");
          const result = await f.run(0).closed;
          expect(result.output).toContain("UNAVAILABLE");
          expect(result.code).toBe(1);
          expect(result.output).toContain(
            "Other accounts can write in this folder",
          );
          expect(result.output).toContain("new folder name");
          expect(result.output).toContain("chmod 700");
          expect(result.output).toContain("check who owns");
          expect(statSync(f.data).mode & 0o777).toBe(mode);
          expect(readdirSync(f.data)).toEqual(filled ? [name] : []);
          if (filled) expect(readFileSync(path, "utf8")).toBe("unchanged");
          else {
            chmodSync(f.data, 0o700);
            const retry = f.run(0);
            await retry.wait();
            await retry.stop();
          }
        } finally {
          await f.cleanup();
        }
      },
      30000,
    );

test.skipIf(process.platform === "win32")(
  "simultaneous starts create a private home and missing parent with umask zero",
  async () => {
    const f = fixture(true);
    try {
      const server = f.run(0, "proj", "parallel");
      await server.wait();
      for (const path of [f.data, join(f.root, "parent")])
        expect(statSync(path).mode & 0o777).toBe(0o700);
      await server.stop();
      expect((await server.closed).output).toContain("already in progress");
    } finally {
      await f.cleanup();
    }
  },
  30000,
);

test.skipIf(process.platform === "win32")(
  "a shared Unix folder never receives a token",
  async () => {
    const f = fixture();
    try {
      mkdirSync(f.data);
      chmodSync(f.data, 0o711);
      expect((await f.run(0).closed).code).toBe(1);
      expect(existsSync(f.file)).toBeFalse();
    } finally {
      await f.cleanup();
    }
  },
  30000,
);

test("only the owner can read the token and wider access prevents restart", async () => {
  const f = fixture();
  try {
    const native =
      process.platform === "win32" ? windowsPrivateFiles() : undefined;
    native?.protect(
      f.root,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
    );
    const port = await freePort();
    const first = f.run(port, "proj", "", false, "localhost");
    await first.wait();
    await first.stop();
    if (native) {
      const guard = privateFileGuard(native, {
        requireOwner: true,
        verifyOnly: true,
      });
      guard.directory(f.data);
      guard.file(f.file);
      guard.file(join(f.data, "serve-meta.sqlite"));
      guard.file(join(f.data, "serve.lock.sqlite"));
      const second = f.run(port);
      await second.wait();
      await second.stop();
      guard.file(f.file);
      native.protect(f.file, `D:P(A;;FA;;;${native.sid})(A;;FR;;;BU)`);
    } else chmodSync(f.file, 0o644);
    const result = await f.run(port).closed;
    expect(result.code).toBe(1);
    expect(result.output).toContain("permissions");
  } finally {
    await f.cleanup();
  }
}, 30000);

for (const mode of [0o4755, 0o4700])
  test.skipIf(process.platform !== "linux")(
    `up explains how to clear setuid on an empty ${mode.toString(8)} home`,
    async () => {
      const f = fixture();
      try {
        mkdirSync(f.data);
        chmodSync(f.data, mode);
        const result = await f.run(0).closed;
        expect(result.code).toBe(1);
        expect(result.output).toContain("chmod u-s,go=");
        expect(result.output).not.toContain(f.data);
      } finally {
        await f.cleanup();
      }
    },
    30000,
  );

for (const mode of [0o2700, 0o1700, 0o4700])
  test.skipIf(process.platform !== "linux")(
    `up checks private home mode ${mode.toString(8)}`,
    async () => {
      const f = fixture();
      try {
        if (mode === 0o2700) chmodSync(f.root, mode);
        else {
          mkdirSync(f.data);
          chmodSync(f.data, mode);
        }
        const server = f.run(0);
        if (mode === 0o4700) expect((await server.closed).code).toBe(1);
        else {
          await server.wait();
          await server.stop();
        }
        expect(statSync(f.data).mode & 0o7777).toBe(mode);
      } finally {
        await f.cleanup();
      }
    },
    30000,
  );
test("another process cannot start the same home on a different port", async () => {
  const f = fixture();
  try {
    const server = f.run(0);
    await server.wait();
    const other = f.run(0);
    await other.wait().then(
      () => other.stop(),
      () => undefined,
    );
    await server.stop();
    const result = await other.closed;
    expect(result.output).toContain(
      "This home is already starting or running in another process. Stop that process before starting this home again.",
    );
    expect(result.code).toBe(1);
  } finally {
    await f.cleanup();
  }
}, 30000);

for (const folder of ["data", "with space", "Pat's home"])
  for (const mode of [0o755, 0o750])
    test.skipIf(process.platform === "win32")(
      `up explains an empty readable ${mode.toString(8)} home named ${folder} without its path`,
      async () => {
        const f = fixture(false, folder);
        try {
          mkdirSync(f.data);
          chmodSync(f.data, mode);
          const result = await f.run(0).closed;
          expect(result.code).toBe(1);
          expect(result.output).toContain(
            "Other accounts can read the names in this empty folder. Restrict access before starting: run chmod 700 on it.",
          );
          expect(result.output).not.toContain(f.data);
          expect(result.output).not.toContain(f.root);
          expect(readdirSync(f.data)).toEqual([]);
        } finally {
          await f.cleanup();
        }
      },
      30000,
    );

for (const [mode, foreign, reason] of [
  [0o100, true, "not owned by you"],
  [0o700, true, "not empty"],
  [0o770, false, "not empty"],
] as const)
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    `up explains ${reason} for unrelated files in mode ${mode.toString(8)}`,
    async () => {
      const f = fixture();
      try {
        mkdirSync(f.data);
        writeFileSync(join(f.data, "notes"), "original");
        chmodSync(f.data, mode);
        const result = await f.run(0, "proj", foreign ? "foreign" : "").closed;
        expect(result.code).toBe(1);
        expect(result.output).toContain(reason);
        chmodSync(f.data, 0o700);
        expect(readdirSync(f.data)).toEqual(["notes"]);
      } finally {
        chmodSync(f.data, 0o700);
        await f.cleanup();
      }
    },
    30000,
  );

test("serve up accepts a second device, shares an issue and keeps denial opaque", async () => {
  const f = fixture();
  const { sandbox } = await import("../assembly/cloud-fixture.ts");
  const { meshIdentity } = await import("../../src/assembly/mesh-identity.ts");
  const { readMeshNodeConfig, writeMeshNodeConfig } =
    await import("../../src/assembly/mesh-config.ts");
  const { createRemote } = await import("../../src/assembly/remote-connect.ts");
  const { execFileSync } = await import("node:child_process");
  const devices = [sandbox(), sandbox(), sandbox()];
  try {
    const port = await freePort();
    const home = f.run(port, "proj", "", false, undefined, true);
    await home.wait();
    const url = "http://127.0.0.1:" + port;
    const output: string[] = [];
    const env = {
      ...process.env,
      HOME: join(f.root, "home"),
      USERPROFILE: join(f.root, "home"),
      FORGE_DEVICE_ROOT: join(f.root, "device"),
      FORGE_HOME: join(f.root, "home"),
      FORGE_DAEMON: "0",
    } as NodeJS.ProcessEnv;
    for (const marker of [...AGENT_MARKERS, "FORGE_HARNESS"])
      delete env[marker];
    const decide = (...args: string[]) =>
      output.push(
        execFileSync(
          "node",
          [
            cli,
            "serve",
            "device",
            ...args,
            "--data-dir",
            f.data,
            "--project",
            "proj",
            "--json",
          ],
          { cwd: f.root, env, encoding: "utf8", timeout: 10000 },
        ),
      );
    for (const [i, sb] of devices.entries()) {
      const name = "tablet" + i;
      await meshIdentity(sb.deviceRoot).acquire();
      writeMeshNodeConfig(sb.deviceRoot, {
        ...readMeshNodeConfig(sb.deviceRoot),
        nodeId: name,
      });
      let token = "";
      const started = Date.now();
      let time = started;
      const remote = createRemote({
        ...sb,
        env: { FORGE_DEVICE_ID: name, FORGE_DEVICE_ROOT: sb.deviceRoot },
        signal: new AbortController().signal,
        handles: { kind: "unavailable", reason: "test", remedy: "test" },
        now: () => time,
        monotonicNow: () => time,
        progress: (line) => output.push(line),
        wait: () => {
          time += i === 2 && time > started ? 601000 : 2000;
          return Promise.resolve();
        },
        fetch: async (path, init) => {
          const res = await fetch(path, init);
          if (path.endsWith("/request")) {
            const { id, fingerprint } = (await res.clone().json()) as {
              id: string;
              fingerprint: string;
            };
            decide(
              ...(i === 2
                ? ["deny"]
                : ["approve", "--fingerprint", fingerprint]),
              "--id",
              id,
            );
          }
          if (path.endsWith("/redeem") && res.ok)
            token = ((await res.clone().json()) as { token: string }).token;
          return res;
        },
      });
      const connect = remote.connect({ url, project: "proj", request: true });
      if (i === 2) {
        await expect(connect).rejects.toThrow("denied");
        expect(existsSync(sb.localBinding)).toBe(false);
        continue;
      }
      output.push(JSON.stringify(await connect));
      expect((await remote.status({})).expiresAt).toBeDefined();
      expect(token.length).toBeGreaterThan(40);
      expect(output.join("")).not.toContain(token);
      const response = await fetch(url + "/p/proj/command", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
        },
        body: JSON.stringify({
          requestId: "device-" + i,
          op: i ? "issue.list" : "issue.create",
          input: i ? {} : { title: "Two tablets" },
          context: { actor: { kind: "human", id: name } },
        }),
      });
      expect(response.status).toBe(200);
      if (i) expect(await response.text()).toContain("Two tablets");
    }
    await home.stop();
  } finally {
    for (const sb of devices) sb.close();
    await f.cleanup();
  }
}, 90000);
