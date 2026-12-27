import { expect, test } from "bun:test";
import { TrustStore } from "../../src/core/trust/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { LocalState } from "../../src/assembly/state.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { approvalReply } from "../fixtures/owner-approval.mjs";
import { relay } from "../fixtures/owner-approval.ts";

const ID = "example.org/notes";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const SHARED = {
  scope: "project",
  protection: "standard",
  schema: "schema.json",
};
const HANDLER =
  'module.exports = { "notes.save": ({ input, services }) => { services.state.put(input.key, input.text, { expectRevision: 0 }); return {}; } };\n';

interface Options {
  readonly state?: Readonly<Record<string, unknown>> | null;
  readonly context?: string;
  readonly effects?: readonly string[];
  readonly requires?: readonly string[];
  readonly identity?: "none" | "cloud";
}

function writeBlock(root: string, options: Options): void {
  const target = join(root, "notes");
  mkdirSync(target, { recursive: true });
  const json = (name: string, value: unknown) =>
    writeFileSync(join(target, name), JSON.stringify(value));
  const state = options.state === undefined ? SHARED : options.state;
  json("forge.block.json", {
    schemaVersion: "forge.block/1",
    id: ID,
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    requires: (options.requires ?? ["forge.state@1"]).map((name, index) => ({
      slot: index === 0 ? "state" : `extra${index}`,
      interface: name,
    })),
    ...(state && {
      distribution: {
        schemaVersion: "forge.distribution/1",
        manifest: { publish: true },
        state,
      },
    }),
    operations: {
      "notes.save": {
        input: "schema.json",
        output: "schema.json",
        context: options.context ?? "project",
        timeoutMs: 5000,
        effects: options.effects ?? ["notes:write"],
        idempotent: true,
        callers: ["human", "agent"],
        stability: "stable",
      },
    },
  });
  json("schema.json", { type: "object" });
  json("docs.json", {
    operations: { "notes.save": { title: "Save", summary: "Save a note." } },
  });
  writeFileSync(join(target, "index.cjs"), HANDLER);
}

function identify(root: string, cloud: boolean): void {
  const json = (name: string, value: unknown) =>
    writeFileSync(join(root, ".forge", name), JSON.stringify(value));
  json("project.json", { schema: 1, id: PROJECT });
  if (cloud)
    json("cloud.json", {
      schema: 1,
      identity: PROJECT,
      origin: "https://cloud.example",
      project: "sample-project",
    });
}

function done(reply: ResultEnvelope) {
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  return reply;
}

async function open(sandbox: string, name: string, options: Options = {}) {
  const root = join(sandbox, name);
  const deviceRoot = join(sandbox, "device");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeBlock(root, options);
  if (options.identity !== "none") identify(root, options.identity === "cloud");
  const configure = (runtime?: object) =>
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { notes: { source: { path: "./notes" } } },
        ...(runtime && { runtime }),
      }),
    );
  configure();
  const providers = { env: {} };
  const assembly = await createAssembly({ root, deviceRoot, providers });
  let sequence = 0;
  const call = (
    op: string,
    input: unknown = {},
    caller: "human" | "agent" = "human",
  ) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: `${name}-${++sequence}`,
      op,
      input,
      caller,
      context: localContext(assembly, { kind: "human", id: "test" }),
    });
  const { digest } = done(await call("block.check", { path: "./notes" }))
    .result as { digest: string };
  const relayed = async (op: string, input: Record<string, unknown>) =>
    done(await relay(call, op, input));
  return {
    root,
    digest,
    relayed,
    deviceRoot,
    call,
    configure,
    close: () => assembly.close(),
    admit: () => relayed("block.admit", { digest }),
    grant: () => relayed("config.grant", { digest, effects: ["notes:write"] }),
    approve: () => relayed("block.enroll", { id: ID }),
    enroll: (input: object = {}, caller: "human" | "agent" = "human") =>
      call("block.enroll", { id: ID, ...input }, caller),
    save: async (key: string, text: string) =>
      done(await call("notes.save", { key, text })),
    async block() {
      const reply = await call("block.reconcile");
      if (!reply.ok) expect(reply.status).toBe("INCOMPLETE");
      const { result } = reply;
      return (result as { blocks: Record<string, unknown>[] }).blocks[0]!;
    },
    async ask() {
      const reply = await call("block.enroll", { id: ID });
      expect(reply).toHaveProperty("error.code", "APPROVAL_REQUIRED");
      const { request } = (
        reply as unknown as { result: { request: { ask: string } } }
      ).result;
      return request.ask;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof open>>;

async function inSandbox(run: (sandbox: string) => Promise<void>) {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-block-enroll-"));
  try {
    await run(sandbox);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function projectTest(
  name: string,
  options: Options,
  run: (f: Fixture) => Promise<void>,
): void {
  const body = () =>
    inSandbox(async (sandbox) => {
      const f = await open(sandbox, "one", options);
      try {
        await run(f);
      } finally {
        await f.close();
      }
    });
  test(name, body, 30_000);
}

const E2EE = { ...SHARED, protection: "e2ee" };
const SELECTOR = "forge.project-state@1";
const refusals: [Options, string, string?][] = [
  [{ state: null }, "distribution.state"],
  [{ state: { ...SHARED, scope: "user" } }, "scope project"],
  [{ state: E2EE }, "e2ee", "not built"],
  [{ state: { ...E2EE, containsSecrets: true } }, "secrets", "not built"],
  [{ effects: ["notes:write", "external:mail"] }, "external:mail"],
  [{ effects: ["files:write"] }, "files:write"],
  [{ requires: ["forge.state@1", SELECTOR] }, SELECTOR, "other projects"],
  [{ requires: ["forge.state@2"] }, "forge.state@2", "asynchronous"],
  [{ context: "device" }, "context device"],
  [{ context: "stateless", effects: ["notes:read"] }, "context stateless"],
];
for (const [options, reason, why = reason] of refusals)
  projectTest(
    `block.enroll refuses ${reason} before asking for approval`,
    options,
    async (f) => {
      await f.admit();
      const reply = await f.enroll();
      expect(reply).toHaveProperty("error.code", "INPUT_INVALID");
      const { message } = (reply as { error: { message: string } }).error;
      expect(message).toContain(reason);
      expect(message).toContain(why);
      expect(reply).not.toHaveProperty("result.request");
    },
  );

projectTest(
  "block.enroll refuses an unknown or unadmitted block, an agent and a project with no identity, and creates no store",
  { identity: "none" },
  async (f) => {
    const refused = async (code: string, ...input: [object?, "agent"?]) =>
      expect(await f.enroll(...input)).toHaveProperty("error.code", code);
    await refused("NOT_FOUND", { id: "example.org/other" });
    await refused("ADMISSION_REQUIRED");
    await f.admit();
    await refused("ADMISSION_REQUIRED", {}, "agent");
    await refused("UNAVAILABLE");
    identify(f.root, false);
    expect((await f.approve()).result).toMatchObject({ project: PROJECT });
    expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
  },
);

projectTest(
  "block.enroll stores nothing without approval, approves once and repeats as a no-op",
  {},
  async (f) => {
    await f.admit();
    await f.grant();
    await f.save("a", "private words");
    await f.save("b", "more");
    const before = await f.block();
    expect(before).toMatchObject({ status: "ready", storageApproved: false });
    const ask = await f.ask();
    for (const part of [
      ID,
      PROJECT,
      "2 records and 21 inline bytes",
      "limit of 65536 bytes",
      "Nothing syncs yet",
      "hosted project's admin",
      "exact code",
    ])
      expect(ask).toContain(part);
    expect(ask).not.toContain("private words");
    expect(await f.block()).toEqual(before);

    const approved = await f.approve();
    expect(approved.warnings).toEqual([]);
    expect(approved.result).toEqual({
      schemaVersion: "forge.state-enrollment/1",
      project: PROJECT,
      namespace: ID,
      blockId: ID,
      approvedAt: expect.any(String) as string,
    });
    expect(await f.enroll()).toEqual(approved);
    expect(await f.block()).toEqual({ ...before, storageApproved: true });
    const identity = join(f.root, ".forge/project.json");
    writeFileSync(identity, "damaged");
    const unreadable = await f.call("block.reconcile");
    expect(unreadable).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_INVALID",
        message: ".forge/project.json is not valid JSON",
      },
    });
    identify(f.root, false);
    expect(await f.block()).toEqual({ ...before, storageApproved: true });

    appendFileSync(join(f.root, "notes/index.cjs"), "\n");
    expect(await f.block()).toMatchObject({
      status: "admission_required",
      storageApproved: true,
    });
  },
);

const damages: [string, (stored: object) => unknown][] = [
  [
    "an unknown version",
    (stored) => ({ ...stored, schemaVersion: "forge.state-enrollment/2" }),
  ],
  ["an unreadable value", () => "damaged"],
];
for (const [name, damage] of damages)
  projectTest(
    `a stored approval with ${name} is not reported as approved`,
    {},
    async (f) => {
      await f.admit();
      await f.approve();
      expect(await f.block()).toMatchObject({ storageApproved: true });
      const trust = LocalState.deviceTrust(f.deviceRoot);
      const lease = await trust.acquire(true);
      try {
        const stored = lease.value!.list("forge/core-enrollments")[0]!;
        lease.value!.put(
          stored.namespace,
          stored.key,
          damage(stored.value as object),
          { kind: "human", id: "test" },
          { expectRevision: stored.revision },
        );
      } finally {
        await lease.close();
        await trust.close();
      }
      expect(await f.block()).toMatchObject({ storageApproved: false });
      await f.ask();
      const reply = await withdraw(f);
      if (name === "an unknown version") {
        expect(reply).toHaveProperty("error.code", "INPUT_INVALID");
        const check = LocalState.deviceTrust(f.deviceRoot);
        try {
          expect(
            (await check.open(false))!.list("forge/core-enrollments")[0]!.value,
          ).toMatchObject({ schemaVersion: "forge.state-enrollment/2" });
        } finally {
          await check.close();
        }
      } else {
        expect(done(reply).result).toMatchObject({ changed: true });
        expect(done(await withdraw(f)).result).toMatchObject({
          changed: false,
        });
      }
    },
  );

projectTest(
  "the inline limit counts UTF-8 bytes, follows the setting and never blocks approval",
  {},
  async (f) => {
    await f.admit();
    await f.grant();
    await f.save("a", "éééé");
    f.configure({ sharedInlineBytes: 10 });
    const exact = await f.ask();
    expect(exact).toContain("1 record and 10 inline bytes");
    expect(exact).toContain("limit of 10 bytes");
    expect(exact).not.toContain("over the");
    f.configure({ sharedInlineBytes: 9 });
    const over = "1 byte over the limit of 9 bytes";
    expect(await f.ask()).toContain(over);
    expect((await f.approve()).warnings).toEqual([
      {
        code: "LIMIT_EXCEEDED",
        message: expect.stringContaining(over) as string,
      },
    ]);
  },
);

projectTest(
  "the inline limit accepts any positive safe integer and refuses the rest",
  {},
  async (f) => {
    for (const sharedInlineBytes of [1, Number.MAX_SAFE_INTEGER]) {
      f.configure({ sharedInlineBytes });
      expect(await f.call("config.show")).toMatchObject({ ok: true });
    }
    for (const sharedInlineBytes of [0, -1, 1.5, 2 ** 53, "64"]) {
      f.configure({ sharedInlineBytes });
      const reply = await f.enroll();
      expect(reply).toHaveProperty("error.code", "INPUT_INVALID");
      expect(JSON.stringify(reply)).toContain("sharedInlineBytes");
    }
  },
);

test("an approval is not seen from another project on the same device", async () => {
  await inSandbox(async (sandbox) => {
    const one = await open(sandbox, "one", { identity: "none" });
    const two = await open(sandbox, "two", { identity: "none" });
    try {
      await one.admit();
      await one.grant();
      await one.save("a", "one");
      await two.save("a", "two");
      const source = { harness: "fixture", thread: "fixture" };
      const approval = approvalReply(await one.enroll(), source);
      expect(await two.enroll({ approval })).toHaveProperty(
        "error.code",
        "APPROVAL_REQUIRED",
      );
      expect(await one.enroll({ approval })).toMatchObject({ ok: true });
      expect(await one.block()).toMatchObject({ storageApproved: true });
      expect(await two.block()).toMatchObject({ storageApproved: false });
      await two.ask();
    } finally {
      await one.close();
      await two.close();
    }
  });
}, 30_000);

projectTest(
  "a cloud-bound project still refuses the block's project-state write after enrolment",
  { identity: "cloud" },
  async (f) => {
    await f.admit();
    await f.grant();
    await f.approve();
    expect(await f.block()).toMatchObject({
      status: "cloud_unsupported",
      storageApproved: true,
    });
    expect(await f.call("notes.save", { key: "a", text: "b" })).toMatchObject({
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("connected to Forge cloud") as string,
      },
    });
  },
);

test("block.revoke removes admission and grants across reloads and requires a human", async () => {
  await inSandbox(async (sandbox) => {
    const f = await open(sandbox, "one");
    const input = { digest: f.digest };
    try {
      await f.admit();
      await f.grant();
      for (const op of ["block.admit", "block.revoke"])
        expect(await f.call(op, input, "agent")).toHaveProperty(
          "error.code",
          "ADMISSION_REQUIRED",
        );
      expect(await f.call("block.revoke", input)).toHaveProperty(
        "error.code",
        "APPROVAL_REQUIRED",
      );
      expect(
        (
          await f.relayed("block.revoke", {
            digest: `sha256:${"0".repeat(64)}`,
          })
        ).result,
      ).toMatchObject({ changed: false, admitted: false });
      await f.save("a", "before");
      expect((await f.relayed("block.revoke", input)).result).toMatchObject({
        changed: true,
        admitted: false,
        effects: [],
      });
    } finally {
      await f.close();
    }
    const fresh = await open(sandbox, "one");
    try {
      const save = () => fresh.call("notes.save", { key: "b", text: "after" });
      expect(await save()).toMatchObject({
        error: {
          code: "ADMISSION_REQUIRED",
          repair: `forge block admit ${f.digest}`,
        },
      });
      await fresh.admit();
      expect(await save()).toMatchObject({
        error: {
          code: "GRANT_REQUIRED",
          repair: `forge config grant ${f.digest} --effects '["notes:write"]'`,
        },
      });
      await fresh.grant();
      done(await save());
    } finally {
      await fresh.close();
    }
  });
}, 30_000);

test("block.revoke removes only named effects and keeps admission", async () => {
  await inSandbox(async (sandbox) => {
    const effects = ["notes:write", "notes:read"];
    const f = await open(sandbox, "one", { effects });
    try {
      await f.admit();
      await f.relayed("config.grant", { digest: f.digest, effects });
      const input = { digest: f.digest, effects: ["notes:read"] };
      expect((await f.relayed("block.revoke", input)).result).toMatchObject({
        changed: true,
        admitted: true,
        effects: ["notes:write"],
      });
      expect((await f.relayed("block.revoke", input)).result).toMatchObject({
        changed: false,
      });
      expect(
        await f.call("notes.save", { key: "a", text: "test" }),
      ).toHaveProperty("error.code", "GRANT_REQUIRED");
    } finally {
      await f.close();
    }
  });
}, 30_000);

test("block.revoke works as the first command after a restart", async () => {
  await inSandbox(async (sandbox) => {
    const first = await open(sandbox, "one");
    try {
      await first.admit();
      await first.grant();
    } finally {
      await first.close();
    }
    const second = await open(sandbox, "one");
    try {
      expect(
        (await second.relayed("block.revoke", { digest: first.digest })).result,
      ).toMatchObject({ changed: true, admitted: false, effects: [] });
    } finally {
      await second.close();
    }
  });
}, 30_000);

for (const concurrent of ["withdraw", "grant"]) {
  test(`block.revoke conflicts with a concurrent ${concurrent} after reading grants`, async () => {
    await inSandbox(async (sandbox) => {
      const effects = ["notes:write", "notes:read"];
      const f = await open(sandbox, "one", { effects });
      try {
        await f.admit();
        if (concurrent === "grant") await f.grant();
        else await f.relayed("config.grant", { digest: f.digest, effects });
        const input = { digest: f.digest, effects: ["notes:write"] };
        const other = LocalState.deviceTrust(f.deviceRoot);
        const lease = await other.acquire(true);
        const get = Object.getOwnPropertyDescriptor(
          StateOwner.prototype,
          "get",
        )!.value as StateOwner["get"];
        let pending = false;
        const withdraw = Object.getOwnPropertyDescriptor(
          TrustStore.prototype,
          "withdraw",
        )!.value as TrustStore["withdraw"];
        TrustStore.prototype.withdraw = function (...args) {
          pending = true;
          return withdraw.apply(this, args);
        };
        StateOwner.prototype.get = function (this: StateOwner, namespace, key) {
          const current = get.call(this, namespace, key);
          if (
            pending &&
            namespace === "forge/core-trust" &&
            key === f.digest &&
            current
          ) {
            pending = false;
            lease.value!.put(
              namespace,
              key,
              {
                admitted: true,
                effects: concurrent === "grant" ? effects : ["notes:write"],
              },
              { kind: "human", id: "other" },
              { expectRevision: current.revision },
            );
          }
          return current;
        };
        try {
          expect(await relay(f.call, "block.revoke", input)).toHaveProperty(
            "error.code",
            "REVISION_CONFLICT",
          );
        } finally {
          StateOwner.prototype.get = get;
          TrustStore.prototype.withdraw = withdraw;
          await lease.close();
          await other.close();
        }
        expect((await f.relayed("block.revoke", input)).result).toMatchObject({
          admitted: true,
          effects: concurrent === "grant" ? ["notes:read"] : [],
        });
      } finally {
        await f.close();
      }
    });
  }, 30_000);
}

const withdraw = (f: Fixture, id = ID) => f.call("block.withdraw", { id });

projectTest(
  "withdraw requires an exact id and refuses agent callers",
  {},
  async (f) => {
    await f.admit();
    await f.approve();
    for (const input of [
      {},
      { id: "notes" },
      { id: "*" },
      { id: ID, approval: {} },
    ])
      expect(await f.call("block.withdraw", input)).toHaveProperty(
        "error.code",
        "INPUT_INVALID",
      );
    expect(await f.call("block.withdraw", { id: ID }, "agent")).toHaveProperty(
      "error.code",
      "ADMISSION_REQUIRED",
    );
    expect(done(await withdraw(f, "example.org/other")).result).toMatchObject({
      changed: false,
    });
    expect(await f.block()).toMatchObject({ storageApproved: true });
  },
);

projectTest(
  "withdraw preserves state, admission and grants and requires fresh approval",
  {},
  async (f) => {
    await f.admit();
    await f.grant();
    await f.save("a", "original");
    const before = await f.block();
    await f.approve();
    expect(done(await withdraw(f)).result).toEqual({
      id: ID,
      changed: true,
      message:
        "Storage approval withdrawn. Block state, admission and grants are unchanged.",
    });
    expect(await f.block()).toEqual(before);
    await f.save("b", "second");
    expect(await f.ask()).toContain("2 records and 18 inline bytes");
    await f.approve();
    expect(await f.block()).toMatchObject({ storageApproved: true });
  },
);

projectTest("withdraw writes no trust store when absent", {}, async (f) => {
  expect(done(await withdraw(f)).result).toMatchObject({
    changed: false,
    message:
      "No storage approval found. Nothing changed. Block state, admission and grants are unchanged.",
  });
  const trust = LocalState.deviceTrust(f.deviceRoot);
  try {
    expect(await trust.open(false)).toBeUndefined();
  } finally {
    await trust.close();
  }
});

projectTest(
  "withdraw works after code changes and repeats without a write",
  {},
  async (f) => {
    await f.admit();
    await f.approve();
    appendFileSync(join(f.root, "notes/index.cjs"), "\n");
    expect(done(await withdraw(f)).result).toMatchObject({ changed: true });
    expect(done(await withdraw(f)).result).toMatchObject({ changed: false });
    expect(await f.block()).toMatchObject({
      status: "admission_required",
      storageApproved: false,
    });
  },
);

projectTest(
  "withdraw races a prompted enrollment with a complete final record or none",
  {},
  async (f) => {
    await f.admit();
    const approval = approvalReply(await f.enroll(), {
      harness: "fixture",
      thread: "fixture",
    });
    const [saved, removed] = await Promise.all([
      f.enroll({ approval }),
      withdraw(f),
    ]);
    const { changed } = done(removed).result as { changed: boolean };
    const trust = LocalState.deviceTrust(f.deviceRoot);
    try {
      const owner = await trust.open(false);
      expect(
        owner!.list("forge/core-enrollments").map((row) => row.value),
      ).toEqual(changed ? [] : [done(saved).result]);
      expect(await f.block()).toMatchObject({ storageApproved: !changed });
    } finally {
      await trust.close();
    }
  },
);

test("withdraw help scopes approval to this device", async () => {
  const docs = (await Bun.file(
    join(import.meta.dir, "../../src/assembly/docs.json"),
  ).json()) as { operations: Record<string, { summary: string }> };
  expect(docs.operations["block.withdraw"]?.summary).toContain(
    "Other devices and any hosted approval are unaffected",
  );
}, 5000);

import { withoutAgentEnv } from "../support/agent-env.ts";
import { ownerKeys } from "../../src/assembly/owner-key.ts";
import { signPending } from "../../src/assembly/owner-sign.ts";

test("enforcement replaces chat and owner.json with a signed single-use retry", async () => {
  await inSandbox(async (sandbox) => {
    const f = await open(sandbox, "signed", { identity: "none" });
    const { root: projectRoot, deviceRoot, digest, call } = f;
    const store = LocalState.deviceTrust(deviceRoot);
    const keys = ownerKeys(deviceRoot, 1024);
    const pass = Buffer.from("test enforcement only");
    const prior = process.env.FORGE_HARNESS;
    try {
      keys.init(pass, pass);
      keys.enforce(true, pass);
      const state = (await store.open(true))!.client("forge/core-approvals", {
        kind: "human",
        id: "test",
      });
      for (const [op, input] of [
        ["project.init", {}],
        ["store.reinit", {}],
        ["owner.policy", { unattended: ["block.admit", "config.grant"] }],
        ["block.admit", { digest }],
        ["config.grant", { digest, effects: ["notes:write"] }],
        ["block.enroll", { id: ID }],
      ] as const) {
        delete process.env.FORGE_HARNESS;
        const refusal = await withoutAgentEnv(() => call(op, input));
        expect(refusal).toMatchObject({ error: { code: "APPROVAL_REQUIRED" } });
        const {
          request: { id: request, ask },
        } = refusal.result as { request: { id: string; ask: string } };
        expect(ask.length).toBeGreaterThan(10);
        expect(refusal).toHaveProperty(
          "error.repair",
          expect.stringContaining("forge owner approve " + request),
        );
        process.env.FORGE_HARNESS = "codex";
        expect(
          await call(op, {
            ...input,
            approval: {
              request,
              quote: "yes",
              source: { harness: "codex", thread: "chat" },
            },
          }),
        ).toHaveProperty("error.code", "APPROVAL_REQUIRED");
        await signPending({
          state,
          keys,
          deviceRoot,
          projectRoot,
          request,
          prompt: (_text, run) => Promise.resolve(run(pass)),
        });
        const retry = () => call(op, { ...input, approval: { request } });
        done(await retry());
        if (op === "owner.policy")
          expect(await retry()).toHaveProperty(
            "error.code",
            "APPROVAL_REQUIRED",
          );
      }
      await f.relayed("block.revoke", { digest });
    } finally {
      if (prior === undefined) delete process.env.FORGE_HARNESS;
      else process.env.FORGE_HARNESS = prior;
      await store.close();
      await f.close();
    }
  });
}, 30000);
