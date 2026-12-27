import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createNodeBlockCatalog } from "../../src/adapters/node-runtime/catalog.ts";
import { runBlockDev } from "../../src/assembly/block-dev.ts";
import { blockCapture } from "../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { captureBlock } from "../../src/core/catalog/index.ts";
import * as publicRuntime from "../../src/assembly/runtime.ts";
import type { BlockSource, ResultEnvelope } from "../../src/generated/types.ts";
import {
  done,
  openHarness,
  stageBlock,
  stateRows,
  type Harness,
} from "../blocks/memory/lib.ts";
import { externalFiles, externalManifest } from "../fixtures/external-block.ts";
import { relay, TrustStore } from "../fixtures/owner-approval.ts";
import {
  publishAs,
  serveListed,
  serveShipped,
} from "../support/shipped-blocks.ts";

const TRUST = "forge/core-trust";
const hello = resolve(import.meta.dirname, "../../examples/hello-block");
const kinds = ["folder", "package"] as const;
type Kind = (typeof kinds)[number];

function place(
  root: string,
  kind: Kind,
  name: string,
  id: string,
  noun: string,
) {
  const packageName = `@vendor/${name}`;
  const folder = join(
    root,
    ...(kind === "folder" ? ["blocks", name] : ["node_modules", packageName]),
  );
  cpSync(hello, folder, { recursive: true });
  if (kind === "package")
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({ name: packageName }),
    );
  publishAs(id, folder);
  for (const file of ["forge.block.json", "docs.json", "index.cjs"]) {
    const path = join(folder, file);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replaceAll("hello.say", `${noun}.say`),
    );
  }
  const spec = kind === "folder" ? `./blocks/${name}` : packageName;
  const source: BlockSource =
    kind === "folder" ? { path: spec } : { package: spec };
  return {
    folder,
    spec,
    source,
    digest: captureBlock(folder, blockCapture).digest,
  };
}

function configure(
  root: string,
  blocks: Record<string, BlockSource>,
  check?: object,
) {
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: Object.fromEntries(
        Object.entries(blocks).map(([name, source]) => [
          name,
          {
            source,
            ...(name === "check" && check !== undefined
              ? { config: check }
              : {}),
          },
        ]),
      ),
    }),
  );
}

async function store(
  h: Harness,
  database: string,
  namespace: string,
  key: string,
  value: unknown,
) {
  const state = new LocalState(join(h.deviceRoot, database));
  try {
    (await state.open(true))!.put(
      namespace,
      key,
      value,
      { kind: "human", id: "owner" },
      { expectRevision: 0 },
    );
  } finally {
    await state.close();
  }
}

const trustRows = (h: Harness) =>
  stateRows(join(h.deviceRoot, "trust.sqlite"), TRUST);
const code = (result: ResultEnvelope) => (result.ok ? "ok" : result.error.code);
const say = (h: Harness, noun: string) =>
  h.call(`${noun}.say`, { name: "Ada" }, { caller: "agent" });

async function within(run: (h: Harness) => Promise<void>) {
  const h = await openHarness([]);
  try {
    await run(h);
  } finally {
    await h.close();
  }
}

for (const id of ["forge/memory", "forge.tools/x", "dev.forge/x"])
  for (const kind of kinds)
    test(`a fake ${id} from a ${kind} is refused at check, add, approval and use`, async () => {
      await within(async (h) => {
        const name = id.split("/")[1]!;
        const fake = place(h.root, kind, name, id, "greeting");
        for (const op of ["block.check", "block.add"])
          expect([op, code(await h.call(op, { path: fake.spec }))]).toEqual([
            op,
            "NAME_RESERVED",
          ]);
        expect(existsSync(join(h.root, ".forge/config.yaml"))).toBe(false);

        const neighbour = place(
          h.root,
          "folder",
          "neighbour",
          "acme/neighbour",
          "wave",
        );
        configure(h.root, { [name]: fake.source, neighbour: neighbour.source });
        const call = h.call.bind(h);
        done(await relay(call, "block.admit", { digest: neighbour.digest }));
        const [approved] = await trustRows(h);
        await store(h, "trust.sqlite", TRUST, fake.digest, approved!.value);
        const before = await trustRows(h);
        expect(before).toHaveLength(2);

        const used = await say(h, "greeting");
        expect(used.ok).toBe(false);
        expect(JSON.stringify(used)).not.toContain("Hello");
        expect(code(await h.call("block.admit", { digest: fake.digest }))).toBe(
          "NAME_RESERVED",
        );
        expect(
          code(
            await h.call("config.grant", { digest: fake.digest, effects: [] }),
          ),
        ).toBe("NAME_RESERVED");
        expect(await trustRows(h)).toEqual(before);

        expect(done(await say(h, "wave"))).toEqual({ message: "Hello, Ada!" });
      });
    }, 30_000);

test("an external program that takes a reserved publisher is refused when added and when loaded", async () => {
  await within(async (h) => {
    const outcomes: Record<string, unknown> = {};
    for (const id of ["forge/greeter", "org.example/greeter"]) {
      const spec = `./blocks/${id.split("/")[0]}`;
      const folder = join(h.root, spec);
      mkdirSync(folder, { recursive: true });
      for (const [name, text] of Object.entries(
        externalFiles({ ...externalManifest, id }),
      ))
        writeFileSync(
          join(folder, name === "block.json" ? "forge.block.json" : name),
          text,
        );
      const checked = code(await h.call("block.check", { path: spec }));
      const added = code(await h.call("block.add", { path: spec }));
      configure(h.root, { greeter: { path: spec } });
      const loaded = h.assembly.catalog
        .unavailable()
        .map(({ error }) => error.code);
      const { digest } = captureBlock(folder, blockCapture);
      const admitted = await h.call("block.admit", { digest });
      outcomes[id] = { checked, added, loaded, admitted: code(admitted) };
      rmSync(join(h.root, ".forge"), { recursive: true });
    }
    expect(outcomes).toEqual({
      "forge/greeter": {
        checked: "NAME_RESERVED",
        added: "NAME_RESERVED",
        loaded: ["NAME_RESERVED"],
        admitted: "NAME_RESERVED",
      },
      "org.example/greeter": {
        checked: "ok",
        added: "ok",
        loaded: [],
        admitted: "APPROVAL_REQUIRED",
      },
    });
  });
}, 30_000);

test("a refused block in settings is listed with its reason, and removing it keeps its records", async () => {
  await within(async (h) => {
    const release = serveShipped({
      "forge/memory": stageBlock("memory", join(h.work, "builtins")),
    });
    try {
      const fake = place(
        h.root,
        "folder",
        "memory",
        "forge/memory",
        "greeting",
      );
      configure(h.root, { memory: fake.source });
      await store(h, "state.sqlite", "forge/memory", "note/1", { kept: true });
      const records = () =>
        stateRows(join(h.deviceRoot, "state.sqlite"), "forge/memory");
      const before = await records();
      expect(before).toHaveLength(1);

      expect(h.assembly.catalog.unavailable()).toMatchObject([
        { name: "memory", error: { code: "NAME_RESERVED" } },
      ]);
      const reason = 'the block id "forge/memory" uses a publisher reserved';
      expect(await h.call("block.reconcile", {})).toMatchObject({
        result: {
          ready: false,
          blocks: [
            {
              instance: "memory",
              status: "invalid",
              reason: expect.stringContaining(reason) as string,
            },
          ],
        },
      });
      const shown = (await h.call("config.show", {})) as {
        result?: { revision: string };
      };
      expect(JSON.stringify(shown)).toContain(
        "reserved for Forge's shipped blocks",
      );

      done(
        await h.call("config.apply", {
          patch: [{ op: "remove", path: "/blocks/memory" }],
          expectRevision: shown.result?.revision,
        }),
      );
      expect(h.assembly.catalog.unavailable()).toEqual([]);
      expect(await records()).toEqual(before);
    } finally {
      release();
    }
  });
}, 30_000);

for (const id of ["acme/x", "my-forge/x"])
  for (const kind of kinds)
    test(`${id} from a ${kind} is checked, added, approved and used`, async () => {
      await within(async (h) => {
        const block = place(h.root, kind, "x", id, "greeting");
        const call = h.call.bind(h);
        for (const op of ["block.check", "block.add"])
          expect(done(await h.call(op, { path: block.spec }))).toMatchObject({
            blockId: id,
            admitted: false,
          });
        expect(code(await say(h, "greeting"))).toBe("ADMISSION_REQUIRED");
        done(await relay(call, "block.admit", { digest: block.digest }));
        expect(done(await say(h, "greeting"))).toEqual({
          message: "Hello, Ada!",
        });
      });
    }, 30_000);

test("every shipped block still loads as a builtin", async () => {
  await within(async (h) => {
    const names = Object.keys(firstPartyBlocks).map((id) => id.split("/")[1]!);
    const release = serveListed(names, join(h.work, "listed"));
    try {
      configure(
        h.root,
        Object.fromEntries(
          names.map((name) => [name, { builtin: `forge/${name}` }]),
        ),
        {
          commands: {
            quality: { argv: ["git", "--version"], timeoutMs: 1000 },
          },
        },
      );
      expect(h.assembly.catalog.unavailable()).toEqual([]);
      const { instances } = done(await h.call("config.show", {})) as {
        instances: { name: string }[];
      };
      expect(instances.map(({ name }) => name).sort()).toEqual(names.sort());
    } finally {
      release();
    }
  });
}, 30_000);

test("a development run and an embedded catalog refuse a reserved id too", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-reserved-"));
  try {
    const fake = place(root, "folder", "memory", "forge/memory", "greeting");
    const ran = runBlockDev(
      root,
      {
        path: fake.spec,
        op: "greeting.say",
        input: { name: "Ada" },
        watch: false,
      },
      { approve: () => Promise.resolve() },
    );
    const outcome = await ran.then(JSON.stringify, String);
    expect(outcome).toContain("NAME_RESERVED");
    expect(outcome).not.toContain("Hello, Ada!");

    cpSync(
      join(fake.folder, "forge.block.json"),
      join(fake.folder, "block.json"),
    );
    const catalog = createNodeBlockCatalog(root, new TrustStore());
    const added = await catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: "reserved",
      op: "block.add",
      input: { path: fake.folder },
      caller: "human",
      context: {
        actor: { kind: "human", id: "owner" },
        device: { id: "device" },
      },
    });
    expect(added).toMatchObject({ error: { code: "NAME_RESERVED" } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("block add checks both package pins exactly and removal stays available after drift", async () => {
  await within(async (h) => {
    const { folder, spec, digest } = place(
      h.root,
      "package",
      "greeter",
      "acme/greeter",
      "greeting",
    );
    const pin = { package: spec, version: "1.2.3+saved", digest };
    const add = () => h.call("block.add", { path: spec });
    const install = (version: string) =>
      writeFileSync(join(folder, "package.json"), JSON.stringify({ version }));
    install(pin.version);
    configure(h.root, { greeter: pin });
    expect(code(await add())).toBe("ok");
    configure(h.root, {
      greeter: {
        ...pin,
        digest: digest.replace(/[a-f0-9]$/, (c) => (c === "0" ? "1" : "0")),
      },
    });
    expect(code(await add())).toBe("INPUT_CONFLICT");
    configure(h.root, { greeter: pin });
    install("1.2.3+installed");
    const result = await add();
    expect(code(result)).toBe("INPUT_CONFLICT");
    if (result.ok) throw new Error("expected refusal");
    for (const value of [spec, pin.version, "1.2.3+installed"])
      expect(result.error.message).toContain(value);
    expect(result.error.message).not.toContain(h.root);
    expect(result.error.repair).toContain("install");
    expect(
      h.assembly.catalog.unavailable().find((item) => item.name === "greeter")
        ?.error.code,
    ).toBe("INPUT_CONFLICT");
    expect(code(await h.call("block.remove", { name: "greeter" }))).toBe("ok");
  });
}, 10000);

test("the public runtime API honours a package version pin", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-public-pin-"));
  try {
    const { folder, spec } = place(
      root,
      "package",
      "greeter",
      "acme/greeter",
      "greeting",
    );
    writeFileSync(join(folder, "package.json"), '{"version":"1.2.3"}');
    cpSync(join(folder, "forge.block.json"), join(folder, "block.json"));
    const { Catalog, TrustStore: Trust, nodeFileCapture } = publicRuntime;
    for (const block of [
      publicRuntime.captureBlock(folder, nodeFileCapture),
      publicRuntime.addBlock(folder, new Trust(), nodeFileCapture).block,
    ]) {
      const open = (version: string) => () =>
        new Catalog(
          {
            schemaVersion: "forge.config/1",
            blocks: { greeter: { source: { package: spec, version } } },
          },
          new Map([["greeter", block]]),
          "1.0.0",
        );
      expect(open("1.2.3")).not.toThrow();
      expect(open("1.2.4")).toThrow("is now 1.2.3");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

test("a missing or unreadable package version matters only with a version pin", async () => {
  await within(async (h) => {
    const { folder, spec } = place(
      h.root,
      "package",
      "greeter",
      "acme/greeter",
      "greeting",
    );
    for (const text of ["{}", "{", '{"version":42}', undefined]) {
      const file = join(folder, "package.json");
      if (text === undefined) rmSync(file);
      else writeFileSync(file, text);
      for (const pinned of [false, true]) {
        configure(h.root, {
          greeter: { package: spec, ...(pinned ? { version: "1.2.4" } : {}) },
        });
        expect(code(await h.call("block.add", { path: spec }))).toBe(
          pinned ? "INPUT_CONFLICT" : "ok",
        );
      }
    }
  });
}, 10000);
