import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import {
  ApprovalRequired,
  admissionAsk,
  admissionGrantAsk,
  approvedAdmissions,
  consumeOwnerApproval,
  directApproval,
  ownerApproval,
} from "../../src/assembly/approval.ts";
import { grantCommand } from "../../src/assembly/grant-command.ts";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import { createAssembly, localCall } from "../../src/assembly/index.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { TrustStore, type TrustRecord } from "../../src/core/trust/index.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { dispatch, record } from "../../src/surface/dispatch.ts";
import { whileBusy } from "../../tools/gen/write.ts";
import { memoryState } from "../blocks/memory/lib.ts";
import { writeOwnerPolicy } from "../fixtures/owner-approval.mjs";

setDefaultTimeout(30_000);

const MARKERS = [...AGENT_MARKERS, "FORGE_HARNESS"];
const saved = MARKERS.map((key) => [key, process.env[key]] as const);
beforeEach(() => {
  for (const key of MARKERS) delete process.env[key];
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function removeWork(work: string) {
  const remove = () => rmSync(work, { recursive: true, force: true });
  if (process.platform === "win32") whileBusy(remove);
  else remove();
}

function copyHello(
  root: string,
  dir: string,
  id: string,
  op: string,
  effects: readonly string[],
  requires?: readonly { readonly slot: string; readonly interface: string }[],
  context = "stateless",
) {
  const target = join(root, dir);
  cpSync(resolve(import.meta.dirname, "../../examples/hello-block"), target, {
    recursive: true,
  });
  const manifestPath = join(target, "forge.block.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    id: string;
    requires?: readonly { readonly slot: string; readonly interface: string }[];
    operations: Record<
      string,
      {
        effects: readonly string[];
        context: string;
        callers?: readonly string[];
      }
    >;
  };
  manifest.id = id;
  const spec = manifest.operations["hello.say"]!;
  delete manifest.operations["hello.say"];
  manifest.operations[op] = {
    ...spec,
    context,
    effects: [...effects],
    ...(context === "project" ? { callers: ["human"] } : {}),
  };
  if (requires) manifest.requires = [...requires];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  for (const file of ["docs.json", "index.cjs"]) {
    const path = join(target, file);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("hello.say", op));
  }
  return target;
}

async function open(
  terminal?: NonNullable<Parameters<typeof createAssembly>[0]["terminal"]>,
  project = false,
) {
  const work = mkdtempSync(join(tmpdir(), "forge-admit-effects-"));
  const root = join(work, "project");
  const deviceRoot = join(work, "device");
  mkdirSync(root);
  mkdirSync(deviceRoot);
  if (process.platform === "win32") {
    privateFileGuard(windowsPrivateFiles(), {
      requireOwner: "device",
    }).directory(deviceRoot, true);
  }
  const assembly = await createAssembly({
    root,
    deviceRoot,
    project,
    ...(terminal === undefined ? {} : { terminal }),
  });
  const options = localCall(assembly);
  let closing: Promise<void> | undefined;
  const closeAssembly = () => (closing ??= assembly.close());
  return {
    root,
    deviceRoot,
    closeAssembly,
    async close() {
      try {
        await closeAssembly();
      } finally {
        removeWork(work);
      }
    },
    call: (op: string, input: unknown) =>
      dispatch(assembly.catalog, op, input, options),
    callAsAgent: (op: string, input: unknown) =>
      dispatch(assembly.catalog, op, input, { ...options, caller: "agent" }),
    policy: (unattended: string[]) => writeOwnerPolicy(deviceRoot, unattended),
  };
}

function pendingRequest(result: ResultEnvelope) {
  expect(result).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
  const req = record(record(result.result)?.request);
  expect(typeof req?.id).toBe("string");
  expect(typeof req?.ask).toBe("string");
  return {
    id: String(req?.id),
    ask: String(req?.ask),
    binding: String(req?.binding),
  };
}

test("admit with grantEffects shows code and effects in one prompt and approves both", async () => {
  const h = await open();
  try {
    copyHello(h.root, "hello", "example.org/hello", "hello.say", [
      "alpha:write",
      "alpha:read",
    ]);
    copyHello(h.root, "other", "example.org/other", "other.say", [
      "beta:write",
    ]);
    copyHello(h.root, "plain", "example.org/plain", "plain.say", []);
    const added = await h.call("block.add", { path: "./hello" });
    const digest = String(record(added.result)?.digest);
    expect(record(added.result)?.next).toBe(
      `npx forge block admit ${digest} --grant-effects`,
    );
    const plainAdded = await h.call("block.add", { path: "./plain" });
    const plainDigest = String(record(plainAdded.result)?.digest);
    expect(record(plainAdded.result)?.next).toBe(
      `npx forge block admit ${plainDigest}`,
    );
    const otherAdded = await h.call("block.add", { path: "./other" });
    const otherDigest = String(record(otherAdded.result)?.digest);
    const once = (text: string, phrase: string) =>
      expect(text.split(phrase)).toHaveLength(2);
    const first = pendingRequest(
      await h.call("block.admit", { digest, grantEffects: true }),
    );
    expect(first.ask).toBe(
      `Admit block "example.org/hello" at "${digest}" so its captured code can run AND grant effects: "alpha:read", "alpha:write". Its code runs with your own user rights, not in a sandbox.`,
    );
    once(first.ask, "with your own user rights, not in a sandbox");
    once(first.ask, "not in a sandbox");
    expect(
      await h.call("block.admit", {
        digest,
        grantEffects: true,
        approval: {
          request: first.id,
          quote: "yes",
          source: { harness: "codex", thread: "owner-chat" },
        },
      }),
    ).toMatchObject({
      ok: true,
      result: {
        digest,
        admitted: true,
        effects: ["alpha:read", "alpha:write"],
      },
    });
    expect(await h.call("hello.say", { name: "Owner" })).toMatchObject({
      ok: true,
    });
    const legacy = pendingRequest(
      await h.call("block.admit", { digest: otherDigest }),
    );
    expect(legacy.ask).toBe(
      `Admit block "example.org/other" at "${otherDigest}" so its captured code can run. Declared effects: "beta:write". Its code runs with your own user rights, not in a sandbox.`,
    );
    once(legacy.ask, "with your own user rights, not in a sandbox");
    once(legacy.ask, "not in a sandbox");
    const legacyResult = await h.call("block.admit", {
      digest: otherDigest,
      approval: {
        request: legacy.id,
        quote: "yes",
        source: { harness: "codex", thread: "owner-chat" },
      },
    });
    expect(legacyResult).toMatchObject({
      ok: true,
      result: { digest: otherDigest, admitted: true },
    });
    expect(record(legacyResult.result)).not.toHaveProperty("effects");
    expect(await h.call("other.say", { name: "Owner" })).toMatchObject({
      ok: false,
      error: {
        code: "GRANT_REQUIRED",
        repair: grantCommand(otherDigest, ["beta:write"]),
      },
    });
  } finally {
    await h.close();
  }
});

test("changing block bytes between prompt and write refuses admission and logs no used approval", async () => {
  let entryPath = "";
  const h = await open({
    tty: () => ({ stdin: true, stderr: true }),
    confirm: () => {
      writeFileSync(entryPath, `${readFileSync(entryPath, "utf8")}\n`);
      return Promise.resolve(true);
    },
  });
  try {
    const dir = copyHello(h.root, "hello", "example.org/hello", "hello.say", [
      "alpha:read",
    ]);
    entryPath = join(dir, "index.cjs");
    const added = await h.call("block.add", { path: "./hello" });
    const digest = String(record(added.result)?.digest);
    expect(
      await h.call("block.admit", { digest, grantEffects: true }),
    ).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    await h.closeAssembly();
    const trust = new LocalState(join(h.deviceRoot, "trust.sqlite"));
    try {
      const opened = await trust.open(false);
      expect(opened?.get("forge/core-trust", digest)).toBeUndefined();
      expect(opened?.list("forge/core-approvals") ?? []).toEqual([]);
    } finally {
      await trust.close();
    }
  } finally {
    await h.close();
  }
});

test("relayed admit with grantEffects refuses if block changed before retry or effects differ", async () => {
  const h = await open();
  try {
    const dir = copyHello(h.root, "hello", "example.org/hello", "hello.say", [
      "alpha:read",
    ]);
    const added = await h.call("block.add", { path: "./hello" });
    const digest = String(record(added.result)?.digest);
    const req = pendingRequest(
      await h.call("block.admit", { digest, grantEffects: true }),
    );
    writeFileSync(
      join(dir, "index.cjs"),
      `${readFileSync(join(dir, "index.cjs"), "utf8")}\n`,
    );
    expect(
      await h.call("block.admit", {
        digest,
        grantEffects: true,
        approval: {
          request: req.id,
          quote: "yes",
          source: { harness: "codex", thread: "owner-chat" },
        },
      }),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  } finally {
    await h.close();
  }
  const state = memoryState();
  const base = {
    state,
    op: "block.admit",
    deviceRoot: "device",
    projectRoot: "project",
    ask: "ask",
    relay: { harness: "codex", id: "chat", pid: 1 },
  };
  let id = "";
  try {
    ownerApproval({
      ...base,
      input: { digest: "d1", grantEffects: true, effects: ["alpha:read"] },
    });
  } catch (error) {
    if (error instanceof ApprovalRequired && error.request)
      id = error.request.id;
    else throw error;
  }
  expect(() =>
    ownerApproval({
      ...base,
      input: {
        digest: "d1",
        grantEffects: true,
        effects: ["alpha:read", "alpha:write"],
        approval: {
          request: id,
          quote: "yes",
          source: { harness: "codex", thread: "chat" },
        },
      },
    }),
  ).toThrow("APPROVAL_REQUIRED");
});

test("code and effects are written in one record set or not at all", () => {
  const state = memoryState();
  const records = new Map<string, TrustRecord>();
  let writes = 0;
  const trust = new TrustStore(
    {
      get: (key) => records.get(key),
      set: (key, value) => {
        writes += 1;
        if (writes === 1) throw new Error("injected crash");
        records.set(key, value);
      },
      delete: () => {},
    },
    consumeOwnerApproval,
  );
  const proof = directApproval({
    state,
    op: "block.admit",
    input: {
      digest: "fixture",
      grantEffects: true,
      effects: ["alpha:read", "alpha:write"],
    },
    deviceRoot: "device",
    projectRoot: "project",
    method: "attended",
    ask: "ask",
    relay: { harness: "cli", id: "tty", pid: 1 },
  });
  expect(() =>
    trust.admit(proof, "fixture", ["alpha:read", "alpha:write"]),
  ).toThrow("injected crash");
  expect(writes).toBe(1);
  expect(records.get("fixture")).toBeUndefined();
  expect(() =>
    trust.admit(proof, "fixture", ["alpha:read", "alpha:write"]),
  ).toThrow("APPROVAL_REQUIRED");
});

test("one approval proof cannot cross between admit-only, grant-effects, different effects, or config.grant", () => {
  const issue = (input: Record<string, unknown>) =>
    directApproval({
      state: memoryState(),
      op: "block.admit",
      input,
      deviceRoot: "device",
      projectRoot: "project",
      method: "attended",
      ask: "ask",
      relay: { harness: "cli", id: "tty", pid: 1 },
    });
  const records = new Map<string, TrustRecord>();
  const trust = new TrustStore(
    {
      get: (key) => records.get(key),
      set: (key, value) => {
        records.set(key, value);
      },
      delete: (key) => {
        records.delete(key);
      },
    },
    consumeOwnerApproval,
  );
  const admitOnly = issue({ digest: "d1" });
  expect(() => trust.admit(admitOnly, "d1", ["alpha:read"])).toThrow(
    "APPROVAL_REQUIRED",
  );
  expect(() => trust.admit(admitOnly, "d1", [])).toThrow("APPROVAL_REQUIRED");
  const withEffects = issue({
    digest: "d2",
    grantEffects: true,
    effects: ["alpha:read"],
  });
  expect(() =>
    trust.admit(withEffects, "d2", ["alpha:read", "alpha:write"]),
  ).toThrow("APPROVAL_REQUIRED");
  expect(() => trust.admit(withEffects, "d2")).toThrow("APPROVAL_REQUIRED");
  expect(() => trust.grant(withEffects, "d2", ["alpha:read"])).toThrow(
    "APPROVAL_REQUIRED",
  );
  expect(() => trust.admit(withEffects, "d3", ["alpha:read"])).toThrow(
    "APPROVAL_REQUIRED",
  );
  trust.admit(withEffects, "d2", ["alpha:read"]);
  expect(records.get("d2")).toEqual({
    admitted: true,
    effects: ["alpha:read"],
  });
  expect(() => trust.admit(withEffects, "d2", ["alpha:read"])).toThrow(
    "APPROVAL_REQUIRED",
  );
});

test("unattended admit with grantEffects needs both block.admit and config.grant in owner.json", async () => {
  const h = await open();
  try {
    copyHello(h.root, "hello", "example.org/hello", "hello.say", [
      "alpha:read",
      "alpha:write",
    ]);
    const added = await h.call("block.add", { path: "./hello" });
    const digest = String(record(added.result)?.digest);
    h.policy(["block.admit"]);
    const missingGrant = await h.call("block.admit", {
      digest,
      grantEffects: true,
    });
    expect(missingGrant).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_REQUIRED" },
    });
    expect(missingGrant.ok ? "" : missingGrant.error.message).toContain(
      "config.grant",
    );
    h.policy(["config.grant"]);
    const missingAdmit = await h.call("block.admit", {
      digest,
      grantEffects: true,
    });
    expect(missingAdmit).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_REQUIRED" },
    });
    expect(missingAdmit.ok ? "" : missingAdmit.error.message).toContain(
      "block.admit",
    );
    h.policy(["block.admit", "config.grant"]);
    expect(
      await h.call("block.admit", { digest, grantEffects: true }),
    ).toMatchObject({
      ok: true,
      result: {
        digest,
        admitted: true,
        effects: ["alpha:read", "alpha:write"],
      },
    });
    expect(await h.call("hello.say", { name: "Owner" })).toMatchObject({
      ok: true,
    });
  } finally {
    await h.close();
  }
});

test("a routing block with grantEffects keeps its attended-terminal rule", async () => {
  const unattended = await open(undefined, true);
  try {
    copyHello(
      unattended.root,
      "route-check",
      "example.org/route-check",
      "route-check.run",
      ["files:read"],
      [{ slot: "routing", interface: "forge.routing-source@1" }],
      "project",
    );
    const added = await unattended.call("block.add", { path: "./route-check" });
    const digest = String(record(added.result)?.digest);
    unattended.policy(["block.admit", "config.grant"]);
    const refused = await unattended.call("block.admit", {
      digest,
      grantEffects: true,
    });
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: "APPROVAL_REQUIRED",
        repair: `npx forge block admit ${digest} --grant-effects`,
      },
    });
    expect(refused.ok ? "" : refused.error.message).toContain(
      "attended terminal",
    );
  } finally {
    await unattended.close();
  }
  const routingPrompts: string[] = [];
  const attended = await open(
    {
      tty: () => ({ stdin: true, stderr: true }),
      confirm: (_op, ask) => {
        routingPrompts.push(ask);
        return Promise.resolve(true);
      },
    },
    true,
  );
  try {
    copyHello(
      attended.root,
      "route-check",
      "example.org/route-check",
      "route-check.run",
      ["files:read"],
      [{ slot: "routing", interface: "forge.routing-source@1" }],
      "project",
    );
    const added = await attended.call("block.add", { path: "./route-check" });
    const digest = String(record(added.result)?.digest);
    expect(
      await attended.call("block.admit", { digest, grantEffects: true }),
    ).toMatchObject({
      ok: true,
      result: { digest, admitted: true, effects: ["files:read"] },
    });
    expect(routingPrompts).toEqual([
      `Admit block "example.org/route-check" at "${digest}" so its captured code can run AND grant effects: "files:read". Its code runs with your own user rights, not in a sandbox. It can read routing settings and quota state for project "project".`,
    ]);
    expect(
      routingPrompts[0]?.split("with your own user rights, not in a sandbox"),
    ).toHaveLength(2);
    expect(routingPrompts[0]?.split("not in a sandbox")).toHaveLength(2);
    await attended.closeAssembly();
    const trust = new LocalState(join(attended.deviceRoot, "trust.sqlite"));
    try {
      const saved = (await trust.open(false))?.get("forge/core-trust", digest);
      expect(record(saved?.value)?.admitted).toBe(true);
      expect(record(saved?.value)?.effects).toEqual(["files:read"]);
      expect(
        Array.isArray(record(saved?.value)?.readScopes) &&
          (record(saved?.value)?.readScopes as string[]).length > 0,
      ).toBe(true);
    } finally {
      await trust.close();
    }
  } finally {
    await attended.close();
  }
});

test("an agent session cannot approve admit with grantEffects and gets the command", async () => {
  const h = await open();
  try {
    copyHello(h.root, "hello", "example.org/hello", "hello.say", [
      "alpha:read",
    ]);
    const added = await h.call("block.add", { path: "./hello" });
    const digest = String(record(added.result)?.digest);
    h.policy(["block.admit", "config.grant"]);
    process.env.CLAUDE_CODE_SESSION_ID = "agent-session";
    const refused = await h.call("block.admit", {
      digest,
      grantEffects: true,
    });
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_REQUIRED" },
    });
    expect(refused.ok ? "" : refused.error.message).toContain(
      `npx forge block admit ${digest} --grant-effects`,
    );
    const asAgent = await h.callAsAgent("block.admit", {
      digest,
      grantEffects: true,
    });
    expect(asAgent).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  } finally {
    await h.close();
  }
});

test("external block admit prompts state user rights and no sandbox exactly once", async () => {
  const h = await open();
  try {
    cpSync(
      resolve(import.meta.dirname, "../../examples/external-hello"),
      join(h.root, "external-hello"),
      { recursive: true },
    );
    const added = await h.call("block.add", { path: "./external-hello" });
    const digest = String(record(added.result)?.digest);
    const withGrant = pendingRequest(
      await h.call("block.admit", { digest, grantEffects: true }),
    );
    const withoutGrant = pendingRequest(
      await h.call("block.admit", { digest }),
    );
    const notice =
      'It runs "server.mjs" as a separate program with your own user rights, not in a sandbox. Environment variables it receives: "GREETER_REGION". On Windows it also receives SystemRoot.';
    expect(withGrant.ask).toBe(
      `Admit block "org.example/greeter" at "${digest}" so its captured code can run AND grant effects: "environment:read", "external:process". ${notice}`,
    );
    expect(withoutGrant.ask).toBe(
      `Admit block "org.example/greeter" at "${digest}" so its captured code can run. Declared effects: "external:process", "environment:read". ${notice}`,
    );
    for (const prompt of [withGrant.ask, withoutGrant.ask]) {
      expect(
        prompt.split("with your own user rights, not in a sandbox"),
      ).toHaveLength(2);
      expect(prompt.split("not in a sandbox")).toHaveLength(2);
    }
  } finally {
    await h.close();
  }
});

test("approvedAdmissions reads old and new prompts and ignores tampered ones", () => {
  const state = memoryState();
  const dOld = `sha256:${"1".repeat(64)}`;
  const dNew = `sha256:${"2".repeat(64)}`;
  const dEmpty = `sha256:${"3".repeat(64)}`;
  const dTampered = `sha256:${"4".repeat(64)}`;
  const dNotice = `sha256:${"5".repeat(64)}`;
  const relay = { harness: "cli", id: "tty", pid: 1 };
  let clock = 1000;
  const log = (input: Record<string, unknown>, ask: string) =>
    directApproval({
      state,
      op: "block.admit",
      input,
      deviceRoot: "device",
      projectRoot: "project",
      method: "attended",
      ask,
      relay,
      now: () => (clock += 1000),
    });
  log(
    { digest: dOld },
    admissionAsk(["example.org/old"], dOld, ["alpha:read"]),
  );
  log(
    {
      digest: dNew,
      grantEffects: true,
      effects: ["alpha:read", "alpha:write"],
    },
    `${admissionGrantAsk(["example.org/new"], dNew, ["alpha:read", "alpha:write"])} It runs tool.cjs as a separate program.`,
  );
  log(
    { digest: dEmpty, grantEffects: true, effects: [] },
    admissionGrantAsk(["example.org/empty"], dEmpty, []),
  );
  log(
    { digest: dTampered, grantEffects: true, effects: ["alpha:read"] },
    admissionGrantAsk(["example.org/tampered"], dTampered, [
      "alpha:read",
      "alpha:write",
    ]),
  );
  log(
    { digest: dNotice },
    `${admissionAsk(["example.org/notice"], dNotice, ["alpha:read"])} Its code runs with your own user rights, not in a sandbox.`,
  );
  const rows = state.list("").map((entry) => ({ value: entry.value }));
  const lookup = approvedAdmissions(rows, "device", ["project"]);
  expect(lookup("example.org/old")).toEqual([dOld]);
  expect(lookup("example.org/new")).toEqual([dNew]);
  expect(lookup("example.org/empty")).toEqual([dEmpty]);
  expect(lookup("example.org/tampered")).toEqual([]);
  expect(lookup("example.org/notice")).toEqual([dNotice]);
});

test("TrustStore.check returns shell-safe repair text for missing effects", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const records = new Map<string, TrustRecord>([
    [digest, { admitted: true, effects: [] }],
  ]);
  const trust = new TrustStore({
    get: (key) => records.get(key),
    set: (key, value) => {
      records.set(key, value);
    },
    delete: (key) => {
      records.delete(key);
    },
  });
  let repair = "";
  try {
    trust.check(digest, ["notes:write"]);
  } catch (error) {
    repair =
      error instanceof Error && "error" in error
        ? String((error as { error: { repair?: string } }).error.repair ?? "")
        : "";
  }
  expect(repair).toContain(
    `Bash or PowerShell 7.3+: forge config grant --digest ${digest} --effects '["notes:write"]'`,
  );
  expect(repair).toContain(
    `Windows PowerShell 5.1 or PowerShell 7.0-7.2: forge config grant --digest ${digest} --effects '[\\"notes:write\\"]'`,
  );
});
