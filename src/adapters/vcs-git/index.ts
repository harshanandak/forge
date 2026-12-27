import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { inflateSync } from "node:zlib";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep,
  win32,
} from "node:path";
import type { Unavailable } from "../../generated/types.ts";
import type { ProcessPort, ProcessResult } from "../../ports/process.ts";
import type { VcsPort, WorkingTreeStatus } from "../../ports/vcs.ts";
import {
  fastCurrentBranch,
  fastDefaultBranch,
  fastRevision,
  type FastRefStore,
  type RefLocation,
} from "./fast-head.ts";
import { isPlainNonBareConfig, plainOriginUrl } from "./origin-config.ts";

export type GitErrorCode =
  "GIT_UNAVAILABLE" | "GIT_FAILED" | "GIT_OUTPUT_LIMIT";

/** A git command that a read operation could not answer (the Unavailable-returning ones report it as a value instead). */
export class GitCommandError extends Error {
  readonly code: GitErrorCode;
  readonly exitCode: number | null;

  constructor(code: GitErrorCode, message: string, exitCode: number | null) {
    super(message);
    this.name = "GitCommandError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface VcsAdapterOptions {
  readonly process: ProcessPort;
  /** The environment git runs in; location variables (GIT_DIR and friends) are removed from it. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

/**
 * Variables that point git somewhere other than the directory we ask about. They leak in when Forge
 * itself runs inside a git hook or a test of git, and they silently redirect every command.
 */
export const GIT_LOCATION_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

function gitEnvironment(
  base: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (!GIT_LOCATION_VARIABLES.has(name.toUpperCase())) env[name] = value;
  }
  // Reads never write: status must not refresh the index. Messages are parsed, so keep them in English.
  env["GIT_OPTIONAL_LOCKS"] = "0";
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["LC_ALL"] = "C";
  return env;
}

function unavailable(reason: string, remedy: string): Unavailable {
  return { kind: "unavailable", reason, remedy };
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] ?? "";
}

function describeFailure(result: ProcessResult): Unavailable {
  if (result.timedOut) {
    return unavailable(
      "git did not finish in time",
      "Retry, or check that the repository is on a responsive disk.",
    );
  }
  const message = firstLine(result.stderr);
  if (/not a git repository/i.test(message)) {
    return unavailable(
      "this folder is not inside a git repository",
      "Run from inside a repository, or create one with git init.",
    );
  }
  if (/dubious ownership/i.test(message)) {
    return unavailable(
      `git refuses this repository: ${message}`,
      "Mark the folder safe with git config --global --add safe.directory <path>.",
    );
  }
  return unavailable(
    message === "" ? `git exited with ${result.exitCode}` : message,
    "Run the same git command by hand to see the full error.",
  );
}

/** The nearest `.git` entry at or above `dir`: a folder in a main checkout, a file in a linked worktree. */
function nearestGitEntry(
  dir: string,
): { root: string; kind: "folder" | "file" } | undefined {
  for (let current = resolvePath(dir); ;) {
    try {
      return {
        root: current,
        kind: statSync(join(current, ".git")).isDirectory() ? "folder" : "file",
      };
    } catch {
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/** The nearest checkout root at or above `dir`, found by its `.git` entry; undefined outside git. */
export function nearestCheckoutRoot(dir: string): string | undefined {
  return nearestGitEntry(dir)?.root;
}

const metadataEntry = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false });

const GIT_POINTER_LIMIT_BYTES = 4096;

export function checkoutLayout(dir: string): string {
  const entry = nearestGitEntry(dir);
  if (entry === undefined) return "";
  const pointer = join(entry.root, ".git");
  const marker = metadataEntry(pointer);
  if (!marker?.isFile() || marker.size > GIT_POINTER_LIMIT_BYTES)
    return `${entry.root}\0${entry.kind}`;
  try {
    return `${entry.root}\0${readFileSync(pointer, "utf8")}`;
  } catch {
    return entry.root;
  }
}

function metadataPath(base: string, text: string | undefined): string {
  const path = text?.replace(/\r?\n$/, "");
  if (
    !path ||
    /[\r\n]/.test(path) ||
    path.includes("\0") ||
    (process.platform === "win32" &&
      win32.parse(path).root &&
      !/^(?:[a-z]:[/\\]|[/\\]{2})/i.test(path))
  )
    throw new Error("Invalid Git metadata path");
  return resolvePath(base, path);
}

function canonicalStorePath(path: string): string {
  const parent = dirname(path);
  return parent === path || metadataEntry(path)
    ? realpathSync.native(path)
    : join(canonicalStorePath(parent), basename(path));
}

export const sameStorePath: (a: string, b: string) => boolean = (a, b) =>
  canonicalStorePath(a) === canonicalStorePath(b);

function canonicalGitDirectory(path: string): string {
  if (!metadataEntry(path)?.isDirectory())
    throw new Error("Unverified Git directory");
  return realpathSync.native(path);
}

type ReadGitMetadata = (root: string, name: string) => string | undefined;

const repositoryDir = (dir: string) =>
  metadataEntry(join(dir, "HEAD"))?.isFile() &&
  metadataEntry(join(dir, "objects"))?.isDirectory() &&
  metadataEntry(join(dir, "refs"))?.isDirectory();

function worktreeSetting(
  admin: string,
  read: ReadGitMetadata,
): string | undefined {
  const settings = new Map<string, string>();
  const accounts = "forge/accounts.gitconfig";
  const accountsIncludeSection =
    /(?:^|\r?\n)[ \t]*\[include\][ \t]*\r?\n[ \t]*path = "forge\/accounts\.gitconfig"[ \t]*(?:\r?\n[ \t]*(?:[;#][^\r\n]*)?)*(?=\r?\n[ \t]*\[|(?![\s\S]))/;
  const files = ["config", "config.worktree"];
  for (const file of files) {
    let core = false;
    const config = read(admin, file) ?? "";
    if (/\\\r?\n/.test(config) || (file === accounts && !config))
      throw new Error("Unverified Git config file");
    const ownSettings =
      file === "config" ? config.replace(accountsIncludeSection, "\n") : config;
    if (ownSettings !== config) files.push(accounts);
    for (const row of ownSettings.split(/\r?\n/)) {
      let line = row.trim();
      if (/[\r\u2028\u2029]/.test(line) && (line.startsWith("[") || core))
        throw new Error("Unverified Git config section");
      if (line.startsWith("[")) {
        const header =
          /^\[([a-z][\w.-]*)(\s+"(?:[^"\\]|\\.)*")?\s*\]\s*(.*)$/i.exec(line);
        if (!header || /^include(?:if)?(?:\.|$)/i.test(header[1]!))
          throw new Error("Unverified Git config section");
        core = header[1]!.toLowerCase() === "core" && !header[2];
        line = header[3]!;
      }
      const setting =
        core && /^(bare|worktree)(?=[\s=;#]|$)\s*(.*)$/i.exec(line);
      if (!setting) continue;
      const key = setting[1]!.toLowerCase();
      const raw = setting[2]!;
      const value =
        raw.startsWith("=") &&
        /^(?:"((?:[^"\\]|\\["\\ntb])*)"\s*|((?:[^"\\;#]|\\["\\ntb])*))(?:[;#].*)?$/.exec(
          raw.slice(1).trimStart(),
        );
      if (!value || file !== "config" || settings.has(key))
        throw new Error("Unverified Git config value");
      const decoded = (value[1] ?? value[2]!.trimEnd()).replace(
        /\\(["\\ntb])/g,
        (_, escape: string) =>
          (({ n: "\n", t: "\t", b: "\b" }) as Record<string, string>)[escape] ??
          escape,
      );
      settings.set(key, decoded);
    }
  }
  if (
    !repositoryDir(admin) ||
    !/^(false|off|no|0)$/i.test(settings.get("bare") ?? "")
  )
    throw new Error("Unverified Git repository");
  return settings.get("worktree");
}

function requirePrimary(admin: string, read: ReadGitMetadata): void {
  if (worktreeSetting(admin, read) !== undefined)
    throw new Error("Redirected primary Git checkout");
}

function submoduleDirectory(
  checkout: string,
  admin: string,
  readMetadata: ReadGitMetadata,
): boolean {
  const parent = dirname(checkout);
  if (
    parent === checkout ||
    !repositoryDir(admin) ||
    metadataEntry(join(admin, "gitdir"))
  )
    return false;
  const { gitDir } = gitAuthorityLayout(parent, readMetadata);
  if (gitDir === undefined) return false;
  const inside = relative(join(gitDir, "modules"), admin);
  return (
    inside !== "" &&
    inside !== ".." &&
    !inside.startsWith(".." + sep) &&
    !isAbsolute(inside) &&
    realpathSync.native(
      metadataPath(admin, worktreeSetting(admin, readMetadata)),
    ) === checkout
  );
}

export function gitAuthorityLayout(
  dir: string,
  readMetadata: ReadGitMetadata,
): { checkout: string; shared: string; store: string; gitDir?: string } {
  const own = resolvePath(dir);
  const target = realpathSync.native(own);
  for (let checkout = target; ; checkout = dirname(checkout)) {
    const local = { checkout, shared: checkout, store: own };
    const dotGit = join(checkout, ".git");
    const marker = metadataEntry(dotGit);
    if (marker?.isDirectory() && !metadataEntry(join(dotGit, "commondir"))) {
      requirePrimary(dotGit, readMetadata);
      return { ...local, gitDir: dotGit };
    }
    if (marker !== undefined) {
      const pointer = marker.isFile() && readMetadata(checkout, ".git");
      if (!pointer || !pointer.startsWith("gitdir: "))
        throw new Error("Invalid Git worktree pointer");
      const admin = canonicalGitDirectory(
        metadataPath(checkout, pointer.slice("gitdir: ".length)),
      );
      const common = readMetadata(admin, "commondir");
      if (
        common === undefined &&
        submoduleDirectory(checkout, admin, readMetadata)
      )
        return { ...local, gitDir: admin };
      const shared = canonicalGitDirectory(metadataPath(admin, common));
      const backlink = metadataPath(admin, readMetadata(admin, "gitdir"));
      if (
        basename(shared) !== ".git" ||
        dirname(admin) !== join(shared, "worktrees") ||
        metadataEntry(join(shared, "commondir")) !== undefined ||
        !metadataEntry(backlink)?.isFile() ||
        realpathSync.native(backlink) !== dotGit
      )
        throw new Error("Inconsistent Git worktree metadata");
      const main = dirname(shared);
      requirePrimary(shared, readMetadata);
      let store = main;
      for (const part of relative(checkout, target)
        .split(sep)
        .filter(Boolean)) {
        store = join(store, part);
        const entry = metadataEntry(store);
        if (
          entry &&
          (!entry.isDirectory() ||
            metadataEntry(join(store, ".git")) ||
            repositoryDir(store))
        )
          throw new Error("Projected store leaves the shared Git checkout");
      }
      return {
        checkout,
        shared: main,
        store,
        gitDir: admin,
      };
    }
    if (repositoryDir(checkout)) throw new Error("Git checkout required");
    if (dirname(checkout) === checkout)
      return { checkout: target, shared: target, store: own };
  }
}

/**
 * The folder matching `dir` in the repository's main working tree, read from git's shared
 * directory (`--git-common-dir`), so every linked worktree of one repository resolves to the same
 * place. `dir` itself outside a linked worktree (no git is started then; a submodule, whose git
 * directory equals its shared one, counts as outside too) or when git cannot answer.
 * A shared directory not named `.git` (a bare or separated repository) is used as the main tree.
 */
export async function mainCheckoutPath(
  dir: string,
  options: VcsAdapterOptions,
): Promise<string> {
  const own = resolvePath(dir);
  const target = canonicalDir(own);
  if (nearestGitEntry(target ?? own)?.kind !== "file") return own;
  const env = gitEnvironment(options.env);
  const plain = plainNonBareRepo(own, env);
  if (plain !== undefined) {
    if (plain.gitDir === plain.commonDir) return own;
    const target = canonicalDir(own);
    if (target !== undefined) {
      const main =
        basename(plain.commonDir) === ".git"
          ? dirname(plain.commonDir)
          : plain.commonDir;
      return resolvePath(main, relative(plain.top, target));
    }
  }
  const found = options.process.resolve("git", env);
  if (found.kind === "unavailable") return own;
  try {
    const result = await options.process.run(
      found,
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
      ],
      {
        cwd: own,
        env,
        timeoutMs: options.timeoutMs,
        maxOutputBytes: options.maxOutputBytes,
      },
    );
    const [top, gitDir, common] = result.stdout.trim().split(/\r?\n/);
    if (result.exitCode !== 0 || result.truncated || !top || !gitDir || !common)
      return own;
    const shared = resolvePath(common);
    // A submodule's `.git` is a file as well, but its git directory is its own shared one: not a linked worktree.
    if (resolvePath(gitDir) === shared) return own;
    const main = basename(shared) === ".git" ? dirname(shared) : shared;
    // git reports the real path; compare like with like so a symlinked or short-named path maps too.
    const inside = relative(resolvePath(top), realpathSync.native(own));
    return resolvePath(main, inside);
  } catch (error) {
    if (error instanceof Error && error.name === "ProcessSpawnError")
      return own;
    throw error;
  }
}

/** The nearest checkout's shared root, or undefined outside git. Reads only git metadata. */
export async function checkoutScopeRoot(
  dir: string,
  options: VcsAdapterOptions,
): Promise<string | undefined> {
  const checkout = nearestGitEntry(dir);
  return checkout && mainCheckoutPath(checkout.root, options);
}

const CONFIG_OVERRIDES = new Set([
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
]);
const ORIGIN_CONFIG_LIMIT_BYTES = 1_048_576;
const GIT_HEAD = /^(?:ref: refs\/\S+|[0-9a-f]{40}(?:[0-9a-f]{24})?)\s*$/;

function plainMetadataFile(
  path: string,
  limit = ORIGIN_CONFIG_LIMIT_BYTES,
): string | undefined {
  try {
    const stat = metadataEntry(path);
    if (!stat?.isFile() || stat.size > limit) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function ownedByCurrentUser(path: string): boolean {
  const user = process.geteuid?.();
  return user === undefined || metadataEntry(path)?.uid === user;
}

interface PlainGitRepo {
  readonly entryRoot: string;
  readonly top: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly adminRaw: string;
  readonly sharedRaw: string;
  readonly config: string;
  readonly readInclude: (path: string) => string;
}

function plainRepoLayout(
  dir: string,
  env: Readonly<Record<string, string>>,
): PlainGitRepo | undefined {
  if (Object.keys(env).some((name) => CONFIG_OVERRIDES.has(name.toUpperCase())))
    return undefined;
  const target = canonicalDir(dir);
  if (target === undefined) return undefined;
  const entry = nearestGitEntry(target);
  if (entry === undefined) return undefined;
  for (let current = target; ; current = dirname(current)) {
    if (repositoryDir(current)) return undefined;
    if (current === entry.root) break;
    const parent = dirname(current);
    if (parent === current) break;
  }
  try {
    const dotGit = join(entry.root, ".git");
    let admin = dotGit;
    if (entry.kind === "file") {
      const pointer = plainMetadataFile(admin);
      if (!pointer?.startsWith("gitdir: ")) return undefined;
      admin = metadataPath(entry.root, pointer.slice("gitdir: ".length));
    }
    const commondirPath = join(admin, "commondir");
    let shared = admin;
    if (metadataEntry(commondirPath) !== undefined) {
      const commondir = plainMetadataFile(commondirPath);
      if (commondir === undefined) return undefined;
      shared = metadataPath(admin, commondir);
    }
    if (
      !repositoryDir(shared) ||
      !GIT_HEAD.test(plainMetadataFile(join(admin, "HEAD")) ?? "") ||
      !GIT_HEAD.test(plainMetadataFile(join(shared, "HEAD")) ?? "") ||
      ![entry.root, dotGit, admin, shared].every(ownedByCurrentUser)
    )
      return undefined;
    const top = canonicalDir(entry.root);
    const gitDir = canonicalGitDirectory(admin);
    const commonDir = canonicalGitDirectory(shared);
    if (top === undefined) return undefined;
    const config = plainMetadataFile(join(commonDir, "config"));
    if (config === undefined) return undefined;
    const readInclude = (path: string) => {
      const included = plainMetadataFile(join(commonDir, path));
      if (included === undefined) throw new Error("unreadable include");
      return included;
    };
    return {
      entryRoot: entry.root,
      top,
      gitDir,
      commonDir,
      adminRaw: admin,
      sharedRaw: shared,
      config,
      readInclude,
    };
  } catch {
    return undefined;
  }
}

function plainNonBareRepo(
  dir: string,
  env: Readonly<Record<string, string>>,
): PlainGitRepo | undefined {
  const repo = plainRepoLayout(dir, env);
  if (repo === undefined) return undefined;
  if (
    metadataEntry(join(repo.sharedRaw, "reftable")) !== undefined ||
    metadataEntry(join(repo.adminRaw, "reftable")) !== undefined ||
    metadataEntry(join(repo.adminRaw, "config.worktree")) !== undefined ||
    metadataEntry(join(repo.commonDir, "commondir")) !== undefined
  )
    return undefined;
  try {
    return isPlainNonBareConfig(repo.config, repo.readInclude)
      ? repo
      : undefined;
  } catch {
    return undefined;
  }
}

function refStoreFor(repo: PlainGitRepo): FastRefStore {
  const targetPath = (
    location: RefLocation,
    segments: readonly string[],
  ): string =>
    join(location === "git" ? repo.gitDir : repo.commonDir, ...segments);
  return {
    hasEntry(location, segments) {
      return metadataEntry(targetPath(location, segments)) !== undefined;
    },
    readFile(location, segments, maxBytes) {
      return plainMetadataFile(targetPath(location, segments), maxBytes);
    },
    isCommit(oid) {
      const objectPath = join(
        repo.commonDir,
        "objects",
        oid.slice(0, 2),
        oid.slice(2),
      );
      try {
        const stat = metadataEntry(objectPath);
        if (!stat?.isFile() || stat.size > ORIGIN_CONFIG_LIMIT_BYTES)
          return false;
        const raw = inflateSync(readFileSync(objectPath));
        return raw.subarray(0, 7).toString("ascii") === "commit ";
      } catch {
        return false;
      }
    },
  };
}

function recordedOrigin(
  dir: string,
  env: Readonly<Record<string, string>>,
): string | undefined {
  const repo = plainRepoLayout(dir, env);
  if (repo === undefined) return undefined;
  try {
    return plainOriginUrl(repo.config, repo.readInclude);
  } catch {
    return undefined;
  }
}

function canonicalDir(dir: string): string | undefined {
  try {
    return realpathSync.native(resolvePath(dir));
  } catch {
    return undefined;
  }
}

function repositoryNameOf(url: string): string | undefined {
  const repositoryFolder = url.replace(/[/\\]\.git[/\\]*$/, "");
  const lastSegment = /([^/\\:]+?)(?:\.git)?[/\\]*$/.exec(repositoryFolder);
  return lastSegment?.[1];
}

/**
 * The repository's name as its `origin` remote names it (`forge` for `.../forge.git`), so every
 * clone and worktree of one repository agrees whatever its folder is called. Undefined outside a
 * repository (no git is started then), without git or without an origin. Failed lookups throw.
 */
export async function originRepositoryName(
  dir: string,
  options: VcsAdapterOptions,
  abort?: AbortSignal,
): Promise<string | undefined> {
  const canonical = canonicalDir(dir);
  if (nearestGitEntry(canonical ?? dir) === undefined) return undefined;
  const env = gitEnvironment(options.env);
  const recorded =
    canonical === undefined ? undefined : recordedOrigin(canonical, env);
  const known = recorded && repositoryNameOf(recorded);
  if (known) return known;
  const found = options.process.resolve("git", env);
  if (found.kind === "unavailable") return undefined;
  try {
    const result = await options.process.run(
      found,
      ["config", "--get", "remote.origin.url"],
      {
        cwd: resolvePath(dir),
        env,
        timeoutMs: options.timeoutMs,
        maxOutputBytes: options.maxOutputBytes,
        ...(abort === undefined ? {} : { signal: abort }),
      },
    );
    const { exitCode, stdout, stderr, timedOut, truncated, signal } = result;
    const detail = stderr.split(/\r?\n/, 1)[0]?.trim() || "git origin failed";
    const status = timedOut || truncated || signal !== null ? null : exitCode;
    const missing = status === 1 && stdout === "";
    if (status !== 0 && !missing)
      throw new GitCommandError("GIT_FAILED", detail, status);
    if (missing) return undefined;
    const name = repositoryNameOf(firstLine(result.stdout));
    if (!name) throw new GitCommandError("GIT_FAILED", detail, 0);
    return name;
  } catch (error) {
    if (error instanceof Error && error.name === "ProcessSpawnError")
      throw new GitCommandError("GIT_FAILED", error.message, null);
    throw error;
  }
}

const REF_UNSAFE = /[\0\r\n]/;
const REMOTE_NAME =
  /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

export function createVcsPort(options: VcsAdapterOptions): VcsPort {
  const env = gitEnvironment(options.env);

  type Outcome =
    | { readonly ok: true; readonly result: ProcessResult }
    | { readonly ok: false; readonly unavailable: Unavailable };

  async function git(cwd: string, args: readonly string[]): Promise<Outcome> {
    const found = options.process.resolve("git", env);
    if (found.kind === "unavailable") return { ok: false, unavailable: found };
    try {
      const result = await options.process.run(found, args, {
        cwd,
        env,
        timeoutMs: options.timeoutMs,
        maxOutputBytes: options.maxOutputBytes,
      });
      if (!result.timedOut && result.truncated) {
        // Partial output parses as a different answer (a clean tree, a short hash); refuse it outright.
        throw new GitCommandError(
          "GIT_OUTPUT_LIMIT",
          `git ${args[0] ?? ""} printed more than ${options.maxOutputBytes} bytes; raise maxOutputBytes`,
          result.exitCode,
        );
      }
      return { ok: true, result };
    } catch (error) {
      if (error instanceof Error && error.name === "ProcessSpawnError") {
        return {
          ok: false,
          unavailable: unavailable(
            error.message,
            "Check that the folder exists and git can be started.",
          ),
        };
      }
      throw error;
    }
  }

  /** Run git where only a value can come back; any failure throws. */
  async function mustGit(
    cwd: string,
    args: readonly string[],
    acceptExit: readonly number[] = [0],
  ): Promise<ProcessResult> {
    const outcome = await git(cwd, args);
    if (!outcome.ok) {
      throw new GitCommandError(
        "GIT_UNAVAILABLE",
        `${outcome.unavailable.reason}. ${outcome.unavailable.remedy}`,
        null,
      );
    }
    const { result } = outcome;
    if (
      result.timedOut ||
      result.exitCode === null ||
      !acceptExit.includes(result.exitCode)
    ) {
      throw new GitCommandError(
        "GIT_FAILED",
        `git ${args[0] ?? ""} failed: ${describeFailure(result).reason}`,
        result.exitCode,
      );
    }
    return result;
  }

  const tryFast = <T>(
    dir: string,
    read: (store: FastRefStore, repo: PlainGitRepo) => T | undefined,
  ): T | undefined => {
    try {
      const plain = plainNonBareRepo(dir, env);
      return plain === undefined ? undefined : read(refStoreFor(plain), plain);
    } catch {
      return undefined;
    }
  };

  return {
    async root(dir: string): Promise<string | Unavailable> {
      const top = tryFast(dir, (_store, plain) =>
        plain.entryRoot === plain.top ? plain.top : undefined,
      );
      if (top !== undefined) return top;
      const outcome = await git(dir, ["rev-parse", "--show-toplevel"]);
      if (!outcome.ok) return outcome.unavailable;
      const { result } = outcome;
      if (result.exitCode !== 0) return describeFailure(result);
      return resolvePath(result.stdout.replace(/\r?\n$/, ""));
    },

    async revision(root: string, ref: string): Promise<string | Unavailable> {
      if (ref === "" || REF_UNSAFE.test(ref)) {
        return unavailable(
          "the ref is empty or holds a control character",
          "Pass a branch, tag or revision name.",
        );
      }
      const fast = tryFast(root, (store) => fastRevision(store, ref));
      if (fast !== undefined) return fast;
      const outcome = await git(root, [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${ref}^{commit}`,
      ]);
      if (!outcome.ok) return outcome.unavailable;
      const { result } = outcome;
      if (result.exitCode === 0) return result.stdout.trim();
      if (result.exitCode === 1 && firstLine(result.stderr) === "") {
        return unavailable(
          `"${ref}" does not name a commit in this repository`,
          "Fetch the ref first, or pass a name that exists.",
        );
      }
      return describeFailure(result);
    },

    async currentBranch(root: string): Promise<string | undefined> {
      const fast = tryFast(root, (store) => fastCurrentBranch(store));
      if (fast !== undefined) return fast.branch;
      // exit 1 with --quiet means HEAD is detached; an unborn branch still has a name.
      const result = await mustGit(
        root,
        ["symbolic-ref", "--quiet", "HEAD"],
        [0, 1],
      );
      if (result.exitCode === 1) return undefined;
      return result.stdout.trim().replace(/^refs\/heads\//, "");
    },

    async defaultBranch(
      root: string,
      remote: string,
    ): Promise<string | Unavailable> {
      if (!REMOTE_NAME.test(remote)) {
        return unavailable(
          `"${remote}" is not a usable remote name`,
          "Pass the remote's name, for example origin.",
        );
      }
      const fast = tryFast(root, (store) => fastDefaultBranch(store, remote));
      if (fast?.kind === "branch") return fast.branch;
      if (fast?.kind === "missing")
        return unavailable(
          `the default branch of "${remote}" is not recorded locally`,
          `Fetch it, then run git remote set-head ${remote} --auto.`,
        );
      const prefix = `refs/remotes/${remote}/`;
      const outcome = await git(root, [
        "symbolic-ref",
        "--quiet",
        `${prefix}HEAD`,
      ]);
      if (!outcome.ok) return outcome.unavailable;
      const { result } = outcome;
      if (result.exitCode === 0) {
        const target = result.stdout.trim();
        return target.startsWith(prefix) ? target.slice(prefix.length) : target;
      }
      if (result.exitCode === 1) {
        return unavailable(
          `the default branch of "${remote}" is not recorded locally`,
          `Fetch it, then run git remote set-head ${remote} --auto.`,
        );
      }
      return describeFailure(result);
    },

    async status(root: string): Promise<WorkingTreeStatus> {
      const result = await mustGit(root, [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
      ]);
      const entries = result.stdout.split("\0").filter((entry) => entry !== "");
      const changed = new Set<string>();
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index] as string;
        const code = entry.slice(0, 2);
        changed.add(entry.slice(3));
        // A rename or copy lists its source as the next entry; that path changed too.
        if (/[RC]/.test(code)) {
          index += 1;
          const source = entries[index];
          if (source !== undefined) changed.add(source);
        }
      }
      const sorted = [...changed].sort();
      return { clean: sorted.length === 0, changed: sorted };
    },
  };
}
