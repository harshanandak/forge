import { runHook } from "../../src/surface/hook.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { test, expect, spyOn } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceCall, deviceCommands } from "../../src/assembly/device.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import { directApproval } from "../../src/assembly/approval.ts";
import type { InvocationRequest } from "../../src/generated/types.ts";

function request(op: string, input: unknown): InvocationRequest {
  return {
    schemaVersion: "forge.invocation/1",
    op,
    input,
    requestId: "r-1",
    caller: "human",
    context: {},
  };
}
test("even direct human-shaped requests on MCP and embedded hosts cannot access foreground device commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-host-"));
  writeFileSync(
    join(root, "owner.json"),
    JSON.stringify({ unattended: deviceCommands.map((entry) => entry.op) }),
  );
  const host = await createAssembly({ root, deviceRoot: root, project: false });
  try {
    for (const catalog of [host.catalog, host.mcpCatalog]) {
      const names = catalog.list().map((entry) => entry.op);
      for (const { op } of deviceCommands) {
        expect(names).not.toContain(op);
        const payload = { op, input: {} };
        expect(
          await dispatch(catalog, "catalog.call", payload, { caller: "human" }),
        ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
        const hook = await runHook(
          catalog,
          "catalog.call",
          (async function* () {
            yield await Promise.resolve(Buffer.from(JSON.stringify(payload)));
          })(),
        );
        expect(JSON.parse(hook.stdout)).toMatchObject({
          ok: false,
          error: { code: "UNKNOWN_COMMAND" },
        });
        expect(await catalog.invoke(request(op, {}))).toMatchObject({
          ok: false,
          error: { code: "ACCESS_DENIED" },
        });
      }
    }
  } finally {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(process.platform !== "linux")(
  "a shipped device command needs a local terminal, current grant and fresh proof for every attempt",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "device-test-"));
    const path = join(home, "docs"),
      deviceRoot = join(home, "private");
    mkdirSync(path);
    const content = "synthetic text for the owner";
    writeFileSync(join(path, "sample"), content);
    const receipts: unknown[] = [];
    let attended = false;
    let refuse = false;
    let leave = false;
    let expired = false;
    let replay = false;
    let substituted: InvocationRequest | undefined;
    let last: InvocationRequest | undefined;
    let proof: ReturnType<typeof directApproval> | undefined;
    let attempts = 0;
    const storage = createDeviceFiles(deviceRoot, undefined, "device-access");
    let fail = "",
      rollback = false;
    function run(op: string, input: unknown = {}) {
      attempts++;
      return deviceCall(
        request("device." + op, input),
        true,
        deviceRoot,
        home,
        (bound, ask) => {
          if (refuse) return Promise.resolve(undefined);
          last = bound;
          if (!replay)
            proof = directApproval({
              op: (substituted ?? bound).op,
              input: (substituted ?? bound).input as Record<string, unknown>,
              ask,
              deviceRoot,
              projectRoot: home,
              relay: { id: "local", harness: "cli", pid: 1 },
              method: "attended",
              ...(expired ? { deadline: performance.now() - 1 } : {}),
              state: {
                put(key, value) {
                  receipts.push(value);
                  return {
                    namespace: "test",
                    key,
                    value,
                    revision: 1,
                    updatedAt: new Date().toISOString(),
                    updatedBy: { kind: "human", id: "test" },
                  };
                },
              },
            });
          if (leave) attended = false;
          return Promise.resolve(proof);
        },
        { home, attended: () => attended },
        {
          ...storage,
          appendAudit(line) {
            if ((JSON.parse(line) as { kind: string }).kind === fail)
              throw new Error();
            storage.appendAudit?.(line);
          },
          remove(key) {
            if (rollback) throw new Error();
            storage.remove(key);
          },
        },
      );
    }
    try {
      expect((await run("choose", { path })).ok).toBe(false);
      attended = true;
      expect((await run("list")).ok).toBe(false);
      const denied = await run("read", { name: "sample" });
      expect(denied.ok).toBe(false);
      expect(receipts).toHaveLength(0);
      const fake = "ghp_" + "Ab3d".repeat(9);
      const original = process.env.HOME;
      try {
        for (const value of [
          home,
          join(home, ".forge"),
          join(home, "elsewhere"),
        ]) {
          process.env.HOME = value;
          for (const forbidden of [
            join(home, ".forge/accounts"),
            join(home, fake),
            deviceRoot,
          ])
            expect((await run("choose", { path: forbidden })).ok).toBe(false);
        }
      } finally {
        if (original === undefined) delete process.env.HOME;
        else process.env.HOME = original;
      }
      expect(receipts).toHaveLength(0);
      symlinkSync(path, join(home, ".forge"));
      expect((await run("choose", { path })).ok).toBe(false);
      rmSync(join(home, ".forge"));
      expect(receipts).toHaveLength(0);
      symlinkSync(join(home, "absent"), join(home, ".forge"));
      expect((await run("choose", { path })).ok).toBe(false);
      rmSync(join(home, ".forge"));
      expect(receipts).toHaveLength(0);
      expect(storage.read("folder.json")).toBeUndefined();
      for (const entry of readdirSync(join(deviceRoot, "device-access"), {
        withFileTypes: true,
      })) {
        if (entry.isFile()) {
          const stored = readFileSync(
            join(deviceRoot, "device-access", entry.name),
            "utf8",
          );
          expect(stored).not.toContain(home);
        }
      }
      refuse = true;
      expect((await run("choose", { path })).ok).toBe(false);
      refuse = false;
      leave = true;
      expect((await run("choose", { path })).ok).toBe(false);
      leave = false;
      attended = true;
      expired = true;
      expect((await run("choose", { path })).ok).toBe(false);
      expired = false;
      expect((await run("choose", { path })).ok).toBe(true);
      expect(await run("list")).toMatchObject({
        ok: true,
        result: { files: ["sample"], truncated: false },
      });
      replay = true;
      expect((await run("list")).ok).toBe(false);
      replay = false;
      substituted = last;
      expect(await run("read", { name: "sample" })).toEqual(denied);
      substituted = undefined;
      expect(await run("read", { name: "sample" })).toMatchObject({
        ok: true,
        result: { text: content },
      });
      replay = true;
      expect(await run("read", { name: "sample" })).toEqual(denied);
      replay = false;
      const earlier = last;
      substituted = earlier;
      writeFileSync(join(path, "other"), content);
      expect(await run("read", { name: "other" })).toEqual(denied);
      substituted = undefined;
      expect((await run("choose", { path })).ok).toBe(true);
      substituted = earlier;
      expect(await run("read", { name: "sample" })).toEqual(denied);
      substituted = undefined;
      const otherFolder = join(home, "second");
      mkdirSync(otherFolder);
      expect((await run("choose", { path: otherFolder })).ok).toBe(true);
      expect(await run("list")).toMatchObject({
        ok: true,
        result: { files: [] },
      });
      expect(await run("read", { name: "sample" })).toEqual(denied);
      expect(storage.read("folder.json")).not.toContain(path);
      expect((await run("choose", { path })).ok).toBe(true);
      const current = storage.read("folder.json")!;
      storage.write(
        "folder.json",
        current.replaceAll(/"expiresAt":\d+/g, '"expiresAt":1'),
      );
      expect(await run("read", { name: "sample" })).toEqual(denied);
      storage.write("folder.json", current);
      expect(await run("read", { name: "missing" })).toEqual(denied);
      writeFileSync(join(path, "bad"), fake);
      writeFileSync(join(path, "large"), "x".repeat(65537));
      symlinkSync(join(path, "sample"), join(path, "link"));
      for (const name of ["bad", "large", "link"])
        expect(await run("read", { name })).toEqual(denied);
      expect(await run("read", { name: "sample", approval: {} })).toEqual(
        denied,
      );
      writeFileSync(join(path, "safe"), "a\x1b\u202eb");
      expect(await run("read", { name: "safe" })).toMatchObject({
        result: { text: "a\\u001b\\u202eb" },
      });
      expect((await run("forget")).ok).toBe(true);
      expect(await run("read", { name: "sample" })).toEqual(denied);
      const audit = readFileSync(
        join(deviceRoot, "device-access/audit.jsonl"),
        "utf8",
      );
      expect(audit.trim().split("\n")).toHaveLength(attempts * 2);
      const records = audit
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      for (let i = 0; i < records.length; i += 2) {
        expect(records[i]).toMatchObject({ kind: "attempt", count: 0 });
        expect(typeof records[i]?.id).toBe("string");
        expect(records[i]?.op).toMatch(/^device\./);
        expect(typeof records[i]?.at).toBe("number");
        expect(records[i + 1]).toMatchObject({
          kind: "result",
          id: records[i]?.id,
        });
        expect(records[i + 1]?.outcome).toMatch(/^(allowed|refused)$/);
      }
      expect(audit).not.toContain(path);
      expect(audit).not.toContain(content);
      expect(JSON.stringify(receipts)).not.toContain(content);
      expect((audit + JSON.stringify(receipts)).includes(fake)).toBe(false);
      fail = "attempt";
      expect((await run("choose", { path })).ok).toBe(false);
      expect(storage.read("folder.json")).toBeUndefined();
      fail = "result";
      expect((await run("choose", { path })).ok).toBe(false);
      expect(storage.read("folder.json")).toBeUndefined();
      rollback = true;
      expect(await run("choose", { path })).toMatchObject({
        ok: false,
        error: {
          message: "A folder may still be chosen. Run forge device forget.",
        },
      });
      rollback = false;
      const withheld = await run("list");
      expect(withheld.ok).toBe(false);
      expect(withheld.result).toBeUndefined();
      expect(await run("read", { name: "sample" })).toEqual(denied);
      expect(await run("forget")).toMatchObject({
        ok: true,
        warnings: [{ code: "INTERNAL" }],
      });
      expect(storage.read("folder.json")).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  30000,
);

import { createDeviceFiles } from "../../src/adapters/fs/device-identity.ts";
import { localSeat } from "../../src/adapters/fs/device-session.ts";
import { createForgeEngine } from "../../src/assembly/engine.ts";
import { attendedTerminal } from "../../src/assembly/approval.ts";
import { chmodSync, symlinkSync, readdirSync } from "node:fs";
test("foreground flags and dotted operations decline before daemon assembly", async () => {
  const engine = createForgeEngine();
  expect(
    await engine.run({
      argv: ["issue", "create", "--title", "device", "--input", "-"],
      cwd: "/",
      env: {},
    }),
  ).toMatchObject({ reason: "stdin" });
  for (const argv of [
    ["--json", "device", "list"],
    ["--text", "device", "list"],
    ["--input", "{}", "device", "choose", "--unknown"],
    ["device.list"],
  ])
    expect(await engine.run({ argv, cwd: "/", env: {} })).toMatchObject({
      kind: "decline",
      reason: "foreground",
    });
  await engine.close();
}, 5000);
test("proc stat and command lines require an active local seat and identifiable ancestry", () => {
  const read = (path: string) =>
    path.endsWith("cgroup")
      ? "0::/user.slice/session-c2.scope\n"
      : path.endsWith("/c2")
        ? "ACTIVE=1\nSTATE=active\nREMOTE=0\nSEAT=seat0\nUID=33"
        : path.endsWith("/stat")
          ? path.includes("/2/")
            ? "2 (a ) b) S 1 3"
            : "1 (init) S 0 1"
          : "terminal";
  expect(localSeat({}, 2, 33, read)).toBe(true);
  for (const args of [
    "node\0--no-warnings\0/opt/code-server/main.js",
    "python3\0-I\0-m\0webterm",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace("terminal", args))).toBe(
      false,
    );
  expect(
    localSeat({}, 2, 33, (p) => read(p).replace("terminal", "bash\0screen")),
  ).toBe(true);
  for (const name of [
    "sshd",
    "tmux: server",
    "SCREEN",
    "Xvnc",
    "xrdp",
    "ttyd",
    "/tmp/.vscode-server",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace("a ) b", name))).toBe(
      false,
    );
  for (const key of [
    "TMUX",
    "STY",
    "SSH_CLIENT",
    "XRDP_SESSION",
    "VNCSESSION",
    "VSCODE_IPC_HOOK_CLI",
  ])
    expect(localSeat({ [key]: "1" }, 2, 33, read)).toBe(false);
  for (const item of [
    "REMOTE=0",
    "SEAT=seat0",
    "ACTIVE=1",
    "STATE=active",
    "session-c2.scope",
    "UID=33",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace(item, ""))).toBe(false);
  expect(attendedTerminal({ CODEX_THREAD_ID: "test" }, true, true)).toBe(false);
  expect(attendedTerminal({}, false, true)).toBe(false);
  expect(attendedTerminal({}, true, false)).toBe(false);
}, 5000);
test("1000 indirect refusals occupy one fixed record without approvals and drain on direct refusal", async () => {
  const home = mkdtempSync(join(tmpdir(), "device-count-"));
  try {
    let prompts = 0;
    const call = (direct: boolean) =>
      deviceCall(
        request("device.read", {}),
        direct,
        home,
        home,
        () => {
          prompts++;
          return Promise.resolve(undefined);
        },
        { home, attended: () => false },
      );
    for (let i = 0; i < 1000; i++) expect((await call(false)).ok).toBe(false);
    const dir = join(home, "device-access");
    expect(readdirSync(dir)).toEqual(["refused.txt"]);
    expect(readFileSync(join(dir, "refused.txt"))).toHaveLength(24);
    await call(true);
    await call(true);
    const lines = readFileSync(join(dir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { count?: number });
    expect(lines.map((line) => line.count)).toEqual([
      1000,
      undefined,
      0,
      undefined,
    ]);
    expect(prompts).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
test.skipIf(process.platform !== "linux")(
  "private audit rejects open modes and links and preserves cloud and account rules",
  () => {
    const home = mkdtempSync(join(tmpdir(), "device-storage-"));
    try {
      const files = createDeviceFiles(home, undefined, "device-access");
      expect(() =>
        createDeviceFiles(home, undefined, "cloud").appendAudit?.("{}"),
      ).toThrow();
      createDeviceFiles(home).appendAudit?.("{}");
      mkdirSync(join(home, "device-access"), { mode: 0o700 });
      writeFileSync(join(home, "device-access/audit.jsonl.new"), "interrupted");
      chmodSync(home, 0o777);
      expect(() => files.appendAudit?.("{}")).toThrow();
      chmodSync(home, 0o700);
      files.appendAudit?.("{}");
      const directory = join(home, "device-access");
      chmodSync(directory, 0o755);
      expect(() => files.appendAudit?.("{}")).toThrow();
      chmodSync(directory, 0o700);
      const uid = process.getuid!();
      const mocked = spyOn(process, "getuid").mockReturnValue(uid + 1);
      try {
        expect(() => files.appendAudit?.("{}")).toThrow();
      } finally {
        mocked.mockRestore();
      }
      for (const path of [
        join(home, "device-access/audit.jsonl"),
        join(home, "device-access"),
      ]) {
        chmodSync(path, 0o777);
        expect(() => files.appendAudit?.("{}")).toThrow();
        rmSync(path, { recursive: true });
        symlinkSync(home, path);
        expect(() => files.appendAudit?.("{}")).toThrow();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  5000,
);

import * as deviceAccess from "../../src/assembly/device.ts";
test("account lookup ignores changed HOME unless device storage is explicitly moved", () => {
  const temp = mkdtempSync(join(tmpdir(), "account-"));
  const old = process.env.HOME;
  try {
    process.env.HOME = join(temp, "alternate");
    const lookup = () => ({ homedir: temp });
    expect(deviceAccess.accessRoot({}, lookup)).toBe(join(temp, ".forge"));
    expect(
      deviceAccess.accessRoot(
        { FORGE_DEVICE_ROOT: join(temp, "override") },
        lookup,
      ),
    ).toBe(join(temp, "override"));
  } finally {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    rmSync(temp, { recursive: true });
  }
}, 5000);

import { createMcpHandlers } from "../../src/surface/mcp.ts";
test("hidden explicit device calls count once while discovery stays silent", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-count-"));
  const host = await createAssembly({ root, deviceRoot: root, project: false });
  try {
    const handlers = createMcpHandlers(host.mcpCatalog);
    const counter = join(root, "device-access/refused.txt");
    handlers.listTools();
    await dispatch(
      host.catalog,
      "catalog.describe",
      { op: "device.read" },
      { caller: "human" },
    );
    await dispatch(
      host.catalog,
      "catalog.search",
      { query: "device" },
      { caller: "human" },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readdirSync(root)).not.toContain("device-access");
    await handlers.callTool("device_read", {});
    await handlers.callTool("catalog_call", { op: "device.list" });
    await dispatch(
      host.catalog,
      "catalog.call",
      { op: "device.read" },
      { caller: "human" },
    );
    await runHook(
      host.catalog,
      "device.list",
      (async function* () {
        yield await Promise.resolve(Buffer.from("{}"));
      })(),
    );
    await dispatch(host.catalog, "device.unknown", {}, { caller: "agent" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readFileSync(counter, "utf8").slice(0, 10)).toBe("0000000005");
  } finally {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test.skipIf(process.platform !== "linux")(
  "daemon decline leaves one foreground attempt and result even for invalid or oversized input",
  async () => {
    const engine = createForgeEngine();
    const root = mkdtempSync(join(tmpdir(), "device-cli-"));
    try {
      for (const argv of [
        ["--input", "{}", "device", "choose", "--unknown"],
        ["--json", "device", "list"],
        ["device.list"],
        ["--input", "-", "device", "read"],
      ]) {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          FORGE_DAEMON: "existing",
        };
        for (const key of [
          "HOME",
          "USERPROFILE",
          "FORGE_HOME",
          "FORGE_DEVICE_ROOT",
          "XDG_CONFIG_HOME",
        ])
          env[key] = mkdtempSync(join(root, "temp-"));
        const store = env.FORGE_DEVICE_ROOT!;
        expect(
          await engine.run({
            argv,
            cwd: root,
            env: { FORGE_DEVICE_ROOT: store },
          }),
        ).toMatchObject({ kind: "decline", reason: "foreground" });
        expect(readdirSync(store)).toEqual([]);
        const child = spawnSync(
          "node",
          [
            fileURLToPath(new URL("../../bin/forge.ts", import.meta.url)),
            ...argv,
          ],
          {
            cwd: root,
            env,
            input: argv.includes("-") ? "x".repeat(1048577) : "",
          },
        );
        expect(child.status).toBe(argv.includes("--unknown") ? 6 : 1);
        const records = readFileSync(
          join(store, "device-access/audit.jsonl"),
          "utf8",
        )
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({ kind: "attempt", count: 0 });
        expect(records[1]).toMatchObject({
          kind: "result",
          id: records[0]?.id,
          outcome: "refused",
        });
      }
    } finally {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
test("agent callers and background humans cannot reach a prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-callers-"));
  try {
    for (const caller of ["agent", "human"] as const) {
      const result = await deviceCall(
        { ...request("device.forget", {}), caller },
        caller === "agent",
        root,
        root,
        () => Promise.resolve(undefined),
        { home: root, attended: () => true },
      );
      expect(result.ok).toBe(false);
    }
    expect(readdirSync(join(root, "device-access"))).toEqual(["refused.txt"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);

test("Mac and Windows explain Linux-only access before prompting", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-platform-"));
  try {
    for (const platform of ["darwin", "win32"] as const) {
      let checked = false;
      const result = await deviceCall(
        request("device.forget", {}),
        true,
        root,
        root,
        () => Promise.resolve(undefined),
        {
          home: root,
          platform,
          attended: () => {
            checked = true;
            return true;
          },
        },
      );
      expect(result).toMatchObject({
        ok: false,
        error: { message: "Device access works only on Linux." },
      });
      expect(checked).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);

test("failed account lookup cannot change a hidden tool refusal", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-count-"));
  const host = await createAssembly({
    root,
    deviceRoot: root,
    project: false,
    accessStorage() {
      throw new Error("account unavailable");
    },
  });
  try {
    expect(
      await createMcpHandlers(host.mcpCatalog).callTool("device_read", {}),
    ).toBeUndefined();
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
