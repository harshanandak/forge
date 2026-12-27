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
