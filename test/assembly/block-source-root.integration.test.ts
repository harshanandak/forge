import {
  grantCommand,
  grantCommands,
} from "../../src/assembly/grant-command.ts";
import { relay } from "../fixtures/owner-approval.ts";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { blockCapture } from "../../src/assembly/capture.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { reportFixture } from "../blocks/report/fixtures.ts";
import { publishAs } from "../support/shipped-blocks.ts";

setDefaultTimeout(30_000);

test("grant repairs fit the error schema for full operations and blocks", () => {
  const commands = grantCommands("sha256:" + "a".repeat(64), ["files:read"]);
  expect(commands).toHaveLength(2);
  expect(commands[0]).not.toBe(commands[1]);
  for (const command of commands)
    expect(command).toMatch(/^.+: npx forge config grant [^\n]+$/);
  const effects = Array.from(
    { length: 128 * 16 },
    (_, i) => "external:" + String(i).padStart(55, "a"),
  );
  for (const count of [16, effects.length]) {
    const repair = grantCommand(
      "sha256:" + "a".repeat(64),
      effects.slice(0, count),
    );
    expect(repair.length).toBeLessThanOrEqual(2000);
  }
});

test("routing requires files:read on at least one operation at check and startup", async () => {
  const root = mkdtempSync(join(tmpdir(), "routing-check-"));
  try {
    mkdirSync(join(root, ".forge"));
    writeCustomBlock(join(root, "router"), {
      id: "example.org/router",
      op: "router.run",
      requires: [{ slot: "routing", interface: "forge.routing-source@1" }],
    });
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { router: { source: { path: "./router" } } },
      }),
    );
    const opened = await openDevice(root, join(root, "device"));
    try {
      const reason = expect.stringMatching(/router.*files:read/) as string;
      expect(
        await opened.call("block.check", { path: "./router" }),
      ).toMatchObject({ ok: false, error: { message: reason } });
      expect(await opened.call("block.reconcile")).toMatchObject({
        result: { blocks: [{ status: "invalid", reason }] },
      });
    } finally {
      await opened.assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const example = resolve(import.meta.dirname, "../../examples/hello-block");

async function fixture(kind: "plain" | "internal" | "outside" | "parent") {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-block-root-"));
  const root = join(sandbox, "project");
  const outside = join(sandbox, "project-other");
  let assembly: Awaited<ReturnType<typeof createAssembly>> | undefined;
  const capture = spyOn(blockCapture, "open");
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    const target =
      kind === "outside" || kind === "parent"
        ? join(outside, "sample")
        : join(root, "real", "sample");
    cpSync(example, target, { recursive: true });
    let path = "./real/sample";
    if (kind === "parent") {
      symlinkSync(outside, join(root, "alias"), "junction");
      path = "./alias/sample";
    } else if (kind !== "plain") {
      symlinkSync(target, join(root, "alias"), "junction");
      path = "./alias";
    }
    const config = join(root, ".forge/config.yaml");
    const configure = (enabled: boolean) =>
      writeFileSync(
        config,
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: enabled ? { sample: { source: { path } } } : {},
        }),
      );
    configure(false);
    assembly = await createAssembly({
      root,
      deviceRoot: join(sandbox, "device"),
      providers: { env: {} },
    });
    const owned = assembly;
    return {
      assembly: owned,
      capture,
      config,
      configure,
      path,
      target: realpathSync.native(target),
      call: (op: string, input: unknown = {}) =>
        owned.catalog.invoke({
          schemaVersion: "forge.invocation/1",
          requestId: op,
          op,
          input,
          caller: "human",
          context: localContext(owned, { kind: "human", id: "test" }),
        }),
      async close() {
        capture.mockRestore();
        await owned.close();
        rmSync(sandbox, { recursive: true, force: true });
      },
    };
  } catch (error) {
    capture.mockRestore();
    await assembly?.close();
    rmSync(sandbox, { recursive: true, force: true });
    throw error;
  }
}

test("a configured missing folder retains capture's PROVIDER_MISSING error", async () => {
  const f = await fixture("plain");
  try {
    f.configure(true);
    rmSync(f.target, { recursive: true });
    f.capture.mockClear();
    expect(await f.call("config.show")).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
      result: { valid: false },
    });
    expect(f.assembly.catalog.unavailable()).toMatchObject([
      { name: "sample", error: { code: "PROVIDER_MISSING" } },
    ]);
    // The folder is missing, so canonicalize its existing parent on both sides.
    const nativeParent = (path: string) =>
      join(realpathSync.native(dirname(path)), basename(path));
    expect(f.capture.mock.calls.map(([root]) => nativeParent(root))).toContain(
      nativeParent(f.target),
    );
  } finally {
    await f.close();
  }
});

for (const kind of ["outside", "parent"] as const) {
  test(`configured ${kind} link is refused before capture, including declaration probes`, async () => {
    const f = await fixture(kind);
    try {
      f.configure(true);
      f.capture.mockClear();
      const shown = await f.call("config.show");
      expect(shown).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
        result: { valid: false },
      });
      const unavailable = f.assembly.catalog.unavailable();
      expect(unavailable).toHaveLength(1);
      expect(unavailable[0]).toMatchObject({
        name: "sample",
        error: { code: "INPUT_INVALID" },
      });
      expect(unavailable[0]!.reason).toContain(f.path);
      expect(unavailable[0]!.reason).toContain("resolves outside the project");
      expect(unavailable[0]!.reason).not.toContain(f.target);
      expect((await f.call("hello.say", { name: "World" })).ok).toBe(false);
      expect(
        f.capture.mock.calls.map(([root]) => realpathSync.native(root)),
      ).not.toContain(f.target);
    } finally {
      await f.close();
    }
  });

  test(`block.add refuses an ${kind} link without capture or config changes`, async () => {
    const f = await fixture(kind);
    try {
      const before = readFileSync(f.config);
      f.capture.mockClear();
      const added = await f.call("block.add", { path: f.path });
      expect(added).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      expect(readFileSync(f.config)).toEqual(before);
      expect(
        f.capture.mock.calls.map(([root]) => realpathSync.native(root)),
      ).not.toContain(f.target);
      // An explicit check has the caller's authority to inspect this folder.
      expect(await f.call("block.check", { path: f.path })).toMatchObject({
        ok: true,
        result: { blockId: "example.org/hello" },
      });
    } finally {
      await f.close();
    }
  });
}

for (const kind of ["plain", "internal"] as const) {
  test(`configured ${kind} source and block.add still capture an in-project block`, async () => {
    const f = await fixture(kind);
    try {
      f.configure(true);
      f.capture.mockClear();
      expect(await f.call("config.show")).toMatchObject({
        ok: true,
        result: { valid: true },
      });
      expect(f.assembly.catalog.unavailable()).toEqual([]);
      // Configured sources reach capture with the canonical folder identity.
      expect(f.capture.mock.calls.map(([root]) => root)).toContain(f.target);
      f.configure(false);
      expect(await f.call("block.add", { path: f.path })).toMatchObject({
        ok: true,
        result: { blockId: "example.org/hello" },
      });
      expect(readFileSync(f.config, "utf8")).toContain(f.path);
    } finally {
      await f.close();
    }
  });
}

test.skipIf(process.platform !== "win32")(
  "block.add replaces an attached work block with an unadmitted path copy and reuses it on Windows",
  async () => {
    using f = reportFixture();
    const path = "./real/sample";
    f.configure({ work: { source: { path: "./attached" } } });
    for (const folder of ["./attached", path]) {
      cpSync(
        resolve(import.meta.dirname, "../../dist/src/blocks/work"),
        join(f.root, folder),
        { recursive: true },
      );
      publishAs("acme/work", join(f.root, folder));
    }
    await f.withAssembly(async ({ assembly, call }) => {
      expect(assembly.catalog.unavailable()).toEqual([]);
      const first = await call("block.add", { path });
      if (!first.ok)
        throw new Error(`${first.error.code}: ${first.error.message}`);
      expect(first.result).toMatchObject({ admitted: false });
      expect(await call("issue.show", { id: "project-1" })).toMatchObject({
        ok: false,
        error: { code: "ADMISSION_REQUIRED" },
      });
      const before = readFileSync(f.config);
      expect(before.toString("utf8")).toContain(path);
      expect(
        await call("block.add", { path: ".\\REAL\\SAMPLE" }),
      ).toMatchObject({
        ok: true,
        result: first.result,
      });
      expect(readFileSync(f.config)).toEqual(before);
    });
  },
);

async function openDevice(root: string, deviceRoot: string) {
  const assembly = await createAssembly({
    root,
    deviceRoot,
    providers: { env: {} },
  });
  const call = (op: string, input: unknown = {}) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: op,
      op,
      input,
      caller: "human",
      context: localContext(assembly, { kind: "human", id: "test" }),
    });
  return { assembly, call };
}

function writeCustomBlock(
  target: string,
  options: {
    id: string;
    op: string;
    context?: "stateless" | "project";
    effects?: readonly string[];
    markerPath?: string;
    version?: string;
    requires?: readonly { slot: string; interface: string }[];
    readOp?: string;
  },
) {
  mkdirSync(target, { recursive: true });
  const operation = (effects: readonly string[]) => ({
    input: "input.schema.json",
    output: "output.schema.json",
    context: options.context ?? "stateless",
    timeoutMs: 1000,
    effects,
    idempotent: true,
    callers: ["human", "agent"],
    stability: "stable",
  });
  const operations = {
    [options.op]: operation(options.effects ?? []),
    ...(options.readOp && {
      [options.readOp]: operation([options.readOp.replace(".", ":")]),
    }),
  };
  writeFileSync(
    join(target, "forge.block.json"),
    JSON.stringify({
      schemaVersion: "forge.block/1",
      id: options.id,
      version: options.version ?? "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "index.cjs",
      docs: "docs.json",
      ...(options.requires && { requires: options.requires }),
      operations,
    }),
  );
  writeFileSync(
    join(target, "input.schema.json"),
    JSON.stringify({
      type: "object",
      properties: {},
      additionalProperties: false,
    }),
  );
  writeFileSync(
    join(target, "output.schema.json"),
    JSON.stringify({
      type: "object",
      required: ["ok"],
      properties: { ok: { type: "boolean" } },
      additionalProperties: false,
    }),
  );
  writeFileSync(
    join(target, "docs.json"),
    JSON.stringify({
      operations: Object.fromEntries(
        Object.keys(operations).map((op) => [
          op,
          {
            title: op,
            summary: `Run ${op}.`,
            examples: [{ input: {}, output: { ok: true } }],
          },
        ]),
      ),
    }),
  );
  const marker = options.markerPath
    ? `require("node:fs").writeFileSync(${JSON.stringify(options.markerPath)}, "ran");`
    : "";
  writeFileSync(
    join(target, "index.cjs"),
    `const run = async () => { ${marker} return { ok: true }; };\nmodule.exports = { ${Object.keys(
      operations,
    )
      .map((op) => `${JSON.stringify(op)}: run`)
      .join(", ")} };\n`,
  );
}

test("block.reconcile tracks admission across two devices and invalidates on handler byte changes", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-reconcile-devices-"));
  const root = join(sandbox, "project");
  const deviceA = join(sandbox, "device-a");
  const deviceB = join(sandbox, "device-b");
  const marker = join(sandbox, "handler-ran");
  let firstA: Awaited<ReturnType<typeof openDevice>> | undefined;
  let firstB: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    const blockDir = join(root, "blocks", "sample");
    writeCustomBlock(blockDir, {
      id: "example.org/sample",
      op: "sample.ping",
      markerPath: marker,
    });
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { sample: { source: { path: "./blocks/sample" } } },
      }),
    );
    firstA = await openDevice(root, deviceA);
    firstB = await openDevice(root, deviceB);

    const initialB = await firstB.call("block.reconcile");
    expect(initialB).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: {
        ready: false,
        cloudBound: false,
        blocks: [
          {
            instance: "sample",
            blockId: "example.org/sample",
            source: { path: "./blocks/sample" },
            status: "admission_required",
            missingEffects: [],
          },
        ],
      },
    });
    const initialDigest = (
      initialB as { result: { blocks: { digest: string }[] } }
    ).result.blocks[0]!.digest;
    expect(initialDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(existsSync(deviceB)).toBe(false);

    expect(
      await relay(firstA.call, "block.admit", { digest: initialDigest }),
    ).toMatchObject({ ok: true });
    expect(await firstA.call("block.reconcile")).toMatchObject({
      ok: true,
      result: {
        ready: true,
        blocks: [{ instance: "sample", status: "ready", next: [] }],
      },
    });

    expect(await firstB.call("block.reconcile")).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: {
        ready: false,
        blocks: [
          {
            instance: "sample",
            digest: initialDigest,
            status: "admission_required",
            next: [`npx forge block admit ${initialDigest}`],
          },
        ],
      },
    });
    expect(await firstB.call("sample.ping")).toMatchObject({
      ok: false,
      error: { code: "ADMISSION_REQUIRED" },
    });
    expect(existsSync(marker)).toBe(false);

    expect(
      await relay(firstB.call, "block.admit", { digest: initialDigest }),
    ).toMatchObject({ ok: true });
    expect(await firstB.call("block.reconcile")).toMatchObject({
      ok: true,
      result: {
        ready: true,
        blocks: [{ instance: "sample", status: "ready", next: [] }],
      },
    });

    writeFileSync(
      join(blockDir, "index.cjs"),
      `${readFileSync(join(blockDir, "index.cjs"), "utf8")}// changed\n`,
    );
    const changedA = await firstA.call("block.reconcile");
    const changedB = await firstB.call("block.reconcile");
    const newDigest = (changedA as { result: { blocks: { digest: string }[] } })
      .result.blocks[0]!.digest;
    expect(newDigest).not.toBe(initialDigest);
    for (const reply of [changedA, changedB]) {
      expect(reply).toMatchObject({
        ok: false,
        status: "INCOMPLETE",
        result: {
          ready: false,
          blocks: [
            {
              instance: "sample",
              digest: newDigest,
              status: "admission_required",
              next: [`npx forge block admit ${newDigest}`],
            },
          ],
        },
      });
    }
    expect(await firstA.call("sample.ping")).toMatchObject({
      ok: false,
      error: { code: "ADMISSION_REQUIRED" },
    });
    expect(await firstB.call("sample.ping")).toMatchObject({
      ok: false,
      error: { code: "ADMISSION_REQUIRED" },
    });
    expect(existsSync(marker)).toBe(false);
  } finally {
    await firstA?.assembly.close();
    await firstB?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

test("block.reconcile reports missing source, missing grant, skips disabled, writes nothing, and hides absolute paths", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-reconcile-states-"));
  const root = join(sandbox, "project");
  const device = join(sandbox, "device");
  const marker = join(sandbox, "effect-ran");
  let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeCustomBlock(join(root, "blocks", "alpha"), {
      id: "example.org/alpha",
      op: "alpha.ping",
    });
    writeCustomBlock(join(root, "blocks", "grantme"), {
      id: "example.org/grantme",
      op: "grantme.run",
      effects: ["alpha:write"],
      markerPath: marker,
    });
    const configPath = join(root, ".forge/config.yaml");
    const configText = JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        alpha: { source: { path: "./blocks/alpha" } },
        disabled: { enabled: false, source: { path: "./blocks/nope" } },
        grantme: { source: { path: "./blocks/grantme" } },
        missing: { source: { path: "./blocks/missing" } },
      },
    });
    writeFileSync(configPath, configText);

    opened = await openDevice(root, device);
    const before = await opened.call("block.reconcile");
    expect(existsSync(device)).toBe(false);
    expect(readFileSync(configPath, "utf8")).toBe(configText);

    const serialized = JSON.stringify(before);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(device);
    expect(serialized).not.toContain(realpathSync.native(root));

    const beforeBlocks = (
      before as {
        result: {
          ready: boolean;
          blocks: {
            instance: string;
            status: string;
            digest?: string;
            missingEffects: string[];
            next: string[];
          }[];
        };
      }
    ).result;
    expect(beforeBlocks.ready).toBe(false);
    expect(beforeBlocks.blocks.map((b) => b.instance)).toEqual([
      "alpha",
      "grantme",
      "missing",
    ]);
    expect(beforeBlocks.blocks[0]).toMatchObject({
      instance: "alpha",
      blockId: "example.org/alpha",
      status: "admission_required",
    });
    expect(beforeBlocks.blocks[1]).toMatchObject({
      instance: "grantme",
      blockId: "example.org/grantme",
      status: "admission_required",
      missingEffects: ["alpha:write"],
    });
    expect(beforeBlocks.blocks[2]).toMatchObject({
      instance: "missing",
      source: { path: "./blocks/missing" },
      status: "source_missing",
      missingEffects: [],
    });

    const alphaDigest = beforeBlocks.blocks[0]!.digest!;
    const grantDigest = beforeBlocks.blocks[1]!.digest!;
    expect(
      await relay(opened.call, "block.admit", { digest: alphaDigest }),
    ).toMatchObject({ ok: true });
    expect(
      await relay(opened.call, "block.admit", { digest: grantDigest }),
    ).toMatchObject({ ok: true });

    const afterAdmit = await opened.call("block.reconcile");
    expect(afterAdmit).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: {
        ready: false,
        blocks: [
          { instance: "alpha", status: "ready", missingEffects: [], next: [] },
          {
            instance: "grantme",
            status: "grants_required",
            missingEffects: ["alpha:write"],
            next: grantCommands(grantDigest, ["alpha:write"]),
          },
          { instance: "missing", status: "source_missing" },
        ],
      },
    });
    expect(existsSync(marker)).toBe(false);

    expect(
      await relay(opened.call, "config.grant", {
        digest: grantDigest,
        effects: ["alpha:write"],
      }),
    ).toMatchObject({ ok: true });
    expect(await opened.call("block.reconcile")).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: {
        ready: false,
        blocks: [
          { instance: "alpha", status: "ready" },
          {
            instance: "grantme",
            status: "ready",
            missingEffects: [],
            next: [],
          },
          { instance: "missing", status: "source_missing" },
        ],
      },
    });
  } finally {
    await opened?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

test("block.reconcile keeps configuration, provider and path failures distinct and private", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-reconcile-invalid-"));
  const root = join(sandbox, "project");
  const outside = join(sandbox, "Alice Smith (private)", "secret-block");
  let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    mkdirSync(join(root, "node_modules"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(root, "node_modules", "linked"), "junction");
    const slotted = join(root, "blocks", "it's slotted");
    writeCustomBlock(slotted, { id: "example.org/slotted", op: "slotted.run" });
    const manifestPath = join(slotted, "forge.block.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        ...(JSON.parse(readFileSync(manifestPath, "utf8")) as object),
        requires: [{ slot: "remote", interface: "example.remote@1.0.0" }],
      }),
    );
    mkdirSync(join(root, "blocks", "broken"));
    writeFileSync(join(root, "blocks", "broken", "forge.block.json"), "{}");
    const config = join(root, ".forge/config.yaml");
    writeFileSync(
      config,
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          linked: { source: { package: "linked" } },
          pathname: { source: { package: outside.replaceAll("\\", "/") } },
          slotted: { source: { path: "./blocks/it's slotted" } },
          unprefixed: { source: { path: "blocks/broken" } },
          uninstalled: { source: { package: "not-installed" } },
        },
      }),
    );
    opened = await openDevice(root, join(sandbox, "device"));
    const result = await opened.call("block.reconcile");
    expect(result).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: {
        ready: false,
        blocks: [
          { instance: "linked", status: "invalid" },
          {
            instance: "pathname",
            status: "invalid",
            source: { package: "[invalid package name]" },
          },
          {
            instance: "slotted",
            status: "invalid",
            next: ["npx forge block check './blocks/it'\\''s slotted'"],
          },
          { instance: "uninstalled", status: "source_missing" },
          {
            instance: "unprefixed",
            status: "invalid",
            next: ["npx forge block check ./blocks/broken"],
          },
        ],
      },
    });
    const serialized = JSON.stringify(result);
    for (const fragment of ["Alice", "Smith", "private)", "secret-block"])
      expect(serialized).not.toContain(fragment);
    await opened.assembly.close();
    opened = undefined;

    writeFileSync(config, "[]");
    opened = await openDevice(root, join(sandbox, "device"));
    expect(await opened.call("block.reconcile")).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
  } finally {
    await opened?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

test("block.reconcile names custom project-state write operations blocked on a cloud-bound project", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-reconcile-cloud-"));
  const root = join(sandbox, "project");
  const device = join(sandbox, "device");
  let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    bindCloudProject(root);
    writeCustomBlock(join(root, "blocks", "writer"), {
      id: "example.org/writer",
      op: "writer.save",
      context: "project",
      effects: ["writer:write"],
      requires: [{ slot: "state", interface: "forge.state@1" }],
    });
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { writer: { source: { path: "./blocks/writer" } } },
      }),
    );

    opened = await openDevice(root, device);
    expect(await opened.call("block.reconcile")).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: {
        ready: false,
        cloudBound: true,
        blocks: [
          {
            instance: "writer",
            blockId: "example.org/writer",
            status: "admission_required",
            missingEffects: ["writer:write"],
            cloudBlockedOperations: ["writer.save"],
          },
        ],
      },
    });
  } finally {
    await opened?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

function bindCloudProject(root: string): void {
  const identity = "11111111-1111-4111-8111-111111111111";
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge/project.json"),
    JSON.stringify({ schema: 1, id: identity }),
  );
  writeFileSync(
    join(root, ".forge/cloud.json"),
    JSON.stringify({
      schema: 1,
      identity,
      origin: "https://cloud.example",
      project: "sample-project",
    }),
  );
}

async function openCustomBlock(
  sandbox: string,
  name: string,
  state: boolean,
  cloud: boolean,
) {
  const root = join(sandbox, `${name}-${cloud ? "cloud" : "local"}`);
  if (cloud) bindCloudProject(root);
  else mkdirSync(join(root, ".forge"), { recursive: true });
  writeCustomBlock(join(root, "blocks", name), {
    id: `example.org/${name}`,
    op: `${name}.save`,
    context: "project",
    effects: [`${name}:write`],
    ...(state
      ? { requires: [{ slot: "state", interface: "forge.state@1" }] }
      : {}),
    readOp: `${name}.read`,
  });
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: { source: { builtin: "forge/work" } },
        [name]: { source: { path: `./blocks/${name}` } },
      },
    }),
  );
  const { assembly, call } = await openDevice(root, `${root}-device`);
  const checked = await call("block.check", { path: `./blocks/${name}` });
  const { digest } = (checked as unknown as { result: { digest: string } })
    .result;
  return {
    call,
    digest,
    close: () => assembly.close(),
    admit: async () =>
      expect(await relay(call, "block.admit", { digest })).toMatchObject({
        ok: true,
      }),
    grant: async (...effects: string[]) =>
      expect(
        await relay(call, "config.grant", { digest, effects }),
      ).toMatchObject({ ok: true }),
    reconcile: async () =>
      (
        (await call("block.reconcile")) as unknown as {
          result: { ready: boolean; blocks: Record<string, unknown>[] };
        }
      ).result,
  };
}

test("block.reconcile reports unsupported cloud project state apart from missing grants, as the run-time refusal does", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-reconcile-unsupported-"));
  const cloud = await openCustomBlock(sandbox, "writer", true, true);
  const local = await openCustomBlock(sandbox, "writer", true, false);
  try {
    const unsupported = {
      instance: "writer",
      reason: expect.stringContaining(
        "cloud-bound projects do not support",
      ) as string,
      cloudBlockedOperations: ["writer.save"],
    };
    await cloud.admit();
    const both = await cloud.reconcile();
    expect(both.blocks).toHaveLength(1);
    expect(both.blocks[0]).toMatchObject({
      ...unsupported,
      status: "grants_required",
      missingEffects: ["writer:read", "writer:write"],
      next: grantCommands(cloud.digest, ["writer:read"]),
    });
    await cloud.grant("writer:read");
    expect((await cloud.reconcile()).blocks[0]).toMatchObject({
      ...unsupported,
      status: "cloud_unsupported",
      missingEffects: ["writer:write"],
      next: [],
    });
    await cloud.grant("writer:read", "writer:write");
    expect(await cloud.reconcile()).toMatchObject({
      ready: false,
      blocks: [
        { ...unsupported, status: "cloud_unsupported", missingEffects: [] },
      ],
    });
    expect(await cloud.call("writer.save")).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("connected to Forge cloud") as string,
      },
    });

    await local.admit();
    await local.grant("writer:read", "writer:write");
    const plain = await local.reconcile();
    expect(plain).toMatchObject({ ready: true, blocks: [{ next: [] }] });
    expect(plain.blocks[0]).not.toHaveProperty("reason");
    expect(plain.blocks[0]).not.toHaveProperty("cloudBlockedOperations");
    expect(await local.call("writer.save")).toMatchObject({ ok: true });
  } finally {
    await cloud.close();
    await local.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

test("block.reconcile calls a cloud project's block ready when it declares a write but uses no project state, and it runs", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-reconcile-stateless-"));
  const cloud = await openCustomBlock(sandbox, "logger", false, true);
  try {
    await cloud.admit();
    await cloud.grant("logger:read", "logger:write");
    expect(await cloud.call("logger.save")).toMatchObject({ ok: true });
    const reconciled = await cloud.reconcile();
    expect(reconciled).toMatchObject({
      ready: true,
      blocks: [{ instance: "logger", status: "ready", next: [] }],
    });
    expect(reconciled.blocks[0]).not.toHaveProperty("cloudBlockedOperations");
  } finally {
    await cloud.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

test("block.add disambiguates colliding manifest ids and keeps non-colliding short names", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-block-collision-"));
  const root = join(sandbox, "project");
  const device = join(sandbox, "device");
  let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeCustomBlock(join(root, "blocks", "io-logger"), {
      id: "io.example/logger",
      op: "io-logger.ping",
    });
    writeCustomBlock(join(root, "blocks", "org-logger"), {
      id: "org.example/logger",
      op: "org-logger.ping",
    });
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({ schemaVersion: "forge.config/1", blocks: {} }),
    );
    opened = await openDevice(root, device);

    expect(
      await opened.call("block.add", { path: "./blocks/io-logger" }),
    ).toMatchObject({ ok: true, result: { blockId: "io.example/logger" } });
    const first = (await opened.call("config.show")) as {
      ok: true;
      result: {
        effective: { blocks: Record<string, { source: { path: string } }> };
      };
    };
    expect(Object.keys(first.result.effective.blocks).sort()).toEqual([
      "logger",
      "work",
    ]);

    expect(
      await opened.call("block.add", { path: "./blocks/org-logger" }),
    ).toMatchObject({ ok: true, result: { blockId: "org.example/logger" } });
    const second = (await opened.call("config.show")) as {
      ok: true;
      result: {
        effective: { blocks: Record<string, { source: { path: string } }> };
      };
    };
    expect(Object.keys(second.result.effective.blocks).sort()).toEqual([
      "logger",
      "org-example-logger",
      "work",
    ]);
    expect(second.result.effective.blocks.logger?.source).toEqual({
      path: "./blocks/io-logger",
    });
    expect(
      second.result.effective.blocks["org-example-logger"]?.source,
    ).toEqual({
      path: "./blocks/org-logger",
    });
  } finally {
    await opened?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

for (const kept of ["missing", "working"] as const) {
  test(`block.add never repoints a ${kept} block configured under the fallback name`, async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "forge-block-fallback-"));
    const root = join(sandbox, "project");
    const device = join(sandbox, "device");
    const config = join(root, ".forge/config.yaml");
    let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
    try {
      mkdirSync(join(root, ".forge"), { recursive: true });
      writeCustomBlock(join(root, "blocks", "io-logger"), {
        id: "io.example/logger",
        op: "io-logger.ping",
      });
      if (kept === "working")
        writeCustomBlock(join(root, "blocks", "kept"), {
          id: "org.example/logger",
          op: "org-logger.ping",
        });
      writeCustomBlock(join(root, "blocks", "incoming"), {
        id: "org.example/logger",
        op: "org-logger.ping",
      });
      writeFileSync(
        config,
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: {
            logger: { source: { path: "./blocks/io-logger" } },
            "org-example-logger": { source: { path: "./blocks/kept" } },
          },
        }),
      );
      const before = readFileSync(config, "utf8");
      opened = await openDevice(root, device);
      expect(
        await opened.call("block.add", { path: "./blocks/incoming" }),
      ).toMatchObject({ ok: false, error: { code: "NOUN_COLLISION" } });
      expect(readFileSync(config, "utf8")).toBe(before);
    } finally {
      await opened?.assembly.close();
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
}

test("block.add refuses a third collision when short and derived names are taken", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-block-third-"));
  const root = join(sandbox, "project");
  const device = join(sandbox, "device");
  let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeCustomBlock(join(root, "blocks", "io-logger"), {
      id: "io.example/logger",
      op: "io-logger.ping",
    });
    writeCustomBlock(join(root, "blocks", "taken-full"), {
      id: "io.example/org-example-logger",
      op: "taken-logger.ping",
    });
    writeCustomBlock(join(root, "blocks", "org-logger"), {
      id: "org.example/logger",
      op: "org-logger.ping",
    });
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({ schemaVersion: "forge.config/1", blocks: {} }),
    );
    opened = await openDevice(root, device);
    expect(
      await opened.call("block.add", { path: "./blocks/io-logger" }),
    ).toMatchObject({ ok: true });
    expect(
      await opened.call("block.add", { path: "./blocks/taken-full" }),
    ).toMatchObject({ ok: true });
    expect(
      await opened.call("block.add", { path: "./blocks/org-logger" }),
    ).toMatchObject({ ok: false, error: { code: "NOUN_COLLISION" } });
    const shown = (await opened.call("config.show")) as {
      ok: true;
      result: {
        effective: { blocks: Record<string, { source: { path: string } }> };
      };
    };
    expect(Object.keys(shown.result.effective.blocks).sort()).toEqual([
      "logger",
      "org-example-logger",
      "work",
    ]);
  } finally {
    await opened?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

test("block.add validates the same captured block when files change before config apply", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-block-single-capture-"));
  const root = join(sandbox, "project");
  const device = join(sandbox, "device");
  const blockDir = join(root, "blocks", "sample");
  const originalOpen = blockCapture.open.bind(blockCapture);
  let opens = 0;
  const captureSpy = spyOn(blockCapture, "open").mockImplementation(
    (target, shipped) => {
      const handle = originalOpen(target, shipped);
      if (realpathSync.native(target) === realpathSync.native(blockDir)) {
        opens += 1;
        if (opens === 1) {
          const inner = handle.value;
          return {
            ownership: handle.ownership,
            value: {
              ...(inner.manifestPath === undefined
                ? {}
                : { manifestPath: inner.manifestPath }),
              read(name, maxBytes) {
                const data = inner.read(name, maxBytes);
                if (name === "index.cjs") {
                  writeFileSync(
                    join(blockDir, "forge.block.json"),
                    "{invalid-json",
                  );
                }
                return data;
              },
            },
          };
        }
      }
      return handle;
    },
  );
  let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeCustomBlock(blockDir, {
      id: "io.example/sample",
      op: "sample.ping",
    });
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({ schemaVersion: "forge.config/1", blocks: {} }),
    );
    opened = await openDevice(root, device);
    const added = await opened.call("block.add", { path: "./blocks/sample" });
    expect(added).toMatchObject({
      ok: true,
      result: { blockId: "io.example/sample" },
    });
    expect(opens).toBe(1);
  } finally {
    captureSpy.mockRestore();
    await opened?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);

type Reconciled = {
  result: { blocks: { digest: string; admittedBefore?: unknown[] }[] };
};
async function withChangingBlock(
  run: (f: {
    root: string;
    device: string;
    marker: string;
    call: Awaited<ReturnType<typeof openDevice>>["call"];
    write(version: string, effects: readonly string[]): void;
    current(): Promise<Reconciled["result"]["blocks"][number]>;
    approve(effects: readonly string[]): Promise<string>;
  }) => Promise<void>,
) {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-reconcile-changes-"));
  const root = join(sandbox, "project");
  const device = join(sandbox, "device");
  const marker = join(sandbox, "handler-ran");
  let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { sample: { source: { path: "./blocks/sample" } } },
      }),
    );
    const { call } = (opened = await openDevice(root, device));
    const current = async () =>
      ((await call("block.reconcile")) as unknown as Reconciled).result
        .blocks[0]!;
    await run({
      root,
      device,
      marker,
      call,
      current,
      write: (version, effects) =>
        writeCustomBlock(join(root, "blocks/sample"), {
          id: "example.org/sample",
          op: "sample.ping",
          markerPath: marker,
          version,
          effects,
        }),
      async approve(effects) {
        const { digest } = await current();
        expect(await relay(call, "block.admit", { digest })).toMatchObject({
          ok: true,
        });
        if (effects.length > 0)
          expect(
            await relay(call, "config.grant", { digest, effects }),
          ).toMatchObject({ ok: true });
        return digest;
      },
    });
  } finally {
    await opened?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}

const unknown = ["version", "operations"];
for (const [name, before, after, compared] of [
  [
    "a new effect",
    ["sample:read"],
    ["sample:read", "sample:write"],
    { newEffects: ["sample:write"], droppedEffects: [] },
  ],
  [
    "a dropped effect",
    ["sample:read", "sample:write"],
    ["sample:read"],
    { newEffects: [], droppedEffects: ["sample:write"] },
  ],
  [
    "the same effects",
    ["sample:read"],
    ["sample:read"],
    { newEffects: [], droppedEffects: [] },
  ],
] as const)
  test(`block.reconcile compares a changed block with its earlier admission: ${name}, and the new version does not run`, () =>
    withChangingBlock(async (f) => {
      f.write("1.0.0", before);
      const digest = await f.approve(before);
      f.write("2.0.0", after);
      const changed = await f.current();
      const grant = grantCommands(changed.digest, after);
      expect(changed.digest).not.toBe(digest);
      expect(changed).toMatchObject({
        version: "2.0.0",
        status: "admission_required",
        next: [`npx forge block admit ${changed.digest}`, ...grant],
      });
      expect(changed.admittedBefore).toEqual([
        { digest, ...compared, keptEffects: ["sample:read"], unknown },
      ]);
      expect(await f.call("sample.ping")).toMatchObject({
        ok: false,
        error: { code: "ADMISSION_REQUIRED" },
      });
      expect(existsSync(f.marker)).toBe(false);
      expect(await f.current()).toEqual(changed);
    }));

test("block.reconcile claims no earlier admission for a block that was never admitted or was only asked about", () =>
  withChangingBlock(async (f) => {
    f.write("1.0.0", []);
    const { digest, admittedBefore } = await f.current();
    expect(admittedBefore).toBeUndefined();
    expect(await f.call("block.admit", { digest })).toMatchObject({
      error: { code: "APPROVAL_REQUIRED" },
    });
    f.write("2.0.0", []);
    expect(await f.current()).not.toHaveProperty("admittedBefore");
  }));

test("block.reconcile leaves out an earlier digest whose admission was revoked", () =>
  withChangingBlock(async (f) => {
    f.write("1.0.0", []);
    const digest = await f.approve([]);
    f.write("2.0.0", []);
    expect((await f.current()).admittedBefore).toHaveLength(1);
    expect(await relay(f.call, "block.revoke", { digest })).toMatchObject({
      ok: true,
    });
    expect(await f.current()).not.toHaveProperty("admittedBefore");
  }));

test("block.reconcile lists every earlier admitted digest, newest first, and none once the block is ready", () =>
  withChangingBlock(async (f) => {
    f.write("1.0.0", ["sample:read"]);
    const first = await f.approve(["sample:read"]);
    const approvedBy = Date.now();
    while (Date.now() === approvedBy) await Bun.sleep(1);
    f.write("2.0.0", ["sample:write"]);
    const second = await f.approve(["sample:write"]);
    expect(await f.current()).toMatchObject({ status: "ready" });
    expect(await f.current()).not.toHaveProperty("admittedBefore");
    f.write("3.0.0", ["sample:write"]);
    expect((await f.current()).admittedBefore).toEqual([
      {
        digest: second,
        newEffects: [],
        droppedEffects: [],
        keptEffects: ["sample:write"],
        unknown,
      },
      {
        digest: first,
        newEffects: ["sample:write"],
        droppedEffects: ["sample:read"],
        keptEffects: [],
        unknown,
      },
    ]);
  }));

test("block.reconcile claims nothing about an earlier admission when the block's files are broken", () =>
  withChangingBlock(async (f) => {
    f.write("1.0.0", []);
    await f.approve([]);
    writeFileSync(join(f.root, "blocks/sample/forge.block.json"), "{");
    const broken = await f.current();
    expect(broken).toMatchObject({
      status: "invalid",
      next: ["npx forge block check ./blocks/sample"],
    });
    for (const field of ["version", "digest", "admittedBefore"])
      expect(broken).not.toHaveProperty(field);
  }));

test("block.reconcile does not take a digest in use by, or admitted for, something else as this block's earlier one", () =>
  withChangingBlock(async (f) => {
    f.write("1.0.0", []);
    const digest = await f.approve([]);
    const copy = join(f.root, "blocks/copy");
    cpSync(join(f.root, "blocks/sample"), copy, { recursive: true });
    const config = join(f.root, ".forge/config.yaml");
    const sample = { source: { path: "./blocks/sample" } };
    const configure = (blocks: object) =>
      writeFileSync(
        config,
        JSON.stringify({ schemaVersion: "forge.config/1", blocks }),
      );
    configure({
      sample,
      twin: {
        source: { path: "./blocks/copy" },
        rename: { sample: "twin" },
      },
    });
    f.write("2.0.0", []);
    expect(await f.current()).toMatchObject({ status: "admission_required" });
    expect(await f.current()).not.toHaveProperty("admittedBefore");

    configure({ sample });
    expect((await f.current()).admittedBefore).toHaveLength(1);
    writeCustomBlock(join(f.root, "blocks/sample"), {
      id: "example.org/other",
      op: "sample.ping",
    });
    expect(await f.current()).not.toHaveProperty("admittedBefore");

    const elsewhere = join(f.root, "../elsewhere");
    f.write("1.0.0", []);
    cpSync(f.root, elsewhere, { recursive: true });
    const other = await openDevice(elsewhere, f.device);
    try {
      expect(await other.call("block.admit", { digest })).toMatchObject({
        error: { code: "APPROVAL_REQUIRED" },
      });
      writeCustomBlock(join(elsewhere, "blocks/sample"), {
        id: "example.org/sample",
        op: "sample.ping",
        version: "3.0.0",
      });
      const reply = await other.call("block.reconcile");
      const [block] = (reply as unknown as Reconciled).result.blocks;
      expect(block).toMatchObject({ status: "admission_required" });
      expect(block).not.toHaveProperty("admittedBefore");
    } finally {
      await other.assembly.close();
    }
  }));
