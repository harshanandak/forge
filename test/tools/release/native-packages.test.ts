import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  checkNative,
  failureText,
  nativeTarget,
  packNative,
} from "../../../tools/release/native-packages.ts";

setDefaultTimeout(5_000);

const failure = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return failureText(error);
  }
  throw new Error("expected a failure");
};

type Entry = { name: string; mode: number; data: Buffer };
const spec = nativeTarget("linux-x64");
const rootPackage = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
) as {
  version: string;
  description: string;
  license: string;
  repository: unknown;
};
const directory = mkdtempSync(join(tmpdir(), "forge-native-package-test-"));
let index = 0;
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function numberField(
  header: Buffer,
  value: number,
  offset: number,
  length: number,
): void {
  header.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1);
}
function tar(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    numberField(header, entry.mode, 100, 8);
    numberField(header, 0, 108, 8);
    numberField(header, 0, 116, 8);
    numberField(header, entry.data.length, 124, 12);
    numberField(header, 0, 136, 12);
    header.write("        ", 148, 8);
    header.write("0", 156, 1);
    header.write("ustar\0", 257, 6);
    header.write("00", 263, 2);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    const padding = Buffer.alloc((512 - (entry.data.length % 512)) % 512);
    parts.push(header, entry.data, padding);
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
function write(entries: Entry[]): string {
  const path = join(directory, `${index}.tgz`);
  index += 1;
  writeFileSync(path, tar(entries));
  return path;
}
function elf(machine: number, interpreter = false): Buffer {
  const data = Buffer.alloc(interpreter ? 120 : 64);
  data.writeUInt32BE(0x7f454c46, 0);
  data[4] = 2;
  data[5] = 1;
  data.writeUInt16LE(machine, 18);
  data.writeBigUInt64LE(64n, 32);
  data.writeUInt16LE(64, 52);
  data.writeUInt16LE(56, 54);
  data.writeUInt16LE(interpreter ? 1 : 0, 56);
  if (interpreter) data.writeUInt32LE(3, 64);
  return data;
}
function validEntries(
  patch: Record<string, unknown> = {},
  binary = elf(62),
  mode = 0o755,
  extra: Entry[] = [],
  omitBinary = false,
): Entry[] {
  const manifest = {
    name: spec.package,
    version: rootPackage.version,
    description: rootPackage.description,
    license: rootPackage.license,
    repository: rootPackage.repository,
    publishConfig: { access: "public" },
    os: [spec.os],
    cpu: [spec.cpu],
    files: [spec.executable],
    ...patch,
  };
  const entries: Entry[] = [
    { name: "package/LICENSE", mode: 0o644, data: Buffer.from("MIT\n") },
    {
      name: "package/package.json",
      mode: 0o644,
      data: Buffer.from(JSON.stringify(manifest)),
    },
  ];
  if (!omitBinary)
    entries.push({ name: `package/${spec.executable}`, mode, data: binary });
  return [...entries, ...extra];
}
function reject(entries: Entry[]): () => string {
  return () => checkNative("linux-x64", write(entries));
}

test("check accepts a valid linux x64 package", () => {
  expect(checkNative("linux-x64", write(validEntries()))).toMatch(
    /^[a-f0-9]{64}$/,
  );
});

const cases: [string, string, () => Entry[]][] = [
  [
    "a wrong name",
    "package name does not match",
    () => validEntries({ name: `${spec.package}-wrong` }),
  ],
  [
    "a wrong version",
    "version does not match",
    () => validEntries({ version: `${rootPackage.version}-wrong` }),
  ],
  [
    "a wrong os",
    "os or cpu does not match",
    () => validEntries({ os: ["darwin"] }),
  ],
  [
    "a wrong cpu",
    "os or cpu does not match",
    () => validEntries({ cpu: ["arm64"] }),
  ],
  [
    "an extra file",
    "unexpected file list",
    () =>
      validEntries({}, elf(62), 0o755, [
        { name: "package/extra", mode: 0o644, data: Buffer.from("x") },
      ]),
  ],
  [
    "a missing binary",
    "unexpected file list",
    () => validEntries({}, elf(62), 0o755, [], true),
  ],
  [
    "a non-public publishConfig",
    "publishConfig must set public access",
    () => validEntries({ publishConfig: { access: "restricted" } }),
  ],
  [
    "a postinstall script",
    "forbidden package field: scripts",
    () => validEntries({ scripts: { postinstall: "true" } }),
  ],
  [
    "a dependency field",
    "forbidden package field: dependencies",
    () => validEntries({ dependencies: { leftpad: "1.0.0" } }),
  ],
  [
    "a non-executable Unix binary",
    "Unix binary is not mode 0755",
    () => validEntries({}, elf(62), 0o644),
  ],
  [
    "a binary for the wrong CPU",
    "binary CPU does not match",
    () => validEntries({}, elf(183)),
  ],
  [
    "a dynamically linked Linux binary",
    "Linux binary is dynamically linked",
    () => validEntries({}, elf(62, true)),
  ],
];
for (const [name, message, entries] of cases)
  test(`check rejects ${name}`, () => {
    expect(reject(entries())).toThrow(`native package: ${message}`);
  });

test("failures name the problem without any absolute path", () => {
  const missing = join(directory, "no such file");
  const binary = join(directory, "present binary");
  writeFileSync(binary, "x");
  expect(
    failure(() => packNative("linux-x64", missing, missing, missing)),
  ).toBe("native package: missing binary");
  expect(
    failure(() => packNative("linux-x64", binary, directory, missing)),
  ).toBe("native package: package folder already exists");
  expect(failure(() => checkNative("linux-x64", missing))).toBe(
    "native package: ENOENT",
  );
  expect(failureText(new Error(`Command failed in ${directory}`))).toBe(
    "native package: command failed",
  );
});
