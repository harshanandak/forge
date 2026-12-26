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
import { createAssembly } from "../../src/assembly/index.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";

setDefaultTimeout(30_000);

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
    let capturedDevRoot = "";
    const result = await runBlockDev(
      root,
      {
        path: "./sample",
        op: "sample.run",
        input: { name: "Ada" },
        watch: false,
      },
      { onDevRoot: (dir) => (capturedDevRoot = dir) },
    );
    expect(result.reloads).toBe(1);
    expect(result.cleanedUp).toBe(true);
    expect(result.lastDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.events[0]?.ok).toBe(true);
    expect(result.events[0]?.result).toEqual({ message: "Hello, Ada!" });
    expect(capturedDevRoot).not.toBe("");
    expect(existsSync(capturedDevRoot)).toBe(false);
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

test("block.dev refuses declared effects and cleans up after a handler crash", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./effects" });
    const manifestPath = join(root, "effects", "forge.block.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      operations: Record<string, { effects: string[] }>;
    };
    manifest.operations["effects.run"]!.effects = ["files:write"];
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const effectResult = await runBlockDev(root, {
      path: "./effects",
      op: "effects.run",
      input: { name: "Ada" },
      watch: false,
    });
    expect(effectResult.events[0]?.ok).toBe(false);
    expect(effectResult.events[0]?.error?.code).toBe("GRANT_REQUIRED");

    createBlockScaffold(root, { path: "./crasher" });
    writeFileSync(
      join(root, "crasher", "index.cjs"),
      'module.exports = { "crasher.run": () => { throw new Error("boom"); } };\n',
    );
    let devRoot = "";
    const crashResult = await runBlockDev(
      root,
      {
        path: "./crasher",
        op: "crasher.run",
        input: { name: "Ada" },
        watch: false,
      },
      { onDevRoot: (dir) => (devRoot = dir) },
    );
    expect(crashResult.events[0]?.ok).toBe(false);
    expect(crashResult.events[0]?.error?.message).toContain("boom");
    expect(crashResult.cleanedUp).toBe(true);
    expect(existsSync(devRoot)).toBe(false);
  });
});

test("block.dev refuses MCP and non-foreground calls and leaves device trust and config untouched", async () => {
  await withTempProject(async (root, deviceRoot) => {
    createBlockScaffold(root, { path: "./untrusted" });
    const entry = discoveryOperations.find((item) => item.op === "block.dev");
    expect(entry?.declaration.foregroundOnly).toBe(true);
    expect(entry?.declaration.callers).toEqual(["human"]);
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

test("block.dev closes its watcher and removes its throwaway directory on abort", async () => {
  await withTempProject(async (root) => {
    createBlockScaffold(root, { path: "./abortme" });
    const controller = new AbortController();
    let devRoot = "";
    let closed = false;
    const result = await runBlockDev(
      root,
      { path: "./abortme", op: "abortme.run", input: { name: "Ada" } },
      {
        signal: controller.signal,
        onDevRoot: (dir) => (devRoot = dir),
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
    expect(result.cleanedUp).toBe(true);
    expect(existsSync(devRoot)).toBe(false);
  });
});
