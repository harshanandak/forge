import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { nodeRunIsolation } from "../../src/adapters/node-runtime/isolation.ts";
import {
  blockCapture,
  captureOutsideBlock,
  readOfficialBlocks,
  resolveBlock,
} from "../../src/assembly/capture.ts";
import type { OfficialBlock } from "../../src/contract/naming.ts";
import {
  Catalog,
  captureInstalledBlock,
} from "../../src/core/catalog/index.ts";
import { Runtime } from "../../src/core/runtime/index.ts";
import { TrustStore } from "../../src/core/trust/index.ts";
import { listOfficialBlocks } from "../../tools/check-shipped-blocks.ts";

setDefaultTimeout(30_000);

const hello = resolve(import.meta.dirname, "../../examples/hello-block");
const OFFICIAL_ID = "forge/sample";
const OFFICIAL_PACKAGE = "@southbrick/forge-block-sample";
const OFFICIAL_VERSION = "1.0.0";
const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-official-block-"));
  folders.push(dir);
  return dir;
}

function installPackage(
  root: string,
  pkg: string,
  id: string,
  version = OFFICIAL_VERSION,
  entrySuffix = "",
): { readonly folder: string; readonly digest: string } {
  const folder = join(root, "node_modules", pkg);
  mkdirSync(folder, { recursive: true });
  cpSync(hello, folder, { recursive: true });
  const manifestPath = join(folder, "forge.block.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
    string,
    unknown
  >;
  manifest.id = id;
  manifest.version = version;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ name: pkg, version }),
  );
  if (entrySuffix.length > 0) {
    const entryPath = join(folder, "index.cjs");
    writeFileSync(entryPath, readFileSync(entryPath, "utf8") + entrySuffix);
  }
  const digest = captureInstalledBlock(folder, blockCapture).digest;
  return { folder, digest };
}

function loadOfficial(dir: string, content: unknown): readonly OfficialBlock[] {
  const file = join(dir, "official.json");
  writeFileSync(
    file,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  return readOfficialBlocks(pathToFileURL(file));
}

function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

function expectNameReserved(
  run: () => unknown,
  parts: readonly string[],
): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({
    error: { code: "NAME_RESERVED", retry: "never" },
  });
  const message =
    typeof caught === "object" &&
    caught !== null &&
    "error" in caught &&
    typeof caught.error === "object" &&
    caught.error !== null &&
    "message" in caught.error
      ? String(caught.error.message)
      : "";
  for (const part of parts) expect(message).toContain(part);
}

async function runHello(
  block: ReturnType<typeof captureOutsideBlock>,
  pkg: string,
) {
  const catalog = new Catalog(
    {
      schemaVersion: "forge.config/1",
      blocks: { sample: { source: { package: pkg } } },
    },
    new Map([["sample", block]]),
    "1.0.0",
  );
  const runtime = new Runtime(catalog, new TrustStore(), {
    isolation: nodeRunIsolation,
  });
  return runtime.invoke({
    schemaVersion: "forge.invocation/1",
    requestId: "req-1",
    op: "hello.say",
    input: { name: "Ada" },
    caller: "agent",
    context: {
      actor: { kind: "agent", id: "tester" },
      device: { id: "dev-1" },
    },
  });
}

test("an official package with matching id, package name and digest runs without owner approval", async () => {
  const root = workspace();
  const { digest } = installPackage(root, OFFICIAL_PACKAGE, OFFICIAL_ID);
  const official = loadOfficial(root, [
    {
      id: OFFICIAL_ID,
      package: OFFICIAL_PACKAGE,
      version: OFFICIAL_VERSION,
      digest,
    },
  ]);
  const block = captureOutsideBlock(
    root,
    { package: OFFICIAL_PACKAGE },
    undefined,
    official,
  );
  expect(block.shipped).toBe(true);
  expect(block.manifest.id).toBe(OFFICIAL_ID);
  expect(block.digest).toBe(digest);
  expect(await runHello(block, OFFICIAL_PACKAGE)).toMatchObject({
    ok: true,
    result: { message: "Hello, Ada!" },
  });
});

test("an official package with one byte changed in its entry is refused as a digest mismatch", () => {
  const root = workspace();
  const { digest } = installPackage(root, OFFICIAL_PACKAGE, OFFICIAL_ID);
  const official = loadOfficial(root, [
    {
      id: OFFICIAL_ID,
      package: OFFICIAL_PACKAGE,
      version: OFFICIAL_VERSION,
      digest,
    },
  ]);
  const entryPath = join(root, "node_modules", OFFICIAL_PACKAGE, "index.cjs");
  writeFileSync(entryPath, readFileSync(entryPath, "utf8") + "\n");
  expectNameReserved(
    () =>
      captureOutsideBlock(
        root,
        { package: OFFICIAL_PACKAGE },
        undefined,
        official,
      ),
    ["digest"],
  );
});

test("a different package name carrying the official id and digest is refused as a package name mismatch", () => {
  const root = workspace();
  const wrongPackage = "@other/forge-block-sample";
  const { digest } = installPackage(root, wrongPackage, OFFICIAL_ID);
  const official = loadOfficial(root, [
    {
      id: OFFICIAL_ID,
      package: OFFICIAL_PACKAGE,
      version: OFFICIAL_VERSION,
      digest,
    },
  ]);
  expectNameReserved(
    () =>
      captureOutsideBlock(root, { package: wrongPackage }, undefined, official),
    ["package name"],
  );
});

test("the official package claiming a different forge id with the same digest is refused as a block id mismatch", () => {
  const root = workspace();
  const { digest } = installPackage(root, OFFICIAL_PACKAGE, "forge/other");
  const official = loadOfficial(root, [
    {
      id: OFFICIAL_ID,
      package: OFFICIAL_PACKAGE,
      version: OFFICIAL_VERSION,
      digest,
    },
  ]);
  expectNameReserved(
    () =>
      captureOutsideBlock(
        root,
        { package: OFFICIAL_PACKAGE },
        undefined,
        official,
      ),
    ["block id"],
  );
});

test("an older release digest that is no longer in the official list is refused as a digest mismatch", () => {
  const root = workspace();
  const { digest: olderDigest } = installPackage(
    root,
    OFFICIAL_PACKAGE,
    OFFICIAL_ID,
    "0.9.0",
  );
  const newerRoot = workspace();
  const { digest: newerDigest } = installPackage(
    newerRoot,
    OFFICIAL_PACKAGE,
    OFFICIAL_ID,
    "1.0.0",
    "\n",
  );
  expect(olderDigest).not.toBe(newerDigest);
  const official = loadOfficial(root, [
    {
      id: OFFICIAL_ID,
      package: OFFICIAL_PACKAGE,
      version: "1.0.0",
      digest: newerDigest,
    },
  ]);
  expectNameReserved(
    () =>
      captureOutsideBlock(
        root,
        { package: OFFICIAL_PACKAGE },
        undefined,
        official,
      ),
    ["digest"],
  );
});

test("a changed copy higher in node_modules shadows the valid copy and is refused", () => {
  const parent = workspace();
  const { digest } = installPackage(parent, OFFICIAL_PACKAGE, OFFICIAL_ID);
  const child = join(parent, "app");
  installPackage(child, OFFICIAL_PACKAGE, OFFICIAL_ID, OFFICIAL_VERSION, "\n");
  const official = loadOfficial(parent, [
    {
      id: OFFICIAL_ID,
      package: OFFICIAL_PACKAGE,
      version: OFFICIAL_VERSION,
      digest,
    },
  ]);
  expectNameReserved(
    () =>
      captureOutsideBlock(
        child,
        { package: OFFICIAL_PACKAGE },
        undefined,
        official,
      ),
    ["digest"],
  );
});

test("an official package folder linked outside its node_modules folder is refused", () => {
  const root = workspace();
  const outside = workspace();
  const { folder: outsideFolder, digest } = installPackage(
    outside,
    OFFICIAL_PACKAGE,
    OFFICIAL_ID,
  );
  const linkTarget = join(root, "node_modules", OFFICIAL_PACKAGE);
  mkdirSync(join(root, "node_modules", "@southbrick"), { recursive: true });
  linkDir(outsideFolder, linkTarget);
  const official = loadOfficial(root, [
    {
      id: OFFICIAL_ID,
      package: OFFICIAL_PACKAGE,
      version: OFFICIAL_VERSION,
      digest,
    },
  ]);
  expect(() =>
    resolveBlock(root, { package: OFFICIAL_PACKAGE }, official),
  ).toThrow("resolves outside its node_modules folder");
});

test("a linked third-party package keeps working and still requires owner approval", async () => {
  const root = workspace();
  const outside = workspace();
  const thirdPartyPkg = "@acme/hello";
  const { folder: outsideFolder } = installPackage(
    outside,
    thirdPartyPkg,
    "acme/hello",
  );
  mkdirSync(join(root, "node_modules", "@acme"), { recursive: true });
  linkDir(outsideFolder, join(root, "node_modules", thirdPartyPkg));
  const official = loadOfficial(root, []);
  const resolved = resolveBlock(root, { package: thirdPartyPkg }, official);
  const block = captureOutsideBlock(
    root,
    { package: thirdPartyPkg },
    resolved,
    official,
  );
  expect(block.shipped).toBe(false);
  expect(await runHello(block, thirdPartyPkg)).toMatchObject({
    ok: false,
    error: { code: "ADMISSION_REQUIRED" },
  });
});

test("a missing official list fails closed and refuses every forge package", () => {
  const root = workspace();
  installPackage(root, OFFICIAL_PACKAGE, OFFICIAL_ID);
  const missing = readOfficialBlocks(
    pathToFileURL(join(root, "does-not-exist.json")),
  );
  expect(missing).toEqual([]);
  expectNameReserved(
    () =>
      captureOutsideBlock(
        root,
        { package: OFFICIAL_PACKAGE },
        undefined,
        missing,
      ),
    ["block id", "package name", "digest"],
  );
});

for (const [label, payload] of [
  ["invalid json", "{not json"],
  ["non-array object", { entries: [] }],
  [
    "entry missing digest",
    [
      {
        id: OFFICIAL_ID,
        package: OFFICIAL_PACKAGE,
        version: OFFICIAL_VERSION,
      },
    ],
  ],
  [
    "entry with extra property",
    [
      {
        id: OFFICIAL_ID,
        package: OFFICIAL_PACKAGE,
        version: OFFICIAL_VERSION,
        digest: "sha256:" + "0".repeat(64),
        shipped: true,
      },
    ],
  ],
  [
    "entry with non-forge id",
    [
      {
        id: "acme/sample",
        package: OFFICIAL_PACKAGE,
        version: OFFICIAL_VERSION,
        digest: "sha256:" + "0".repeat(64),
      },
    ],
  ],
  [
    "entry with malformed digest",
    [
      {
        id: OFFICIAL_ID,
        package: OFFICIAL_PACKAGE,
        version: OFFICIAL_VERSION,
        digest: "sha256:short",
      },
    ],
  ],
] as const) {
  test(`a malformed official list (${label}) fails closed and refuses the package`, () => {
    const root = workspace();
    installPackage(root, OFFICIAL_PACKAGE, OFFICIAL_ID);
    const official = loadOfficial(root, payload);
    expect(official).toEqual([]);
    expectNameReserved(
      () =>
        captureOutsideBlock(
          root,
          { package: OFFICIAL_PACKAGE },
          undefined,
          official,
        ),
      ["block id", "package name", "digest"],
    );
  });
}

test("listOfficialBlocks writes an empty list when packages carry non-forge ids and records matching forge packages", () => {
  const packagesDir = workspace();
  const thirdParty = join(packagesDir, "other");
  cpSync(hello, thirdParty, { recursive: true });
  writeFileSync(
    join(thirdParty, "package.json"),
    JSON.stringify({ name: "@acme/other", version: "0.2.0" }),
  );
  expect(listOfficialBlocks(packagesDir)).toEqual([]);

  const officialDir = join(packagesDir, "sample");
  cpSync(hello, officialDir, { recursive: true });
  const manifestPath = join(officialDir, "forge.block.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
    string,
    unknown
  >;
  manifest.id = OFFICIAL_ID;
  manifest.version = OFFICIAL_VERSION;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  writeFileSync(
    join(officialDir, "package.json"),
    JSON.stringify({ name: OFFICIAL_PACKAGE, version: OFFICIAL_VERSION }),
  );
  const expectedDigest = captureInstalledBlock(
    officialDir,
    blockCapture,
  ).digest;
  expect(listOfficialBlocks(packagesDir)).toEqual([
    {
      id: OFFICIAL_ID,
      package: OFFICIAL_PACKAGE,
      version: OFFICIAL_VERSION,
      digest: expectedDigest,
    },
  ]);
});
