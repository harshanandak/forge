// Run a Bun built-in (`lint` or `fmt`) or fail fast when this Bun build does not have it.
// Usage: bun tools/bun-builtin.ts <lint|fmt> [args...]
// Without the guard, `bun lint` on a Bun that lacks the built-in resolves back to the package.json
// script of the same name and loops forever. Detection reads `bun --help`, which never resolves a
// package script, so the detector cannot recurse.
import { spawnSync } from "node:child_process";
import packageJson from "../package.json" with { type: "json" };
import lintVersion from "./bun-lint-version.json" with { type: "json" };

export function requireLintRuntime(executable: string): void {
  const result = spawnSync(executable, ["--revision"], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (result.status !== 0 || result.stdout.trim() !== lintVersion.revision)
    throw new Error(`INCOMPLETE: Bun lint requires ${lintVersion.revision}`);
}

const BUILTINS = {
  lint: "linter",
  fmt: "formatter",
} as const;

export type BuiltinName = keyof typeof BUILTINS;

export interface Runner {
  has(name: BuiltinName): boolean;
  run(name: BuiltinName, args: readonly string[]): number;
}

export function isBuiltinName(value: string | undefined): value is BuiltinName {
  return value !== undefined && Object.hasOwn(BUILTINS, value);
}

export function missingMessage(name: BuiltinName): string {
  return `bun ${name} needs a Bun build with the built-in ${BUILTINS[name]} (currently canary: bun upgrade --canary)`;
}

/** The command list in `bun --help` indents each command by two spaces. */
export function helpListsBuiltin(help: string, name: BuiltinName): boolean {
  return new RegExp(`^ {2}${name}\\s`, "m").test(help);
}

export interface Versions {
  readonly running: string | undefined;
  readonly pinned: string | undefined;
}

export function pinnedBunVersion(
  packageManager: string | undefined,
): string | undefined {
  return packageManager?.match(/^bun@([^+]+)/)?.[1];
}

export function currentVersions(): Versions {
  return {
    running: process.versions.bun,
    pinned: pinnedBunVersion(packageJson.packageManager),
  };
}

export function fmtVersionMessage(versions: Versions): string {
  if (versions.pinned === undefined)
    return "bun fmt refuses: package.json packageManager does not pin a bun@<version>";
  return `bun fmt must run at the pinned Bun ${versions.pinned} (running ${versions.running ?? "unknown"}); run: bunx bun@${versions.pinned} fmt`;
}

export const bunRunner: Runner = {
  has(name) {
    const help = spawnSync(process.execPath, ["--help"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    return help.status === 0 && helpListsBuiltin(help.stdout, name);
  },
  run(name, args) {
    return (
      spawnSync(process.execPath, [name, ...args], { stdio: "inherit" })
        .status ?? 1
    );
  },
};

export function main(
  argv: readonly string[],
  runner: Runner = bunRunner,
  write: (line: string) => void = (line) => console.error(line),
  versions: Versions = currentVersions(),
): number {
  const [name, ...args] = argv;
  if (!isBuiltinName(name)) {
    write("usage: bun tools/bun-builtin.ts <lint|fmt> [args...]");
    return 2;
  }
  if (name === "fmt" && versions.running !== versions.pinned) {
    write(fmtVersionMessage(versions));
    return 1;
  }
  if (!runner.has(name)) {
    write(missingMessage(name));
    return 1;
  }
  return runner.run(name, args);
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "lint") requireLintRuntime(process.execPath);
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(String(error));
    process.exit(2);
  }
}
