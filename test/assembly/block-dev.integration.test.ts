import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runBlockDev,
  type BlockDevEvent,
} from "../../src/assembly/block-dev.ts";
import { createBlockScaffold } from "../../src/assembly/block-new.ts";
import { daemonCliCall } from "../../src/assembly/daemon-client.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import { refuse } from "../../src/core/trust/index.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import { respond } from "../../src/surface/result.ts";

setDefaultTimeout(30_000);

const allowApproval = (): Promise<void> => Promise.resolve();

async function withTempProject(
  run: (root: string, deviceRoot: string) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-block-dev-proj-"));
  const deviceRoot = mkdtempSync(join(tmpdir(), "forge-block-dev-device-"));
  try {
    await run(root, deviceRoot);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(deviceRoot, { recursive: true, force: true });
  }
}

test("block.dev runs one check-and-invoke cycle when watch is false", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./sample" });
    let askedFolder = "";
    let askedText = "";
    let approvals = 0;
    const result = await runBlockDev(
      root,
      {
        path: "./sample",
        op: "sample.run",
        input: { name: "Ada" },
        watch: false,
      },
      {
        approve: (folder, ask) => {
          approvals += 1;
          askedFolder = folder;
          askedText = ask;
          return Promise.resolve();
        },
      },
    );
    expect(approvals).toBe(1);
    expect(askedFolder).toContain("sample");
    expect(askedText).toContain("your own permissions");
    expect(askedText).toContain("now and after each change");
    expect(result.reloads).toBe(1);
    expect(result.lastDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.events[0]?.ok).toBe(true);
    expect(result.events[0]?.result).toEqual({ message: "Hello, Ada!" });
  });
});

test("block.dev refuses to run block code when approval is refused or missing", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./guarded" });
    let ran = false;
    await expect(
      runBlockDev(
        root,
        {
          path: "./guarded",
          op: "guarded.run",
          input: { name: "Ada" },
          watch: false,
        },
        {
          approve: () => {
            refuse("APPROVAL_REQUIRED", "Owner refused");
          },
          onEvent: () => {
            ran = true;
          },
        },
      ),
    ).rejects.toThrow("APPROVAL_REQUIRED");
    expect(ran).toBe(false);

    await expect(
      runBlockDev(root, {
        path: "./guarded",
        op: "guarded.run",
        input: { name: "Ada" },
        watch: false,
      }),
    ).rejects.toThrow("APPROVAL_REQUIRED");
    expect(ran).toBe(false);
  });
});

test("block.dev does not ask for approval when op is omitted", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./check-only" });
    let asked = false;
    const result = await runBlockDev(
      root,
      { path: "./check-only", watch: false },
      {
        approve: () => {
          asked = true;
          return Promise.resolve();
        },
      },
    );
    expect(asked).toBe(false);
    expect(result.reloads).toBe(1);
    expect(result.events[0]?.ok).toBe(true);
  });
});

test("block.dev returns ok false and non-zero exit code when watch is false and check fails", async () => {
  await withTempProject(async (root, deviceRoot) => {
    createBlockScaffold(root, { path: "./broken" });
    writeFileSync(join(root, "broken", "forge.block.json"), "{not-json");
    const assembly = await createAssembly({
      root,
      deviceRoot,
      providers: { env: { FORGE_DEVICE_ROOT: deviceRoot } },
    });
    try {
      const envelope = await dispatch(
        assembly.catalog,
        "block.dev",
        { path: "./broken", watch: false },
        { caller: "human", foreground: true },
      );
      expect(envelope.ok).toBe(false);
      expect(respond(envelope).exitCode).not.toBe(0);
    } finally {
      await assembly.close();
    }
  });
});

test("block.dev reloads edited handler code and updates the digest on file change", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./reloader" });
    const entry = join(root, "reloader", "index.cjs");
    const events: BlockDevEvent[] = [];
    const result = await runBlockDev(
      root,
      {
        path: "./reloader",
        op: "reloader.run",
        input: { name: "Ada" },
        debounceMs: 50,
        maxReloads: 2,
      },
      {
        approve: allowApproval,
        onEvent: (event) => {
          events.push(event);
          if (event.reload === 1) {
            writeFileSync(
              entry,
              'module.exports = { "reloader.run": ({ input }) => ({ message: `Hi again, ${input.name}!` }) };\n',
            );
          }
        },
      },
    );
    expect(result.reloads).toBe(2);
    expect(events[0]?.ok).toBe(true);
    expect(events[0]?.result).toEqual({ message: "Hello, Ada!" });
    expect(events[1]?.ok).toBe(true);
    expect(events[1]?.result).toEqual({ message: "Hi again, Ada!" });
    expect(events[1]?.digest).not.toBe(events[0]?.digest);
  });
});

test("block.dev keeps only the last 20 events while counting all reloads", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./bounded" });
    const entry = join(root, "bounded", "index.cjs");
    const result = await runBlockDev(
      root,
      {
        path: "./bounded",
        op: "bounded.run",
        input: { name: "Ada" },
        debounceMs: 50,
        maxReloads: 25,
      },
      {
        approve: allowApproval,
        onEvent: (event) => {
          if (event.reload < 25) {
            writeFileSync(
              entry,
              `module.exports = { "bounded.run": ({ input }) => ({ message: "${event.reload}:" + input.name }) };\n`,
            );
          }
        },
      },
    );
    expect(result.reloads).toBe(25);
    expect(result.events).toHaveLength(20);
    expect(result.events[0]?.reload).toBe(6);
    expect(result.events[19]?.reload).toBe(25);
  });
});

test("block.dev reports manifest errors without crashing the watcher and recovers on the next valid edit", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./recover" });
    const manifestPath = join(root, "recover", "forge.block.json");
    const originalManifest = readFileSync(manifestPath, "utf8");
    const events: BlockDevEvent[] = [];
    const result = await runBlockDev(
      root,
      {
        path: "./recover",
        op: "recover.run",
        input: { name: "Ada" },
        debounceMs: 50,
        maxReloads: 3,
      },
      {
        approve: allowApproval,
        onEvent: (event) => {
          events.push(event);
          if (event.reload === 1) writeFileSync(manifestPath, "{not-json");
          if (event.reload === 2) writeFileSync(manifestPath, originalManifest);
        },
      },
    );
    expect(result.reloads).toBe(3);
    expect(events[0]?.ok).toBe(true);
    expect(events[1]?.ok).toBe(false);
    expect(events[1]?.error?.code).toBeDefined();
    expect(events[2]?.ok).toBe(true);
    expect(events[2]?.result).toEqual({ message: "Hello, Ada!" });
  });
});

test("block.dev refuses declared effects and reports handler crash errors", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./effects" });
    const manifestPath = join(root, "effects", "forge.block.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      operations: Record<string, { effects: string[] }>;
    };
    manifest.operations["effects.run"]!.effects = ["files:write"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const effectResult = await runBlockDev(
      root,
      {
        path: "./effects",
        op: "effects.run",
        input: { name: "Ada" },
        watch: false,
      },
      { approve: allowApproval },
    );
    expect(effectResult.events[0]?.ok).toBe(false);
    expect(effectResult.events[0]?.error?.code).toBe("GRANT_REQUIRED");

    createBlockScaffold(root, { path: "./crasher" });
    writeFileSync(
      join(root, "crasher", "index.cjs"),
      'module.exports = { "crasher.run": () => { throw new Error("boom"); } };\n',
    );
    const crashResult = await runBlockDev(
      root,
      {
        path: "./crasher",
        op: "crasher.run",
        input: { name: "Ada" },
        watch: false,
      },
      { approve: allowApproval },
    );
    expect(crashResult.events[0]?.ok).toBe(false);
    expect(crashResult.reloads).toBe(1);
    expect(crashResult.events[0]?.error).toMatchObject({
      code: "BLOCK_EXECUTION_FAILED",
      message: "Block execution failed",
    });
  });
});

test("block.dev refuses MCP and non-foreground calls and bypasses the daemon", async () => {
  await withTempProject(async (root, deviceRoot) => {
    createBlockScaffold(root, { path: "./untrusted" });
    const entry = discoveryOperations.find((item) => item.op === "block.dev");
    expect(entry?.declaration.foregroundOnly).toBe(true);
    expect(entry?.declaration.callers).toEqual(["human"]);
    expect(
      await daemonCliCall(
        ["block", "dev", "./untrusted"],
        { FORGE_DEVICE_ROOT: deviceRoot },
        root,
      ),
    ).toEqual({ kind: "failed" });
    expect(
      await daemonCliCall(
        ["--project", root, "block", "dev", "./untrusted"],
        { FORGE_DEVICE_ROOT: deviceRoot },
        root,
      ),
    ).toEqual({ kind: "failed" });
    const assembly = await createAssembly({
      root,
      deviceRoot,
      providers: { env: { FORGE_DEVICE_ROOT: deviceRoot } },
    });
    try {
      const nonForeground = await dispatch(
        assembly.catalog,
        "block.dev",
        { path: "./untrusted", watch: false },
        { caller: "human", foreground: false },
      );
      expect(nonForeground.ok).toBe(false);
      const viaMcp = await dispatch(
        assembly.mcpCatalog,
        "block.dev",
        { path: "./untrusted", watch: false },
        { caller: "agent", foreground: false },
      );
      expect(viaMcp.ok).toBe(false);
      const viaMcpCatalogCall = await dispatch(
        assembly.mcpCatalog,
        "catalog.call",
        { op: "block.dev", input: { path: "./untrusted", watch: false } },
        { caller: "agent", foreground: false },
      );
      expect(viaMcpCatalogCall.ok).toBe(false);
      expect(existsSync(join(deviceRoot, "trust.sqlite"))).toBe(false);
      expect(existsSync(join(root, ".forge", "config.yaml"))).toBe(false);
    } finally {
      await assembly.close();
    }
  });
});

test("block.dev closes its watcher on abort", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./abortme" });
    const controller = new AbortController();
    let closed = false;
    const result = await runBlockDev(
      root,
      { path: "./abortme", op: "abortme.run", input: { name: "Ada" } },
      {
        approve: allowApproval,
        signal: controller.signal,
        onWatcher: (watcher) => {
          const originalClose = watcher.close.bind(watcher);
          watcher.close = () => {
            closed = true;
            originalClose();
          };
          controller.abort();
        },
      },
    );
    expect(result.reloads).toBe(1);
    expect(closed).toBe(true);
  });
});
