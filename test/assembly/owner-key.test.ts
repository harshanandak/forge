import { discoveryOperations } from "../../src/surface/discovery.ts";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ownerKeys,
  requireOwnerTerminal,
} from "../../src/assembly/owner-key.ts";
import { HUMAN_OWNER } from "../parity/matrix.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
const roots: string[] = [];
function device() {
  const root = mkdtempSync(join(tmpdir(), "forge-key-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const pass = () => Buffer.from("temporary test phrase");
function fixture() {
  const root = device(),
    keys = ownerKeys(root, 1024);
  const id = keys.init(pass(), pass());
  const path = join(root, "owner", "1");
  return {
    keys,
    id,
    secret: join(path, "key.json"),
    trust: join(path, "trust.json"),
  };
}
test("only a person on two terminals can use owner keys", () => {
  for (const [stdin, stderr, harness] of [
    [false, true, ""],
    [true, false, ""],
    [true, true, "agent"],
  ] as const)
    expect(() =>
      requireOwnerTerminal({ FORGE_HARNESS: harness }, stdin, stderr),
    ).toThrow("terminal");
  requireOwnerTerminal({}, true, true);
}, 5000);
test("owner commands are foreground human only and absent from MCP", async () => {
  const root = device(),
    assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
      project: false,
    });
  try {
    const names = createMcpHandlers(assembly.catalog)
      .listTools()
      .map((t) => t.name);
    for (const verb of HUMAN_OWNER) {
      const op = "owner." + verb;
      const entry = discoveryOperations.find((e) => e.op === op);
      expect(entry?.declaration).toMatchObject({
        foregroundOnly: true,
        callers: ["human"],
      });
      expect(names).not.toContain("owner_" + verb);
    }
  } finally {
    await assembly.close();
  }
}, 30000);
test("reject short Unicode and mismatched passphrases", () => {
  const keys = ownerKeys(device(), 1024);
  const short = Buffer.from("😀".repeat(11));
  expect(() => keys.init(short, short)).toThrow("12");
  expect(() => keys.init(pass(), Buffer.from("temporary test phrasE"))).toThrow(
    "match",
  );
}, 5000);
test("interruption publishing trust leaves no visible generation and retry works", () => {
  const root = device();
  expect(() =>
    ownerKeys(root, 1024, () => {
      throw Error(root);
    }).init(pass(), pass()),
  ).toThrow("private");
  expect(existsSync(join(root, "owner", "1"))).toBe(false);
  expect(ownerKeys(root, 1024).init(pass(), pass())).toHaveLength(64);
}, 5000);
test("encrypted key, no replacement, confirmed revocation, retained history and rotation", async () => {
  const { keys, id, secret } = fixture();
  const original = readFileSync(secret);
  const raw = keys
    .withKey(pass(), (key) => key)
    .privateKey.export({ format: "der", type: "pkcs8" });
  expect(original.includes(raw.subarray(-32))).toBe(false);
  expect(original.toString()).not.toContain(raw.toString("base64"));
  expect(() =>
    keys.withKey(Buffer.from("incorrect phrase"), (key) => key),
  ).toThrow("passphrase");

  expect(original.toString()).not.toContain("PRIVATE KEY");
  expect(JSON.parse(original.toString())).toMatchObject({
    version: 1,
    N: 1024,
    r: 8,
    p: 1,
  });
  await expect(
    keys.revoke("0".repeat(64), () => Promise.resolve(true)),
  ).rejects.toThrow("Unknown");
  expect(() => keys.init(pass(), pass())).toThrow("exists");
  await expect(keys.revoke(id, () => Promise.resolve(false))).rejects.toThrow(
    "confirmation",
  );
  await keys.revoke(id, () => Promise.resolve(true));
  expect(() => keys.withKey(pass(), (key) => key)).toThrow("revoked");
  const next = keys.init(pass(), pass());
  const trust = JSON.parse(
    readFileSync(join(secret, "../../2/trust.json"), "utf8"),
  ) as { trusted: Record<string, string>; revoked: string[]; enforce: boolean };
  expect(Object.keys(trust.trusted)).toEqual([id, next]);
  expect(trust.revoked).toEqual([id]);
  expect(trust.enforce).toBe(false);
  expect(readFileSync(secret)).toEqual(original);
}, 5000);
for (const name of ["trust"] as const) {
  test(
    "init refuses damaged or missing " + name,
    () => {
      const f = fixture();
      writeFileSync(f[name], "{");
      expect(() => f.keys.init(pass(), pass())).toThrow("private");
      rmSync(f[name]);
      expect(() => f.keys.init(pass(), pass())).toThrow("private");
    },
    5000,
  );
  test.skipIf(process.platform === "win32")(
    "init checks exact permissions on " + name,
    () => {
      const f = fixture();
      for (const mode of [0o644, 0o400, 0o700]) {
        chmodSync(f[name], mode);
        expect(() => f.keys.init(pass(), pass())).toThrow("private");
      }
    },
    5000,
  );
}

test("a different or retired encrypted key cannot be substituted", async () => {
  const { keys, secret, id } = fixture();
  const original = readFileSync(secret);
  writeFileSync(secret, readFileSync(fixture().secret));
  expect(() => keys.withKey(pass(), () => true)).toThrow("private");
  await keys.revoke(id, () => Promise.resolve(true));
  keys.init(pass(), pass());
  writeFileSync(join(secret, "../../2/key.json"), original);
  expect(() => keys.withKey(pass(), () => true)).toThrow("private");
}, 5000);

test("every authenticated field, cost bound and ciphertext are checked", () => {
  const { keys, secret } = fixture();
  const record = JSON.parse(readFileSync(secret, "utf8")) as Record<
    string,
    string | number
  >;
  for (const [k, v] of Object.entries(record)) {
    const altered =
      typeof v === "number"
        ? 2 ** 30
        : (v.startsWith("a") ? "b" : "a") + v.slice(1);
    writeFileSync(secret, JSON.stringify({ ...record, [k]: altered }));
    expect(() => keys.withKey(pass(), (key) => key), k).toThrow(
      typeof v === "number" ? "parameters" : "passphrase",
    );
  }
}, 5000);
for (const name of ["secret", "trust"] as const) {
  test(
    "unlock refuses damaged or missing " + name,
    () => {
      const f = fixture();
      writeFileSync(f[name], "{");
      expect(() => f.keys.withKey(pass(), (key) => key)).toThrow("private");
      rmSync(f[name]);
      expect(() => f.keys.withKey(pass(), (key) => key)).toThrow("private");
    },
    5000,
  );
  test.skipIf(process.platform === "win32")(
    "unlock checks exact permissions on " + name,
    () => {
      const f = fixture();
      for (const mode of [0o644, 0o400, 0o700]) {
        chmodSync(f[name], mode);
        expect(() => f.keys.withKey(pass(), (key) => key)).toThrow("private");
      }
    },
    5000,
  );
}
import { LocalState } from "../../src/assembly/state.ts";
import {
  ownerApproval,
  consumeOwnerApproval,
  ApprovalRequired,
} from "../../src/assembly/approval.ts";
import { signPending } from "../../src/assembly/owner-sign.ts";
import {
  verifyHumanReceipt,
  type HumanReceipt,
} from "../../src/core/trust/human-receipt.ts";
import { digest } from "../../src/core/trust/index.ts";

for (const mode of ["no key", "key", "signed"]) {
  test(
    "relayed approval still requires a reply and remains single use with " +
      mode,
    async () => {
      const root = device(),
        store = new LocalState(join(root, "trust.sqlite"));
      try {
        const owner = (await store.open(true))!;
        const state = owner.client("forge/core-approvals", {
          kind: "human",
          id: "owner",
        });
        const keys = ownerKeys(root, 1024);
        if (mode !== "no key") keys.init(pass(), pass());
        let now = 1000;
        const options = {
          state,
          deviceRoot: root,
          projectRoot: "project\n\u202e",
          op: "config.grant",
          input: { effects: ["z:write", "a:read", "z:write"] },
          ask: "Grant z:write to block example.org/one?\u202e",
          relay: { harness: "local", id: "owner", pid: 1 },
          now: () => now,
        };
        expect(() => ownerApproval(options)).toThrow(ApprovalRequired);
        const id = state.list()[0]!.key;
        const reply = () =>
          ownerApproval({
            ...options,
            input: {
              ...options.input,
              approval: {
                request: id,
                quote: "yes",
                source: { harness: "local", thread: "owner" },
              },
            },
          });
        if (mode === "signed") {
          let shown = "";
          const sign = (request = id, delay = 0) =>
            signPending({
              ...options,
              request,
              keys,
              prompt: (text, run) => {
                shown = text;
                now += delay;
                return Promise.resolve().then(() => run(pass()));
              },
            });
          for (const change of [
            { projectRoot: "different" },
            { deviceRoot: "different" },
          ]) {
            await expect(
              signPending({
                ...options,
                ...change,
                request: id,
                keys,
                prompt: () => Promise.reject(Error("unexpected prompt")),
              }),
            ).rejects.toThrow("fresh");
          }
          await expect(sign("unknown")).rejects.toThrow("pending");
          now += 86400000;
          await expect(sign()).rejects.toThrow("pending");
          now = 1000;
          await expect(sign(id, 900001)).rejects.toThrow("expired");
          let tick = 0;
          await expect(
            signPending({
              ...options,
              request: id,
              keys,
              now: () => (++tick === 3 ? now + 900001 : now),
              prompt: (_text, run) => Promise.resolve().then(() => run(pass())),
            }),
          ).rejects.toThrow("verification");
          expect(state.get(id)?.revision).toBe(1);
          await sign();
          const request = state.get(id)!.value as {
            binding: string;
            receipt: HumanReceipt;
            status: string;
          };
          expect(request.status).toBe("pending");
          expect(shown).not.toContain("\u202e");
          expect(shown).toContain("Grant z:write to block example.org/one?");
          expect(shown).toContain("\\u202e");
          const { trusted, revoked } = keys.withKey(pass(), (key) => key);
          const expected = {
            requestId: id,
            op: options.op,
            deviceId: digest(root),
            projectId: digest(options.projectRoot),
            digest: request.binding,
            effects: ["a:read", "z:write"],
          };
          expect(
            verifyHumanReceipt(request.receipt, expected, trusted, revoked, now)
              .ok,
          ).toBe(true);
          expect(
            JSON.parse(
              shown.slice(shown.indexOf("{"), shown.lastIndexOf("}") + 1),
            ),
          ).toEqual({
            ...expected,
            issuedAt: request.receipt.issuedAt,
            expiresAt: request.receipt.expiresAt,
          });
          for (const value of [
            ...expected.effects,
            expected.op,
            id,
            expected.digest,
            expected.deviceId,
            expected.projectId,
          ])
            expect(shown).toContain(value);
          expect(() =>
            ownerApproval({
              ...options,
              input: { ...options.input, approval: { request: id } },
            }),
          ).toThrow(ApprovalRequired);
          expect(() =>
            ownerApproval({
              ...options,
              input: {
                ...options.input,
                approval: {
                  request: id,
                  quote: "yes",
                  source: { harness: "local", thread: "owner" },
                },
                effects: [],
              },
            }),
          ).toThrow("different arguments");
          await expect(
            signPending({
              ...options,
              request: id,
              keys,
              prompt: (_text, run) => {
                expect(
                  consumeOwnerApproval(reply(), options.op, options.input),
                ).toBe(true);
                return Promise.resolve().then(() => run(pass()));
              },
            }),
          ).rejects.toThrow("The pending request changed.");
          await expect(sign()).rejects.toThrow("pending");
        } else
          expect(consumeOwnerApproval(reply(), options.op, options.input)).toBe(
            true,
          );
        expect(reply).toThrow("used");
      } finally {
        await store.close();
      }
    },
    15000,
  );
}

import { enforcedApproval } from "../../src/assembly/approval.ts";
test("signed requests bind live inputs, effects, roots and key status, expire and resist clock rollback", async () => {
  const deviceRoot = device(),
    store = new LocalState(join(deviceRoot, "trust.sqlite"));
  const keys = ownerKeys(deviceRoot, 1024);
  const key = keys.init(pass(), pass());
  expect(() => keys.enforce(true, Buffer.from("incorrect"))).toThrow(
    "passphrase",
  );
  keys.enforce(true, pass());
  expect(() => keys.enforce(false, Buffer.from("incorrect"))).toThrow(
    "passphrase",
  );
  try {
    const state = (await store.open(true))!.client("forge/core-approvals", {
      kind: "human",
      id: "owner",
    });
    let time = 1000000;
    const options = {
      state,
      deviceRoot,
      projectRoot: "project",
      op: "block.admit",
      input: { digest: "example" },
      effects: ["test:write"],
      ask: "Admit example?",
      relay: { harness: "local", id: "owner", pid: 1 },
      now: () => time,
    };
    async function pending() {
      try {
        await enforcedApproval(options);
      } catch (error) {
        if (error instanceof ApprovalRequired && error.request)
          return error.request.id;
        throw error;
      }
      throw Error("missing refusal");
    }
    const request = await pending(),
      other = await pending();
    const sign = () =>
      signPending({
        ...options,
        keys,
        request,
        prompt: (_text, run) => Promise.resolve(run(pass())),
      });
    await sign();
    const input = { ...options.input, approval: { request } };
    const retry = (
      changes: Partial<Parameters<typeof enforcedApproval>[0]> = {},
    ) => enforcedApproval({ ...options, input, ...changes });
    const row = state.get(request)!;
    state.put(
      other,
      { ...(row.value as object), id: other },
      { expectRevision: 1 },
    );
    const second = device(),
      secondKeys = ownerKeys(second, 1024);
    secondKeys.init(pass(), pass());
    secondKeys.enforce(true, pass());
    for (const change of [
      { input: { ...input, approval: { request: other } } },
      { input: { ...input, digest: "changed" } },
      { effects: ["more:write"] },
      { projectRoot: "different" },
      { deviceRoot: second },
      { op: "config.grant" },
    ])
      await expect(retry(change)).rejects.toThrow(ApprovalRequired);
    time += 900000;
    await expect(retry()).rejects.toThrow(ApprovalRequired);
    await sign();
    time += 70000;
    await pending();
    time -= 60001;
    await expect(retry()).rejects.toThrow("clock");
    time++;
    await keys.revoke(key, () => Promise.resolve(true));
    await expect(retry()).rejects.toThrow(ApprovalRequired);
    const trust = join(deviceRoot, "owner", "1", "trust.json");
    if (process.platform !== "win32") {
      chmodSync(trust, 0o644);
      await expect(retry()).rejects.toThrow("private");
      chmodSync(trust, 0o600);
    }
    writeFileSync(trust, "{");
    await expect(retry()).rejects.toThrow("private");
    rmSync(trust);
    await expect(retry()).rejects.toThrow("private");
  } finally {
    await store.close();
  }
}, 15000);

test("disabling without a passphrase requires retirement of the lost key", async () => {
  const { keys, id } = fixture();
  keys.enforce(true, pass());
  expect(() => keys.enforce(false)).toThrow("Revoke");
  await keys.revoke(id, () => Promise.resolve(true));
  expect(() => keys.enforce(true, pass())).toThrow("revoked");
  expect(keys.enforce(false)).toEqual({ enforce: false });
  expect(keys.enforced(() => true)).toBeUndefined();
}, 5000);
