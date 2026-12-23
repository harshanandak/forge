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

setDefaultTimeout(30_000);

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
  "block.add replaces built-in work with an unadmitted path copy and reuses it on Windows",
  async () => {
    using f = reportFixture();
    f.configure({ work: { source: { builtin: "forge/work" } } });
    const path = "./real/sample";
    cpSync(
      resolve(import.meta.dirname, "../../dist/src/blocks/work"),
      join(f.root, path),
      { recursive: true },
    );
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
    requires?: readonly {
      readonly slot: string;
      readonly interface: string;
    }[];
    extraOperations?: Readonly<
      Record<
        string,
        {
          readonly context?: "stateless" | "project" | "device";
          readonly effects?: readonly string[];
        }
      >
    >;
  },
) {
  mkdirSync(target, { recursive: true });
  const operations: Record<string, unknown> = {
    [options.op]: {
      input: "input.schema.json",
      output: "output.schema.json",
      context: options.context ?? "stateless",
      timeoutMs: 1000,
      effects: [...(options.effects ?? [])],
      idempotent: true,
      callers: ["human", "agent"],
      stability: "stable",
    },
  };
  for (const [name, extra] of Object.entries(options.extraOperations ?? {})) {
    operations[name] = {
      input: "input.schema.json",
      output: "output.schema.json",
      context: extra.context ?? "stateless",
      timeoutMs: 1000,
      effects: [...(extra.effects ?? [])],
      idempotent: true,
      callers: ["human", "agent"],
      stability: "stable",
    };
  }
  writeFileSync(
    join(target, "forge.block.json"),
    JSON.stringify({
      schemaVersion: "forge.block/1",
      id: options.id,
      version: "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "index.cjs",
      docs: "docs.json",
      ...(options.requires ? { requires: options.requires } : {}),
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
  const docsOps: Record<string, unknown> = {};
  for (const name of Object.keys(operations)) {
    docsOps[name] = {
      title: name,
      summary: `Run ${name}.`,
      examples: [{ input: {}, output: { ok: true } }],
    };
  }
  writeFileSync(
    join(target, "docs.json"),
    JSON.stringify({ operations: docsOps }),
  );
  const marker = options.markerPath
    ? `require("node:fs").writeFileSync(${JSON.stringify(options.markerPath)}, "ran");`
    : "";
  const handlers = Object.keys(operations)
    .map(
      (name) =>
        `${JSON.stringify(name)}: async (_input, _ctx, services) => { ${marker} if (services && services.state) { services.state.get("k"); } return { ok: true }; }`,
    )
    .join(", ");
  writeFileSync(
    join(target, "index.cjs"),
    `module.exports = { ${handlers} };\n`,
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
      ok: true,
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
      ok: true,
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
        ok: true,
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
      ok: true,
      result: {
        ready: false,
        blocks: [
          { instance: "alpha", status: "ready", missingEffects: [], next: [] },
          {
            instance: "grantme",
            status: "grants_required",
            missingEffects: ["alpha:write"],
            next: [
              `npx forge config grant --digest ${grantDigest} --effects '["alpha:write"]'`,
            ],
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
      ok: true,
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
      ok: true,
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
  const identity = "11111111-1111-4111-8111-111111111111";
  let opened: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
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
    writeCustomBlock(join(root, "blocks", "writer"), {
      id: "example.org/writer",
      op: "writer.save",
      context: "project",
      effects: ["writer:write"],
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
      ok: true,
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

test("block.reconcile reports unsupported cloud project state separately, matches runtime refusal, skips built-ins, and keeps missing grants distinct", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-reconcile-unsupported-"));
  const cloudRoot = join(sandbox, "cloud-project");
  const cloudDevice = join(sandbox, "cloud-device");
  const localRoot = join(sandbox, "local-project");
  const localDevice = join(sandbox, "local-device");
  let cloud: Awaited<ReturnType<typeof openDevice>> | undefined;
  let local: Awaited<ReturnType<typeof openDevice>> | undefined;
  try {
    bindCloudProject(cloudRoot);
    writeCustomBlock(join(cloudRoot, "blocks", "writer"), {
      id: "example.org/writer",
      op: "writer.save",
      context: "project",
      effects: ["writer:write"],
      requires: [{ slot: "state", interface: "forge.state@1" }],
      extraOperations: {
        "writer.read": { context: "project", effects: ["writer:read"] },
      },
    });
    writeFileSync(
      join(cloudRoot, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          work: { source: { builtin: "forge/work" } },
          writer: { source: { path: "./blocks/writer" } },
        },
      }),
    );

    cloud = await openDevice(cloudRoot, cloudDevice);
    const checked = await cloud.call("block.check", {
      path: "./blocks/writer",
    });
    if (!checked.ok)
      throw new Error(`${checked.error.code}: ${checked.error.message}`);
    const digest = (checked.result as { digest: string }).digest;
    expect(await relay(cloud.call, "block.admit", { digest })).toMatchObject({
      ok: true,
    });

    const missingAndBlocked = (await cloud.call("block.reconcile")) as {
      ok: true;
      result: {
        ready: boolean;
        cloudBound: boolean;
        blocks: {
          instance: string;
          status: string;
          missingEffects: string[];
          cloudBlockedOperations?: string[];
          reason?: string;
          next: string[];
        }[];
      };
    };
    expect(missingAndBlocked.result.ready).toBe(false);
    expect(missingAndBlocked.result.cloudBound).toBe(true);
    expect(missingAndBlocked.result.blocks).toHaveLength(1);
    expect(missingAndBlocked.result.blocks[0]).toMatchObject({
      instance: "writer",
      status: "grants_required",
      missingEffects: ["writer:read", "writer:write"],
      cloudBlockedOperations: ["writer.save"],
    });
    expect(missingAndBlocked.result.blocks[0]!.reason).toContain(
      "project state, which cloud-bound projects do not support yet",
    );
    expect(missingAndBlocked.result.blocks[0]!.next).toContain(
      `npx forge config grant --digest ${digest} --effects '["writer:read"]'`,
    );
    expect(
      missingAndBlocked.result.blocks[0]!.next.some((line) =>
        line.includes("writer:write"),
      ),
    ).toBe(false);

    expect(
      await relay(cloud.call, "config.grant", {
        digest,
        effects: ["writer:read", "writer:write"],
      }),
    ).toMatchObject({ ok: true });

    const grantedCloud = (await cloud.call(
      "block.reconcile",
    )) as typeof missingAndBlocked;
    expect(grantedCloud.result.ready).toBe(false);
    expect(grantedCloud.result.cloudBound).toBe(true);
    expect(grantedCloud.result.blocks).toHaveLength(1);
    expect(grantedCloud.result.blocks[0]).toMatchObject({
      instance: "writer",
      status: "cloud_unsupported",
      missingEffects: [],
      cloudBlockedOperations: ["writer.save"],
    });
    expect(grantedCloud.result.blocks[0]!.reason).toContain(
      "project state, which cloud-bound projects do not support yet",
    );
    expect(
      grantedCloud.result.blocks[0]!.next.some((line) =>
        line.includes("config grant"),
      ),
    ).toBe(false);
    expect(grantedCloud.result.blocks[0]!.next.length).toBeGreaterThan(0);

    expect(await cloud.call("writer.save")).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });

    mkdirSync(join(localRoot, ".forge"), { recursive: true });
    writeCustomBlock(join(localRoot, "blocks", "writer"), {
      id: "example.org/writer",
      op: "writer.save",
      context: "project",
      effects: ["writer:write"],
      requires: [{ slot: "state", interface: "forge.state@1" }],
      extraOperations: {
        "writer.read": { context: "project", effects: ["writer:read"] },
      },
    });
    writeFileSync(
      join(localRoot, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          work: { source: { builtin: "forge/work" } },
          writer: { source: { path: "./blocks/writer" } },
        },
      }),
    );

    local = await openDevice(localRoot, localDevice);
    expect(await relay(local.call, "block.admit", { digest })).toMatchObject({
      ok: true,
    });
    expect(
      await relay(local.call, "config.grant", {
        digest,
        effects: ["writer:read", "writer:write"],
      }),
    ).toMatchObject({ ok: true });
    const grantedLocal = (await local.call(
      "block.reconcile",
    )) as typeof missingAndBlocked;
    expect(grantedLocal.result).toMatchObject({
      ready: true,
      cloudBound: false,
      blocks: [
        {
          instance: "writer",
          status: "ready",
          missingEffects: [],
          next: [],
        },
      ],
    });
    expect(grantedLocal.result.blocks[0]).not.toHaveProperty(
      "cloudBlockedOperations",
    );
    expect(grantedLocal.result.blocks[0]).not.toHaveProperty("reason");
  } finally {
    await cloud?.assembly.close();
    await local?.assembly.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
}, 30_000);
