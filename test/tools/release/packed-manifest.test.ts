import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  failureText,
  nativeTarget,
  nativeTargets,
} from "../../../tools/release/native-packages.ts";
import {
  addPackedManifest,
  checkPackedManifest,
  packedOptionalDependencies,
} from "../../../tools/release/packed-manifest.ts";

setDefaultTimeout(5_000);

const directory = mkdtempSync(join(tmpdir(), "forge-packed-manifest-test-"));
let index = 0;
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

const failure = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return failureText(error);
  }
  throw new Error("expected a failure");
};

type Entry = { name: string; mode: number; data: Buffer };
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
function writeTar(entries: Entry[]): string {
  const path = join(directory, `${index}.tgz`);
  index += 1;
  writeFileSync(path, tar(entries));
  return path;
}
function manifestTar(manifest: string | null): string {
  const entries: Entry[] = [
    { name: "package/README.md", mode: 0o644, data: Buffer.from("fixture\n") },
  ];
  if (manifest !== null)
    entries.push({
      name: "package/package.json",
      mode: 0o644,
      data: Buffer.from(manifest),
    });
  return writeTar(entries);
}
function validManifest(patch: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name: "@southbrick/forge",
    version: "1.2.3",
    publishConfig: { access: "public" },
    scripts: { postinstall: "node dist/bin/install-native.js" },
    optionalDependencies: packedOptionalDependencies("1.2.3"),
    ...patch,
  });
}
function manifestFile(text: string): string {
  const path = join(directory, `${index}.json`);
  index += 1;
  writeFileSync(path, text);
  return path;
}

test("add pins exactly the native target packages and preserves the existing key order", () => {
  const path = manifestFile(
    '{\n  "name": "standin",\n  "version": "1.2.3",\n  "bin": {\n    "standin": "bin.js"\n  }\n}\n',
  );
  addPackedManifest(path);
  const rows = Object.keys(nativeTargets).map((key, index, all) => {
    const comma = index + 1 === all.length ? "" : ",";
    return `    ${JSON.stringify(nativeTarget(key).package)}: "1.2.3"${comma}`;
  });
  expect(readFileSync(path, "utf8")).toBe(
    `{\n  "name": "standin",\n  "version": "1.2.3",\n  "bin": {\n    "standin": "bin.js"\n  },\n  "scripts": {\n    "postinstall": "node dist/bin/install-native.js"\n  },\n  "optionalDependencies": {\n${rows.join("\n")}\n  }\n}\n`,
  );
});

test("add refuses an existing optionalDependencies field without rewriting the file", () => {
  const before =
    '{\n  "name": "standin",\n  "version": "1.2.3",\n  "optionalDependencies": {}\n}\n';
  const path = manifestFile(before);
  expect(failure(() => addPackedManifest(path))).toBe(
    "native package: packed manifest: optionalDependencies already exists",
  );
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("check accepts exactly pinned native platform packages", () => {
  expect(checkPackedManifest(manifestTar(validManifest()))).toBeUndefined();
});

const rejections: [string, string, string][] = [
  [
    "a missing package manifest",
    "missing package/package.json",
    manifestTar(null),
  ],
  [
    "non-JSON package manifest",
    "package.json is not JSON",
    manifestTar("not json"),
  ],
  [
    "a non-object package manifest",
    "package.json is not an object",
    manifestTar("[]"),
  ],
  [
    "the wrong package name",
    "package name does not match",
    manifestTar(validManifest({ name: "standin" })),
  ],
  [
    "a ranged package version",
    "version is not exact",
    manifestTar(validManifest({ version: "^1.2.3" })),
  ],
  [
    "missing optionalDependencies",
    "optionalDependencies is missing",
    manifestTar(
      JSON.stringify({ name: "@southbrick/forge", version: "1.2.3" }),
    ),
  ],
  [
    "non-object optionalDependencies",
    "optionalDependencies is not an object",
    manifestTar(validManifest({ optionalDependencies: [] })),
  ],
];
for (const [name, message, tarball] of rejections)
  test(`check rejects ${name}`, () => {
    expect(failure(() => checkPackedManifest(tarball))).toBe(
      `native package: packed manifest: ${message}`,
    );
  });

test("check rejects a missing platform package by name", () => {
  const optional = packedOptionalDependencies("1.2.3");
  const missing = nativeTarget("linux-x64").package;
  delete optional[missing];
  const tarball = manifestTar(
    validManifest({ optionalDependencies: optional }),
  );
  expect(failure(() => checkPackedManifest(tarball))).toBe(
    `native package: packed manifest: optionalDependencies is missing ${missing}`,
  );
});

test("check rejects a platform package pinned to another version", () => {
  const optional = packedOptionalDependencies("1.2.3");
  const changed = nativeTarget("linux-x64").package;
  optional[changed] = "1.2.4";
  const tarball = manifestTar(
    validManifest({ optionalDependencies: optional }),
  );
  expect(failure(() => checkPackedManifest(tarball))).toBe(
    `native package: packed manifest: optionalDependencies does not exactly pin ${changed}`,
  );
});

test("check rejects a ranged platform package version", () => {
  const optional = packedOptionalDependencies("1.2.3");
  const changed = nativeTarget("darwin-arm64").package;
  optional[changed] = "^1.2.3";
  const tarball = manifestTar(
    validManifest({ optionalDependencies: optional }),
  );
  expect(failure(() => checkPackedManifest(tarball))).toBe(
    `native package: packed manifest: optionalDependencies does not exactly pin ${changed}`,
  );
});

test("check rejects an unexpected optional package by name", () => {
  const tarball = manifestTar(
    validManifest({
      optionalDependencies: {
        ...packedOptionalDependencies("1.2.3"),
        "unexpected-package": "1.2.3",
      },
    }),
  );
  expect(failure(() => checkPackedManifest(tarball))).toBe(
    "native package: packed manifest: optionalDependencies has unexpected package unexpected-package",
  );
});

for (const script of ["preinstall", "install", "prepare"])
  test(`check rejects the ${script} script`, () => {
    const tarball = manifestTar(
      validManifest({ scripts: { [script]: "true" } }),
    );
    expect(failure(() => checkPackedManifest(tarball))).toBe(
      `native package: packed manifest: install script is forbidden: ${script}`,
    );
  });

test("check rejects a missing scripts object", () => {
  const tarball = manifestTar(validManifest({ scripts: undefined }));
  expect(failure(() => checkPackedManifest(tarball))).toBe(
    "native package: packed manifest: scripts is missing",
  );
});

test("check rejects a postinstall that does not exactly run install-native.js", () => {
  const tarball = manifestTar(
    validManifest({ scripts: { postinstall: "node install-native.js" } }),
  );
  expect(failure(() => checkPackedManifest(tarball))).toBe(
    "native package: packed manifest: postinstall does not exactly run install-native.js",
  );
});

test("check rejects a non-public publishConfig", () => {
  const tarball = manifestTar(
    validManifest({ publishConfig: { access: "restricted" } }),
  );
  expect(failure(() => checkPackedManifest(tarball))).toBe(
    "native package: packed manifest: publishConfig must set public access",
  );
});

for (const field of [
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
])
  test(`check rejects ${field}`, () => {
    const tarball = manifestTar(validManifest({ [field]: { fixture: "1" } }));
    expect(failure(() => checkPackedManifest(tarball))).toBe(
      `native package: packed manifest: dependency field is forbidden: ${field}`,
    );
  });

test("check failures reuse failureText without absolute paths", () => {
  const missing = join(directory, "missing tarball.tgz");
  expect(failure(() => checkPackedManifest(missing))).toBe(
    "native package: ENOENT",
  );
  expect(failureText(new Error(`Command failed in ${directory}`))).toBe(
    "native package: command failed",
  );
});
