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
    "damaged or missing " + name + " fails closed",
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
    "exact permissions on " + name,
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
