import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import schema from "../../sandbox/manifest.schema.json" with { type: "json" };
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";

const linux = test.skipIf(process.platform !== "linux");
afterEach(cleanFixtures);

const load =
  'const {loadManifest}=await import("' +
  sandboxUrl +
  'manifest.mjs"); try { loadManifest(process.argv[1]); console.log("valid"); }' +
  ' catch { console.log("invalid manifest"); process.exitCode=40; }';

function check(
  box: ReturnType<typeof fixture>,
  path = box.manifestPath,
  setup = "",
) {
  const result = box.runNode(["--input-type=module", "-e", setup + load, path]);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain(box.dir);
  expect(result.stdout).not.toContain(marker);
  expect(result.stdout.trim()).toBe(
    result.status === 0 ? "valid" : "invalid manifest",
  );
  expect(result.status === 0 || result.status === 40).toBe(true);
  return result.status === 0;
}

type Rule = {
  $ref?: string;
  type?: string;
  const?: unknown;
  enum?: unknown[];
  additionalProperties?: boolean;
  required?: string[];
  properties?: Record<string, Rule>;
  items?: Rule;
  minItems?: number;
  uniqueItems?: boolean;
  pattern?: string;
};

function matches(value: unknown, rule: Rule): boolean {
  if (rule.$ref) {
    const name = rule.$ref.split("/").at(-1) as keyof typeof schema.$defs;
    return matches(value, schema.$defs[name]);
  }
  if (rule.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return false;
    const properties = rule.properties ?? {};
    return (
      (rule.required ?? []).every((key) => Object.hasOwn(value, key)) &&
      Object.entries(value).every(([key, member]) =>
        properties[key]
          ? matches(member, properties[key])
          : rule.additionalProperties !== false,
      )
    );
  }
  if (rule.type === "array")
    return (
      Array.isArray(value) &&
      value.length >= (rule.minItems ?? 0) &&
      (!rule.uniqueItems || new Set(value).size === value.length) &&
      value.every((member) => rule.items && matches(member, rule.items))
    );
  if (rule.const !== undefined) return value === rule.const;
  if (rule.enum) return rule.enum.includes(value);
  return (
    typeof value === "string" &&
    (!rule.pattern || new RegExp(rule.pattern).test(value))
  );
}

linux(
  "the schema and loader enforce closed manifest fields",
  () => {
    const box = fixture();
    const m = box.manifest;
    expect(matches(m, schema)).toBe(true);
    expect(check(box)).toBe(true);
    for (const length of [40, 64]) {
      const pinned = { ...m, repo: { ...m.repo, commit: "a".repeat(length) } };
      writeFileSync(box.manifestPath, JSON.stringify(pinned));
      expect(matches(pinned, schema)).toBe(true);
      expect(check(box)).toBe(true);
    }
    const invalid = [
      null,
      [],
      { ...m, schemaVersion: "forge.sandbox/0" },
      { ...m, schemaVersion: undefined },
      { ...m, id: "" },
      { ...m, id: 7 },
      { ...m, user: "bad user" },
      { ...m, skeletonDir: undefined },
      { ...m, skeletonDir: "relative" },
      { ...m, extra: marker },
      { ...m, forge: null },
      { ...m, forge: { ...m.forge, extra: marker } },
      { ...m, forge: { ...m.forge, version: "latest" } },
      { ...m, launcher: [] },
      { ...m, launcher: { ...m.launcher, extra: marker } },
      { ...m, launcher: { ...m.launcher, prefix: "relative" } },
      { ...m, launcher: { ...m.launcher, bin: "/bin\n" } },
      { ...m, launcher: { ...m.launcher, names: "forge" } },
      { ...m, launcher: { ...m.launcher, names: [] } },
      { ...m, launcher: { ...m.launcher, names: ["../forge"] } },
      { ...m, launcher: { ...m.launcher, names: ["forge", "forge"] } },
      { ...m, repo: null },
      { ...m, repo: { ...m.repo, extra: marker } },
      { ...m, repo: { ...m.repo, url: "https://github.com.evil.test/forge" } },
      { ...m, repo: { ...m.repo, url: "https://github.com/example/.." } },
      { ...m, repo: { ...m.repo, dir: "relative" } },
      { ...m, repo: { ...m.repo, cloneAt: "later" } },
      { ...m, repo: { ...m.repo, commit: "abcdef1" } },
      { ...m, repo: { ...m.repo, commit: "z".repeat(40) } },
      { ...m, account: false },
      { ...m, account: { ...m.account, approval_file: marker } },
      { ...m, account: { ...m.account, login: "bad login" } },
      { ...m, account: { ...m.account, approvalFile: "relative" } },
    ];
    for (const value of invalid) {
      const encoded = JSON.stringify(value);
      writeFileSync(box.manifestPath, encoded);
      expect(matches(JSON.parse(encoded) as unknown, schema)).toBe(false);
      expect(check(box)).toBe(false);
    }
  },
  30_000,
);

linux(
  "manifest integrity is a canonical SHA-512 digest in the schema and loader",
  () => {
    const box = fixture();
    const m = box.manifest;
    for (const integrity of [
      "sha256-test",
      "sha512-!",
      "sha512-" + Buffer.alloc(63).toString("base64"),
      m.forge.integrity.slice(0, -3) + "B==",
    ]) {
      const invalid = { ...m, forge: { ...m.forge, integrity } };
      writeFileSync(box.manifestPath, JSON.stringify(invalid));
      expect([check(box), matches(invalid, schema)]).toEqual([false, false]);
    }
  },
  30_000,
);

linux(
  "manifest JSON and UTF-8 failures keep paths and values out of diagnostics",
  () => {
    const box = fixture();
    writeFileSync(
      box.manifestPath,
      '{"path":"' + box.dir + '","value":"' + marker + '"',
    );
    expect(check(box)).toBe(false);
    const manifest = {
      ...box.manifest,
      repo: { ...box.manifest.repo, dir: box.dir + "/~" },
    };
    const encoded = Buffer.from(JSON.stringify(manifest));
    expect(encoded.indexOf(126)).toBeGreaterThan(0);
    encoded[encoded.indexOf(126)] = 255;
    writeFileSync(box.manifestPath, encoded);
    expect(check(box)).toBe(false);
    const replacement =
      "globalThis.TextDecoder = class extends TextDecoder { constructor(label) { super(label, { fatal: false }); } };";
    expect(check(box, box.manifestPath, replacement)).toBe(true);
  },
  30_000,
);

linux(
  "the public loader sanitizes filesystem and JSON errors",
  () => {
    const box = fixture();
    writeFileSync(box.manifestPath, ":" + marker);
    const inspect =
      'const {loadManifest}=await import("' +
      sandboxUrl +
      'manifest.mjs"); try { loadManifest(process.argv[1]); } catch (error) {' +
      'const keys=Object.getOwnPropertyNames(error).filter(key=>key!=="stack");' +
      "console.log(JSON.stringify(error,keys)); process.exitCode=40; }";
    const failures = [
      join(box.dir, "missing", "manifest.json"),
      box.manifestPath,
    ].map((path) => box.runNode(["--input-type=module", "-e", inspect, path]));
    expect(failures.map(({ status, stderr }) => [status, stderr])).toEqual([
      [40, ""],
      [40, ""],
    ]);
    const expected = '{"message":"Cannot read or parse sandbox manifest"}';
    expect(failures.map(({ stdout }) => stdout.trim())).toEqual([
      expected,
      expected,
    ]);
  },
  30_000,
);

linux(
  "manifest file checks refuse unsafe modes, links, special files and size changes",
  () => {
    const box = fixture();
    for (const mode of [0o664, 0o646]) {
      chmodSync(box.manifestPath, mode);
      expect(check(box)).toBe(false);
    }
    chmodSync(box.manifestPath, 0o644);
    const link = join(box.dir, "link.json");
    symlinkSync(box.manifestPath, link);
    expect(check(box, link)).toBe(false);
    const child = join(box.dir, "child");
    mkdirSync(child);
    writeFileSync(join(child, "manifest.json"), JSON.stringify(box.manifest));
    symlinkSync(box.dir, join(box.dir, "alias"));
    expect(check(box, join(box.dir, "alias", "child", "manifest.json"))).toBe(
      false,
    );
    const hard = join(box.dir, "hard.json");
    linkSync(box.manifestPath, hard);
    expect(check(box, hard)).toBe(false);
    expect(check(box, child)).toBe(false);
    const fifo = join(box.dir, "fifo");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    expect(check(box, fifo)).toBe(false);

    const large = fixture();
    writeFileSync(
      large.manifestPath,
      JSON.stringify(large.manifest) + " ".repeat(1024 * 1024),
    );
    expect(check(large)).toBe(false);
    const changing = fixture();
    const mutate =
      'const {createRequire,syncBuiltinESMExports}=await import("node:module");' +
      'const fs=createRequire(import.meta.url)("node:fs"); const stat=fs.fstatSync;' +
      "fs.fstatSync=(fd,...args)=>{const result=stat(fd,...args);" +
      'if(result.isFile()) fs.appendFileSync(process.argv[1]," ");return result;};syncBuiltinESMExports();';
    expect(check(changing, changing.manifestPath, mutate)).toBe(false);
  },
  30_000,
);
