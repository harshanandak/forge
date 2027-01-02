import { existsSync, globSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { nodeFileCapture } from "../adapters/node-runtime/capture.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  isOfficialBlockId,
  type OfficialBlock,
  PACKAGE_NAME,
  reservedPublisherRefusal,
} from "../contract/naming.ts";
import {
  captureBlock,
  captureInstalledBlock,
  capturePackedBlock,
  type CaptureLimits,
  type CapturedBlock,
  type FileCapturePort,
  type PackedBlock,
} from "../core/catalog/index.ts";
import type {
  BlockManifest,
  BlockSource,
  ForgeError,
} from "../generated/types.ts";
import { refuse } from "../core/trust/index.ts";
import { validateDigest, validateSemVer } from "../generated/validators.ts";
import { fileURLToPath } from "node:url";
import { firstPartyBlocks } from "./first-party.ts";

const shown = (s: string) =>
  JSON.stringify(s.length > 200 ? s.slice(0, 200) + "..." : s).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** The plan's authoring filename is mapped at capture, before any code is loaded. */
export const blockCapture: FileCapturePort = {
  open(root, shipped, shownAs) {
    const handle = nodeFileCapture.open(root, shipped, shownAs);
    const manifestPath = existsSync(join(root, "forge.block.json"))
      ? "forge.block.json"
      : "block.json";
    return {
      ownership: "borrowed",
      value: {
        manifestPath,
        read(name, budget) {
          return handle.value.read(
            name === "block.json" ? manifestPath : name,
            budget,
          );
        },
      },
    };
  },
};

export function projectCapture(project: string): FileCapturePort {
  return {
    open(folder, shipped) {
      const inside = [project, realpathSync(project)]
        .map((root) => relative(root, folder))
        .find((path) => !isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path));
      return blockCapture.open(
        folder,
        shipped,
        inside === undefined ? basename(folder) : inside || ".",
      );
    },
  };
}

export function shippedOperationDeclarations(): [
  string,
  BlockManifest["operations"][string],
][] {
  const root = new URL("../blocks/", import.meta.url);
  return globSync("*/forge.block.json", { cwd: fileURLToPath(root) }).flatMap(
    (path) => {
      const manifest = JSON.parse(
        readFileSync(new URL(path, root), "utf8"),
      ) as BlockManifest;
      return Object.entries(manifest.operations);
    },
  );
}

export function readCheckedDigests(file: URL): ReadonlySet<string> {
  try {
    const digests: unknown = JSON.parse(readFileSync(file, "utf8"));
    return new Set(Array.isArray(digests) ? (digests as string[]) : []);
  } catch {
    return new Set();
  }
}

let buildChecked: ReadonlySet<string> | undefined;
export function buildCheckedBlocks(): ReadonlySet<string> {
  return (buildChecked ??= readCheckedDigests(
    new URL("../blocks/checked.json", import.meta.url),
  ));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePackedBlock(value: unknown): PackedBlock | undefined {
  if (!isPlainRecord(value)) return undefined;
  const { digest, files } = value;
  if (typeof digest !== "string" || !isPlainRecord(files)) return undefined;
  const clean = Object.create(null) as Record<string, string>;
  for (const [name, content] of Object.entries(files)) {
    if (typeof content !== "string") return undefined;
    clean[name] = content;
  }
  return { digest, files: clean };
}

export function readPackedBlocks(file: URL): ReadonlyMap<string, PackedBlock> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      !isPlainRecord(parsed) ||
      parsed.schemaVersion !== 1 ||
      !isPlainRecord(parsed.blocks)
    )
      return new Map();
    const blocksDir = dirname(fileURLToPath(file));
    const result = new Map<string, PackedBlock>();
    for (const [name, value] of Object.entries(parsed.blocks)) {
      if (
        name.length === 0 ||
        name === "." ||
        name === ".." ||
        /[\\/]/.test(name)
      )
        return new Map();
      const packed = parsePackedBlock(value);
      if (packed === undefined) return new Map();
      result.set(resolve(blocksDir, name), packed);
    }
    return result;
  } catch {
    return new Map();
  }
}

let packedShipped: ReadonlyMap<string, PackedBlock> | undefined;
export function packedShippedBlocks(): ReadonlyMap<string, PackedBlock> {
  return (packedShipped ??= readPackedBlocks(
    new URL("../blocks/packed.json", import.meta.url),
  ));
}

export function captureShippedBlock(
  folder: string,
  capture: FileCapturePort = blockCapture,
  limits?: CaptureLimits,
  packed?: ReadonlyMap<string, PackedBlock>,
  checked?: ReadonlySet<string>,
): CapturedBlock {
  const buildChecked = checked ?? buildCheckedBlocks();
  const entry = (packed ?? packedShippedBlocks()).get(resolve(folder));
  if (entry !== undefined) {
    const captured = capturePackedBlock(
      folder,
      entry,
      capture,
      limits,
      buildChecked,
    );
    if (captured !== undefined) return captured;
  }
  return captureBlock(folder, capture, limits, true, buildChecked);
}

const OFFICIAL_KEYS = ["id", "package", "version", "digest"];

function parseOfficialBlock(value: unknown): OfficialBlock | undefined {
  if (!isPlainRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (
    keys.length !== OFFICIAL_KEYS.length ||
    !OFFICIAL_KEYS.every((k) => Object.hasOwn(value, k))
  )
    return undefined;
  const { id, package: pkg, version, digest } = value;
  if (
    typeof id !== "string" ||
    !isOfficialBlockId(id) ||
    typeof pkg !== "string" ||
    !isPackageName(pkg) ||
    typeof version !== "string" ||
    !validateSemVer(version).ok ||
    typeof digest !== "string" ||
    !validateDigest(digest).ok
  )
    return undefined;
  return { id, package: pkg, version, digest };
}

export function readOfficialBlocks(file: URL): readonly OfficialBlock[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    const entries = parsed.map(parseOfficialBlock);
    return entries.every((entry): entry is OfficialBlock => entry !== undefined)
      ? entries
      : [];
  } catch {
    return [];
  }
}

let officialList: readonly OfficialBlock[] | undefined;
export function officialBlocks(): readonly OfficialBlock[] {
  return (officialList ??= readOfficialBlocks(
    new URL("../blocks/official.json", import.meta.url),
  ));
}

function assertInsideDirectory(
  candidate: string,
  directory: string,
  name: string,
): void {
  const realDir = realpathSync.native(directory);
  const realCandidate = realpathSync.native(candidate);
  const from = relative(realDir, realCandidate);
  if (from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from))
    refuse(
      "INPUT_INVALID",
      `Package ${shown(name)} resolves outside its node_modules folder`,
    );
}

export function resolveConfiguredBlock(
  root: string,
  source: BlockSource,
  official?: readonly OfficialBlock[],
): string {
  if (!("path" in source)) return resolveBlock(root, source, official);
  const realRoot = realpathSync.native(root);
  const path = resolve(root, source.path);
  let folder: string;
  try {
    folder = realpathSync.native(path);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return path;
    throw error;
  }
  // node:path.relative compares case-insensitively on Windows.
  const from = relative(realRoot, folder);
  if (from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from))
    refuse(
      "INPUT_INVALID",
      `Block source ${shown(source.path)} resolves outside the project`,
    );
  return folder;
}

export function captureOutsideBlock(
  root: string,
  source: BlockSource,
  folder?: string,
  official: readonly OfficialBlock[] = officialBlocks(),
): CapturedBlock {
  const target = folder ?? resolveConfiguredBlock(root, source, official);
  let error: ForgeError | undefined;
  const captured = captureInstalledBlock(
    target,
    projectCapture(root),
    undefined,
    (manifest, digest) => {
      error = reservedPublisherRefusal(manifest.id, source, {
        digest,
        list: official,
      });
      return (
        error === undefined &&
        "package" in source &&
        isOfficialBlockId(manifest.id)
      );
    },
  );
  if (error) throw new ForgeFailure(error);
  return captured;
}

export function refusedDigest(
  root: string,
  unavailable: readonly {
    readonly source: BlockSource;
    readonly error: ForgeError;
  }[],
  digest: string,
): ForgeError | undefined {
  return unavailable.find(({ source, error }) => {
    if (error.code !== "NAME_RESERVED") return false;
    try {
      const folder = resolveConfiguredBlock(root, source);
      return captureInstalledBlock(folder, blockCapture).digest === digest;
    } catch {
      return false;
    }
  })?.error;
}

export function blockSourceMissing(root: string, source: BlockSource): boolean {
  try {
    return !existsSync(resolveConfiguredBlock(root, source));
  } catch (error) {
    return (
      error instanceof ForgeFailure && error.error.code === "PROVIDER_MISSING"
    );
  }
}

const packageName = new RegExp(PACKAGE_NAME);
export const isPackageName = (name: string): boolean => packageName.test(name);

export function resolveBlock(
  root: string,
  source: BlockSource,
  official: readonly OfficialBlock[] = officialBlocks(),
): string {
  if ("path" in source) return resolve(root, source.path);
  if ("package" in source) {
    if (!isPackageName(source.package))
      refuse(
        "INPUT_INVALID",
        /[\\/]/.test(source.package)
          ? `${shown(source.package)} is not a package name. For a local block folder, write ${shown("./" + source.package.replaceAll("\\", "/"))}`
          : "Expected an installed package name",
      );
    const require = createRequire(join(root, "package.json"));
    // Search Node's installed-package roots without requesting an exported subpath
    // or loading the package's entry point. Scoped packages use the same roots.
    for (const directory of require.resolve.paths(source.package) ?? []) {
      const candidate = join(directory, source.package);
      if (existsSync(candidate)) {
        if (official.some((entry) => entry.package === source.package))
          assertInsideDirectory(candidate, directory, source.package);
        return candidate;
      }
    }
    refuse(
      "PROVIDER_MISSING",
      `Package ${shown(source.package)} is not installed; install it or repair the block source`,
    );
  }
  const builtin = firstPartyBlocks[source.builtin];
  if (builtin) return fileURLToPath(builtin);
  refuse(
    "PROVIDER_MISSING",
    `Built-in block ${shown(source.builtin)} is not registered`,
  );
}
export function sourceFor(spec: string): BlockSource {
  return spec.startsWith(".") || /^[A-Za-z]:[\\/]|^\//.test(spec)
    ? { path: spec }
    : { package: spec };
}
