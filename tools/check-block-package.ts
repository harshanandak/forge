import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { blockCapture } from "../src/assembly/capture.ts";
import { initProjectManifest } from "../src/assembly/project-manifest.ts";
import { codeFile, packBlock } from "../src/core/catalog/index.ts";
import type { BlockManifest } from "../src/generated/types.ts";
import { windowsPrivateFiles } from "../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../src/adapters/store-sqlite/private-files.ts";

interface PackageJson {
  readonly name?: string;
  readonly version?: string;
  readonly private?: unknown;
  readonly license?: unknown;
  readonly publishConfig?: unknown;
  readonly repository?: unknown;
  readonly scripts?: Readonly<Record<string, string>>;
}
interface Packed {
  readonly filename: string;
  readonly files: readonly { readonly path: string }[];
}
interface Reply {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}
interface OperationDocs {
  readonly operations?: Readonly<
    Record<string, { readonly examples?: readonly { input: unknown }[] }>
  >;
}

const MANIFEST = "forge.block.json";
const COMMAND_TIMEOUT_MS = 60_000;
const FOREIGN_SCOPE = "@forge/";
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
const PACKAGE_ROOT =
  /^(?:(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+\/)?package\.json$/;
const FREE_REQUIRE = "__forge_free_require__";
const IMPORT_TEXT = "__forge_import_text__";
const IMPORT_CALL = "__forge_import_call__";
const entryScanner = new Bun.Transpiler({
  loader: "js",
  deadCodeElimination: false,
  define: { require: FREE_REQUIRE, [IMPORT_TEXT]: IMPORT_CALL },
});
const packageName = (id: string): string =>
  `@${id}`.replace(/^@(?:forge|southbrick)\//, "@southbrick/forge-block-");
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(path, "utf8")) as T;

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ReturnType<typeof spawnSync> & { stdout: string } {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: COMMAND_TIMEOUT_MS,
  });
  if (result.error) throw result.error;
  return result;
}

function nodeExecutable(): string {
  const node = Bun.which("node");
  if (!node) throw new Error("Node with npm is required on PATH");
  return node;
}

function npm(args: readonly string[], cwd: string): string {
  const node = nodeExecutable();
  const near = process.env.FORGE_AUTHOR_NPM_ROOT ?? dirname(realpathSync(node));
  const cli = [
    join(near, "node_modules/npm/bin/npm-cli.js"),
    join(near, "../lib/node_modules/npm/bin/npm-cli.js"),
  ].find((path) => existsSync(path));
  if (!cli) throw new Error("npm-cli.js was not found next to Node");
  const result = run(
    node,
    [cli, ...args, "--ignore-scripts", "--offline", "--no-audit"],
    cwd,
    process.env,
  );
  if (result.status !== 0)
    throw new Error(`npm ${args[0]} failed: ${String(result.stderr)}`);
  return result.stdout;
}

function pack(folder: string, args: readonly string[]): Packed {
  const [packed] = Object.values(
    JSON.parse(npm(["pack", "--json", ...args], folder)) as Packed[],
  );
  if (!packed) throw new Error("npm pack gave no package");
  return packed;
}

function importProblems(
  entry: string,
  source: string,
  ownProcess: boolean,
): string[] {
  const marked = entryScanner
    .transformSync(source)
    .replace(/(?<![\w$.])import\b(?=\s*\()/g, IMPORT_TEXT);
  const code = entryScanner.transformSync(marked);
  const named = entryScanner.scan(source).imports.map(({ path }) => path);
  const loaded = [
    ...code.matchAll(
      new RegExp(
        `(?:${FREE_REQUIRE}|${IMPORT_CALL})\\s*(?:\\(\\s*["'\`]([^"'\`]*))?`,
        "g",
      ),
    ),
  ].map(([, path]) => path ?? "a computed name");
  return [...new Set([...named, ...loaded])]
    .filter((path) => !(ownProcess && isBuiltin(path)))
    .map(
      (path) =>
        `${entry} imports ${path}; an installed block runs as one file, so bundle it into ${entry}`,
    );
}

export function blockPackageProblems(folder: string): string[] {
  let manifest: BlockManifest;
  let named: string[];
  try {
    const { packed } = packBlock(folder, blockCapture);
    manifest = readJson(join(folder, MANIFEST));
    named = [MANIFEST, codeFile(manifest), ...Object.keys(packed.files)].map(
      (name) => posix.normalize(name),
    );
  } catch (error) {
    return [messageOf(error)];
  }
  if (!existsSync(join(folder, "package.json")))
    return [
      `package.json is missing; add one like ${JSON.stringify({
        name: packageName(manifest.id),
        version: manifest.version,
        private: true,
        files: named,
      })}`,
    ];
  const pkg = readJson<PackageJson>(join(folder, "package.json"));
  const problems = importProblems(
    codeFile(manifest),
    readFileSync(join(folder, codeFile(manifest)), "utf8"),
    manifest.external !== undefined,
  );
  const expectedName = packageName(manifest.id);
  const name = typeof pkg.name === "string" ? pkg.name : undefined;
  if (name?.startsWith(FOREIGN_SCOPE))
    problems.push(
      `package.json has the name ${name}, but another company owns ${FOREIGN_SCOPE} on npm; use ${expectedName}`,
    );
  if (pkg.version !== manifest.version)
    problems.push(
      `package.json has version ${pkg.version} but ${MANIFEST} has ${manifest.version}`,
    );
  if (Object.hasOwn(pkg, "private")) {
    if (pkg.private !== true) problems.push(PRIVATE_REFUSAL);
  } else {
    problems.push(...publishableProblems(pkg, manifest, expectedName, name));
  }
  let files: Set<string>;
  try {
    files = new Set(pack(folder, ["--dry-run"]).files.map(({ path }) => path));
  } catch (error) {
    return [...problems, messageOf(error)];
  }
  for (const name of named)
    if (!files.has(name))
      problems.push(
        `${name} is named by ${MANIFEST} but is not in the package; list it in "files"`,
      );
  for (const file of files) {
    if (!PACKAGE_ROOT.test(file)) continue;
    const { scripts } = readJson<PackageJson>(join(folder, file));
    for (const script of INSTALL_SCRIPTS)
      if (scripts?.[script] !== undefined)
        problems.push(`${file} has the install script ${script}; remove it`);
    if (files.has(posix.join(posix.dirname(file), "binding.gyp")))
      problems.push(`${file} has a binding.gyp, which npm builds on install`);
  }
  return problems;
}

const PRIVATE_REFUSAL =
  'package.json must set "private": true, or remove "private" and declare name, publishConfig, license and repository to make it publishable';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isRelativeDirectory = (value: unknown): boolean =>
  nonEmpty(value) &&
  value === value.trim() &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  !value
    .split("/")
    .some((part) => part === "" || part === "." || part === "..");

function publishableProblems(
  pkg: PackageJson,
  manifest: BlockManifest,
  expectedName: string,
  name: string | undefined,
): string[] {
  const problems: string[] = [];
  if (!name?.startsWith(FOREIGN_SCOPE) && name !== expectedName)
    problems.push(
      `package.json must use the name ${expectedName} for block ${manifest.id}; change "name" to "${expectedName}"`,
    );
  const publishConfig = isRecord(pkg.publishConfig)
    ? pkg.publishConfig
    : undefined;
  if (publishConfig?.access !== "public" || publishConfig.provenance !== true)
    problems.push(
      'package.json must set "publishConfig": {"access": "public", "provenance": true} to be publishable',
    );
  if (!nonEmpty(pkg.license))
    problems.push(
      'package.json must set a non-empty "license" (such as "MIT") to be publishable',
    );
  const repository = isRecord(pkg.repository) ? pkg.repository : undefined;
  if (
    !repository ||
    !nonEmpty(repository.type) ||
    !nonEmpty(repository.url) ||
    !isRelativeDirectory(repository.directory)
  )
    problems.push(
      'package.json must set "repository" with non-empty "type", "url", and a relative "directory" folder to be publishable',
    );
  return problems;
}

export interface InstalledBlock {
  readonly installed: string;
  readonly digest: string;
  readonly result: unknown;
  readonly forge: (...args: string[]) => Reply;
}

function exampleOf(folder: string, manifest: BlockManifest): [string, unknown] {
  const docs = readJson<OperationDocs>(join(folder, manifest.docs));
  const [first] = Object.entries(manifest.operations)
    .sort(([, a], [, b]) => a.effects.length - b.effects.length)
    .flatMap(([op]) =>
      (docs.operations?.[op]?.examples ?? []).map(
        ({ input }): [string, unknown] => [op, input],
      ),
    );
  if (!first)
    throw new Error(
      `${manifest.docs} has no example; add one to an operation that runs in a new project with an identity and nothing else`,
    );
  return first;
}

export function runBlockPackage(
  folder: string,
  forgeBin: string,
  inspect: (block: InstalledBlock) => void = () => undefined,
  setup?: (project: string, env: NodeJS.ProcessEnv, digest: string) => void,
): void {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-block-package-")),
  );
  try {
    const project = join(work, "project");
    const device = join(work, "device");
    mkdirSync(project);
    mkdirSync(device, { mode: 0o700 });
    if (process.platform === "win32")
      privateFileGuard(windowsPrivateFiles(), {
        requireOwner: "device",
      }).directory(device, true);
    writeFileSync(
      join(device, "owner.json"),
      JSON.stringify({ unattended: ["block.admit", "config.grant"] }),
      { mode: 0o600 },
    );
    const tarball = join(
      work,
      pack(folder, ["--pack-destination", work]).filename,
    );
    writeFileSync(join(project, "package.json"), '{"private":true}');
    initProjectManifest(project);
    npm(["install", tarball, "--cache", join(work, "npm")], project);
    const { name } = readJson<{ name: string }>(join(folder, "package.json"));
    const installed = join(project, "node_modules", name);
    const manifest = readJson<BlockManifest>(join(installed, MANIFEST));
    const env = Object.fromEntries(
      ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"].flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key]]],
      ),
    ) as NodeJS.ProcessEnv;
    Object.assign(env, {
      HOME: work,
      USERPROFILE: work,
      FORGE_DEVICE_ROOT: device,
      FORGE_DAEMON: "0",
    });
    const node = nodeExecutable();
    const forge = (...args: string[]): Reply => {
      const { stdout, stderr } = run(
        node,
        [forgeBin, ...args, "--json"],
        project,
        env,
      );
      try {
        return JSON.parse(stdout) as Reply;
      } catch {
        throw new Error(`forge ${args.join(" ")}: ${stdout}${String(stderr)}`);
      }
    };
    const must = (...args: string[]): unknown => {
      const reply = forge(...args);
      if (!reply.ok)
        throw new Error(
          `forge ${args.join(" ")} failed: ${reply.error?.code} ${reply.error?.message}`,
        );
      return reply.result;
    };
    const { digest } = must("block", "check", name) as { digest: string };
    must("block", "add", name);
    must("block", "admit", digest);
    const effects = [
      ...new Set(
        Object.values(manifest.operations).flatMap((op) => op.effects),
      ),
    ];
    if (setup) setup(project, env, digest);
    else
      must("config", "grant", "--input", JSON.stringify({ digest, effects }));
    const [op, input] = exampleOf(installed, manifest);
    const result = must(...op.split("."), "--input", JSON.stringify(input));
    inspect({ installed, digest, result, forge });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function withoutPaths(text: string, block: string): string {
  const labels: readonly (readonly [string, string])[] = [
    [block, "[block]"],
    [resolve(import.meta.dirname, ".."), "[forge]"],
    [tmpdir(), "[temporary folder]"],
    [homedir(), "[home]"],
  ];
  const spellings = labels.flatMap(([path, label]) =>
    [path, existsSync(path) ? realpathSync.native(path) : path].flatMap(
      (root) =>
        [
          JSON.stringify(root).slice(1, -1),
          root,
          root.replaceAll("\\", "/"),
          encodeURI(root.replaceAll("\\", "/")),
        ].map((spelling) => ({ spelling, label })),
    ),
  );
  return spellings
    .toSorted((a, b) => b.spelling.length - a.spelling.length)
    .reduce(
      (safe, { spelling, label }) =>
        safe.replace(new RegExp(RegExp.escape(spelling), "gi"), () => label),
      text,
    );
}

if (import.meta.main) {
  const [folder] = process.argv.slice(2);
  try {
    if (!folder)
      throw new Error("Usage: bun tools/check-block-package.ts <block folder>");
    const root = realpathSync.native(resolve(folder));
    const problems = blockPackageProblems(root);
    if (problems.length > 0) throw new Error(problems.join("\n"));
    runBlockPackage(root, resolve(import.meta.dirname, "../dist/bin/forge.js"));
    console.log(`${basename(root)} works as an installed package`);
  } catch (error) {
    console.error(withoutPaths(messageOf(error), resolve(folder ?? ".")));
    process.exitCode = 1;
  }
}
