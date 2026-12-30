import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "@southbrick/forge";
export interface BuildIdentity {
  readonly version: string;
  readonly commit: string | null;
  readonly dirty: boolean;
}

// Source runs from <root>/src, the built package from <root>/dist/src.
function readPackage(): { version: string; root: URL; node: string } {
  for (const relative of ["../package.json", "../../package.json"]) {
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(new URL(relative, import.meta.url), "utf8"),
      );
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "name" in parsed &&
        parsed.name === PACKAGE_NAME &&
        "version" in parsed &&
        typeof parsed.version === "string" &&
        "engines" in parsed &&
        parsed.engines !== null &&
        typeof parsed.engines === "object" &&
        "node" in parsed.engines &&
        typeof parsed.engines.node === "string"
      ) {
        return {
          version: parsed.version,
          node: parsed.engines.node,
          root: new URL(".", new URL(relative, import.meta.url)),
        };
      }
    } catch {
      // not at this depth; try the next candidate
    }
  }
  throw new Error(
    `${PACKAGE_NAME} package.json not found next to ${import.meta.url}`,
  );
}

const pkg = readPackage();
const range = /^\^(\d+)\.(\d+)\.(\d+) \|\| >=(\d+)$/.exec(pkg.node);
if (!range) throw new Error("Unexpected Node engine range");
const [, line, minor, patch, next] = range.map(Number);
export const nodeRemedy: string = `Install Node ${line}.${minor} or later in ${line}.x, or Node ${next} or newer.`;

export function supportsNode(value: string): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!parts) return false;
  const major = Number(parts[1]);
  const feature = Number(parts[2]);
  return (
    major >= next! ||
    (major === line &&
      (feature > minor! || (feature === minor && Number(parts[3]) >= patch!)))
  );
}

export const version: string = pkg.version;
export const packageRoot: URL = pkg.root;

function readBuild(): BuildIdentity {
  try {
    const value: unknown = JSON.parse(
      readFileSync(new URL("../build.json", import.meta.url), "utf8"),
    );
    if (
      typeof value === "object" &&
      value !== null &&
      "version" in value &&
      typeof value.version === "string" &&
      "commit" in value &&
      typeof value.commit === "string" &&
      /^(?:[a-f0-9]{40}|unknown)$/.test(value.commit) &&
      "dirty" in value &&
      typeof value.dirty === "boolean"
    )
      return {
        version: value.version,
        commit: value.commit,
        dirty: value.dirty,
      };
  } catch {
    // Source execution and older artifacts have no recorded build identity.
  }
  return { version, commit: null, dirty: false };
}
export const buildIdentity: BuildIdentity = readBuild();

export function buildModified(): bigint {
  try {
    return statSync(fileURLToPath(import.meta.url), { bigint: true }).mtimeNs;
  } catch {
    return 0n;
  }
}
