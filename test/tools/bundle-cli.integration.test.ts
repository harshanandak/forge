import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  linuxTunnelLauncher,
  prepareReportSenderCommand,
} from "../../src/adapters/process/report-sender-launch.ts";
import { originalFrame } from "../../src/assembly/bundled-frame.ts";
import { bundleCli } from "../../tools/bundle-cli.ts";
import { runSeparateModules } from "../integration/packed-consumer.ts";

const root = resolve(import.meta.dirname, "../..");
const recorder = `
import { registerHooks } from "node:module";
const loaded = [];
registerHooks({
  load(url, context, next) {
    loaded.push(url);
    return next(url, context);
  },
});
process.on("exit", () => console.error("LOADED " + JSON.stringify(loaded)));
`;

function makePackagedCopy(): string {
  const copy = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-bundle-cli-")),
  );
  try {
    for (const name of ["dist", "templates", "package.json"])
      cpSync(join(root, name), join(copy, name), { recursive: true });
    symlinkSync(
      join(root, "node_modules"),
      join(copy, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    writeFileSync(join(copy, "recorder.mjs"), recorder);
    return copy;
  } catch (error) {
    rmSync(copy, { recursive: true, force: true });
    throw error;
  }
}

async function packaged(body: (copy: string) => Promise<void>): Promise<void> {
  const copy = makePackagedCopy();
  try {
    await body(copy);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

let sharedBundled = "";
let unbundledBin = "";
let bundledBin = "";

beforeAll(async () => {
  sharedBundled = makePackagedCopy();
  const bin = join(sharedBundled, "dist/bin/forge.js");
  unbundledBin = readFileSync(bin, "utf8");
  await bundleCli(join(sharedBundled, "dist"));
  bundledBin = readFileSync(bin, "utf8");
}, 60_000);

afterAll(() => {
  if (sharedBundled) rmSync(sharedBundled, { recursive: true, force: true });
});

function run(
  copy: string,
  command: readonly string[] = [
    join(copy, "dist/bin/forge.js"),
    "--help",
    "--json",
  ],
  cwd = copy,
) {
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required");
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [
      node,
      `--import=${pathToFileURL(join(copy, "recorder.mjs")).href}`,
      ...command,
    ],
    {
      cwd,
      env: { ...process.env, FORGE_DEVICE_ROOT: join(cwd, "device") },
      windowsHide: true,
    },
  );
  const loaded = /^LOADED (.*)$/m.exec(stderr.toString())?.[1] ?? "[]";
  const dist = pathToFileURL(join(copy, "dist/")).href;
  return {
    exitCode,
    stdout: stdout.toString(),
    modules: (JSON.parse(loaded) as string[])
      .filter((url) => url.startsWith(dist))
      .map((url) => url.slice(dist.length)),
  };
}

test("the bundled CLI answers as the separate modules do, from few files", () => {
  const bin = join(sharedBundled, "dist/bin/forge.js");
  try {
    writeFileSync(bin, unbundledBin);
    const separate = run(sharedBundled);
    writeFileSync(bin, bundledBin);
    const bundled = run(sharedBundled);
    expect(bundled.exitCode).toBe(0);
    expect(bundled.stdout).toBe(separate.stdout);
    expect(separate.modules.length).toBeGreaterThan(100);
    expect(bundled.modules.length).toBeLessThan(40);
    expect(
      bundled.modules
        .filter((path) => !path.startsWith("src/assembly/cli-"))
        .sort(),
    ).toEqual([
      "bin/forge.js",
      "src/contract/failure.js",
      "src/registration.js",
      "src/version.js",
    ]);
    runSeparateModules(sharedBundled);
    expect(run(sharedBundled).modules).toEqual(separate.modules);
  } finally {
    writeFileSync(bin, bundledBin);
  }
}, 60_000);

test("the bundled CLI loads block registration from its own module", () => {
  const workdir = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-bundle-cli-check-")),
  );
  try {
    mkdirSync(join(workdir, ".forge"));
    writeFileSync(
      join(workdir, ".forge/config.yaml"),
      "blocks:\n  check:\n    config:\n      commands:\n        probe: node --version\n",
    );
    const check = run(
      sharedBundled,
      [join(sharedBundled, "dist/bin/forge.js"), "check", "list", "--json"],
      workdir,
    );
    expect(check.exitCode).toBe(0);
    expect(JSON.parse(check.stdout)).toMatchObject({
      ok: true,
      op: "check.list",
      result: { commands: ["probe"] },
    });
    expect(check.modules).toContain("src/registration.js");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}, 60_000);

test("an already bundled CLI is not bundled again", async () => {
  const again = bundleCli(join(sharedBundled, "dist"));
  await expect(again).rejects.toThrow("Expected one import");
}, 60_000);

test("source maps name each module once and hold no source text", () => {
  const assembly = join(sharedBundled, "dist/src/assembly");
  const sources = readdirSync(assembly)
    .filter((name) => /^cli-.*\.js$/.test(name))
    .flatMap((name) => {
      const map = JSON.parse(
        readFileSync(join(assembly, `${name}.map`), "utf8"),
      ) as { sources: string[]; sourcesContent?: unknown };
      expect(map.sources).not.toContain("../registration.js");
      expect(map.sourcesContent).toBeUndefined();
      return name === "cli-daemon-client.js" ? [] : map.sources;
    });
  for (const module of [
    "../adapters/node-runtime/isolation.js",
    "../core/runtime/index.js",
  ])
    expect(sources.filter((source) => source === module)).toHaveLength(1);
  for (const shared of ["../contract/failure.js", "../ports/identity-mint.js"])
    expect(sources).not.toContain(shared);
  const readsItsOwnPlace = sources.filter(
    (source) =>
      source.startsWith("../") &&
      readFileSync(join(assembly, source), "utf8").includes("import.meta.url"),
  );
  expect([...new Set(readsItsOwnPlace)].sort()).toEqual([
    "../adapters/config-yaml/yaml.js",
    "../adapters/process/report-sender-launch.js",
    "../adapters/process/windows-native.js",
  ]);
}, 60_000);

test("the report sender is found from its own module and from the bundle", () => {
  const runtime = {
    execPath: Bun.which("node")!,
    versions: { node: "24.15.0" },
  };
  const senders = [
    "adapters/process/report-sender-launch.js",
    "assembly/cli-a.js",
  ]
    .map((path) => pathToFileURL(join(root, "dist/src", path)))
    .map((url) => prepareReportSenderCommand(runtime, url)?.senderModule);
  const sender = realpathSync.native(
    join(root, "dist/bin/forge-report-sender.js"),
  );
  expect(senders).toEqual([sender, sender]);
}, 60_000);

test("Node finds the Linux tunnel launcher from source, compiled modules and the bundle", async () => {
  expect(linuxTunnelLauncher()).toBe(
    join(root, "src/adapters/process/linux-tunnel.ts"),
  );
  await packaged(async (copy) => {
    const src = join(copy, "dist/src");
    const entry = join(src, "adapters/process/report-sender-launch.js");
    const assembly = join(src, "assembly");
    const built = await Bun.build({
      entrypoints: [entry],
      outdir: assembly,
      target: "node",
      format: "esm",
      packages: "external",
      naming: "cli-[name].[ext]",
    });
    expect(built.success).toBe(true);
    const launcher = join(src, "adapters/process/linux-tunnel.js");
    expect(realpathSync.native(launcher)).toBe(launcher);
    for (const file of [entry, join(assembly, "cli-report-sender-launch.js")]) {
      const url = pathToFileURL(file).href;
      const found = run(copy, [
        "--input-type=module",
        "--eval",
        `import { linuxTunnelLauncher } from ${JSON.stringify(url)};
console.log(linuxTunnelLauncher());`,
      ]);
      expect([found.exitCode, found.stdout.trim()]).toEqual([0, launcher]);
    }
  });
}, 60_000);

test("Node copies a store from its own module and from the bundle", async () => {
  await packaged(async (copy) => {
    const assembly = join(copy, "dist/src/assembly");
    const built = await Bun.build({
      entrypoints: [join(assembly, "store-copy.js")],
      outdir: assembly,
      target: "node",
      format: "esm",
      packages: "external",
      naming: "cli-[name].[ext]",
    });
    expect(built.success).toBe(true);
    for (const module of ["store-copy.js", "cli-store-copy.js"]) {
      const store = join(copy, `${module}.sqlite`);
      const read = run(copy, [
        "--input-type=module",
        "--eval",
        `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(store)});
db.exec("CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES (42)");
db.close();
const { readStoreCopy } = await import(${JSON.stringify(
          pathToFileURL(join(assembly, module)).href,
        )});
console.log(await readStoreCopy(${JSON.stringify(store)}, (copy) => Number(copy.get("SELECT value FROM sample").value)));`,
      ]);
      expect([module, read.exitCode, read.stdout.trim()]).toEqual([
        module,
        0,
        "42",
      ]);
      expect(read.modules).toContain(`src/assembly/${module}`);
    }
  });
}, 60_000);

test("the daemon client loads one file besides the version", () => {
  const client = run(sharedBundled, [
    "--input-type=module",
    "--eval",
    `await import(${JSON.stringify(
      pathToFileURL(
        join(sharedBundled, "dist/src/assembly/cli-daemon-client.js"),
      ).href,
    )}).then(({ readDaemonKey }) =>
      readDaemonKey(${JSON.stringify(sharedBundled)}, ${JSON.stringify(
        join(sharedBundled, "absent.key"),
      )}),
    ).then((key) => console.log(key));`,
  ]);
  expect(client.exitCode).toBe(0);
  expect(["absent", "untrusted"]).toContain(client.stdout.trim());
  expect(client.modules.sort()).toEqual([
    "src/assembly/cli-daemon-client.js",
    "src/version.js",
  ]);
  const bundledClient = readFileSync(
    join(sharedBundled, "dist/src/assembly/cli-daemon-client.js"),
    "utf8",
  );
  expect(bundledClient).not.toContain("windowsPrivateFiles");
  expect(bundledClient).not.toContain("privateFileGuard");
  expect(bundledClient).not.toContain("admitPrivateParent");
}, 60_000);

test("a crash position in the bundle leads back to its module and line", () => {
  const module = join(sharedBundled, "dist/src/core/runtime/index.js");
  const lines = readFileSync(module, "utf8").split("\n");
  const thrown = "(bound.error);";
  const line = lines.findIndex((text) => text.endsWith(thrown));
  const assembly = join(sharedBundled, "dist/src/assembly");
  const found = readdirSync(assembly)
    .filter((name) => /^cli-.*\.js$/.test(name))
    .flatMap((name) => {
      const url = pathToFileURL(join(assembly, name)).href;
      return readFileSync(join(assembly, name), "utf8")
        .split("\n")
        .flatMap((text, row) =>
          text.includes(thrown)
            ? [originalFrame(url, row + 1, text.indexOf("throw") + 1)]
            : [],
        );
    });
  expect(found).toContainEqual({
    url: pathToFileURL(module).href,
    line: line + 1,
    column: lines[line]!.indexOf("throw") + 1,
  });
  expect(
    originalFrame(pathToFileURL(join(sharedBundled, "absent.js")).href, 1, 1),
  ).toBeUndefined();
}, 60_000);
