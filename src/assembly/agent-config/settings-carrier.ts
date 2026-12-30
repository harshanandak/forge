import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as io from "../../adapters/fs/durable-io.ts";
import { nodeConfigFiles } from "../../adapters/fs/index.ts";
import * as ops from "../../adapters/store-sqlite/file-ops.ts";
import * as sec from "../../blocks/agent-config/secrets.ts";
import { PIN_PATH, scanFileBytes } from "../../blocks/agent-config/source.ts";
import { escapeDisplayText } from "../../contract/display-text.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import type { ProcessResult } from "../../ports/process.ts";
import { digest, refuse } from "../../core/trust/index.ts";
import { MESSAGE_BYTES } from "../artifact-transfer/format.ts";
import { readLiveMeshNodeConfig } from "../mesh-config.ts";
import type { MeshAnswer } from "../mesh-exchange.ts";
import {
  COMMIT_SHA,
  currentBranchUpstream,
  gitRunner,
  upstreamKey,
  type GitRunner,
} from "./git-sync.ts";
import { upstreamRecord } from "./trust-store.ts";

export const settingsPrefix = "forge.mesh-settings/1 ";
export const SETTINGS_BUNDLE_BYTES: number = 8 * 1024 * 1024;
export const SETTINGS_PULL_DIR = "agent-config-pull";
export const SETTINGS_PULL_REF_PREFIX = "refs/forge-settings-pull/";
const PULL_ENTRY = /^pull-([1-9]\d*)-[0-9a-f]{16}$/;
const PULL_REF = /^refs\/forge-settings-pull\/([1-9]\d*)-[0-9a-f]{16}$/;
export const SHA256_RE: RegExp = /^sha256:[0-9a-f]{64}$/;
const BRANCH_RE = /^refs\/heads\/[^\0\r\n ]+$/;
export const SETTINGS_ERRORS: Record<string, string> = {
  off: "Settings sharing is turned off on that device.",
  invalid: "Invalid settings request.",
  "not-full": "The settings folder on that device is not a full Git clone.",
  detached: "The settings folder on that device is not on a committed branch.",
  "too-large": "The settings bundle exceeds 8 MiB.",
  secret: "Secret found in the settings history to be sent.",
  changed: "The settings branch changed during the transfer.",
  failed: "Could not prepare the settings bundle on that device.",
};
const HARDENED = [
  "--no-optional-locks",
  "--no-replace-objects",
  ..."core.fsmonitor=false core.hooksPath=/dev/null core.autocrlf=false core.pager=cat protocol.allow=never submodule.recurse=false gc.auto=0 maintenance.auto=false core.commitGraph=false"
    .split(" ")
    .flatMap((v) => ["-c", v]),
];
const MAX_ENTRIES = 2_097_152;
const BATCH_SIZE = 4096;
const LIST_BYTES = 1024 * 1024;
export const encodeSettingsRequest = (
  h?: string,
  o = 0,
  c?: string,
  d?: string,
): Buffer =>
  Buffer.from(`${settingsPrefix}${h ?? "-"} ${o} ${c ?? "-"} ${d ?? "-"}`);
const frame = (v: object, b: Uint8Array = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(`${settingsPrefix}${JSON.stringify(v)}\n`), b]);
const err = (error: string, files?: string[]) =>
  frame(files?.length ? { error, files } : { error });

function decodeRequest(raw: Uint8Array) {
  const s = Buffer.from(raw).toString("utf8");
  const [h, o, c, d, x] = s.slice(settingsPrefix.length).split(" ");
  const [off, have] = [Number(o), h === "-" ? undefined : h];
  const [commit, sum] = [c === "-" ? undefined : c, d === "-" ? undefined : d];
  const ok =
    s.startsWith(settingsPrefix) &&
    x === undefined &&
    Number.isSafeInteger(off) &&
    off >= 0 &&
    off < SETTINGS_BUNDLE_BYTES &&
    (!have || COMMIT_SHA.test(have)) &&
    (!commit || COMMIT_SHA.test(commit)) &&
    (!sum || /^sha256:[0-9a-f]{64}$/.test(sum)) &&
    (!off || (commit && sum));
  return ok ? { have, off, commit, sum } : undefined;
}

const SIG_BEGIN =
  /^-----BEGIN (PGP SIGNATURE|SSH SIGNATURE|SIGNED MESSAGE)-----$/;
const ARMOR_HEADER = /^[A-Za-z][A-Za-z0-9-]*: .*$/;
const BASE64_LINE = /^[A-Za-z0-9+/]+={0,2}$/;
const PGP_CHECKSUM = /^=[A-Za-z0-9+/]{4}$/;

function signatureBodyLines(
  lines: string[],
  start: number,
  end: number,
): number[] {
  const first = lines[start]!;
  const space = first.indexOf(" ");
  const text = (i: number) =>
    i === start ? first.slice(space + 1) : lines[i]!.slice(1);
  const begin = SIG_BEGIN.exec(text(start));
  if (!begin || end - start < 2) return [];
  const kind = begin[1]!;
  if (text(end) !== `-----END ${kind}-----`) return [];
  let i = start + 1;
  if (kind !== "SSH SIGNATURE") {
    let sawHeader = false;
    while (i < end && ARMOR_HEADER.test(text(i))) {
      sawHeader = true;
      i++;
    }
    if (i < end && text(i) === "") i++;
    else if (sawHeader) return [];
  }
  const body: number[] = [];
  let padded = false;
  while (i < end) {
    const line = text(i);
    if (i === end - 1 && kind !== "SSH SIGNATURE" && PGP_CHECKSUM.test(line))
      break;
    if (padded || !BASE64_LINE.test(line)) return [];
    if (line.includes("=")) padded = true;
    body.push(i);
    i++;
  }
  return body;
}

function signedCommitBodyLines(lines: string[]): Set<number> {
  const skip = new Set<number>();
  const blank = lines.indexOf("");
  const headerEnd = blank < 0 ? lines.length : blank;
  for (let i = 0; i < headerEnd; i++) {
    const line = lines[i]!;
    if (!line.startsWith("gpgsig ") && !line.startsWith("gpgsig-sha256 "))
      continue;
    let end = i;
    while (end + 1 < headerEnd && lines[end + 1]!.startsWith(" ")) end++;
    for (const index of signatureBodyLines(lines, i, end)) skip.add(index);
    i = end;
  }
  return skip;
}

function stripBundleComments(body: Buffer): Buffer | undefined {
  const end = body.indexOf("\n\n");
  if (end < 0) return undefined;
  const lines = body.subarray(0, end).toString("latin1").split("\n");
  const version = lines[0];
  if (version !== "# v2 git bundle" && version !== "# v3 git bundle")
    return undefined;
  const clean: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (
      i === 0 ||
      (version === "# v3 git bundle" && line.startsWith("@")) ||
      !line.startsWith("-")
    ) {
      clean.push(line);
      continue;
    }
    const oid = /^(-[0-9a-f]{40}(?:[0-9a-f]{24})?)(?: |$)/.exec(line)?.[1];
    if (!oid) return undefined;
    clean.push(oid);
  }
  return Buffer.concat([
    Buffer.from(`${clean.join("\n")}\n\n`, "latin1"),
    body.subarray(end + 2),
  ]);
}

type BatchObject = {
  readonly oid: string;
  readonly size: number;
  readonly header: string;
};

function parseTreeNames(
  body: Buffer,
  width: number,
  visit: (mode: string, name: string, oid: string) => boolean,
) {
  for (let i = 0; i < body.length;) {
    const sp = body.indexOf(32, i),
      nul = body.indexOf(0, sp + 1);
    const end = nul + 1 + width;
    const mode = body.toString("latin1", i, sp);
    if (
      sp <= i ||
      nul <= sp + 1 ||
      end > body.length ||
      !/^(40000|100644|100755|120000|160000)$/.test(mode) ||
      !visit(
        mode,
        body.toString("utf8", sp + 1, nul),
        body.toString("hex", nul + 1, end),
      )
    )
      return false;
    i = end;
  }
  return true;
}

function createBatchParser(
  oids: string[],
  type: string,
  onObject: (oid: string, body: Buffer) => boolean,
) {
  const objects: BatchObject[] = [];
  let over = false;
  let [index, headerLen, bodyPos, failed] = [0, 0, 0, false];
  let state: "header" | "body" | "newline" = "header";
  const headerBuf = Buffer.allocUnsafe(128);
  let body: Buffer | undefined;
  const fail = () => ((failed = true), (body = undefined), false);
  return {
    push(chunk: Uint8Array): boolean {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (let pos = 0; pos < buf.length && !failed;) {
        if (state === "header") {
          const nl = buf.indexOf(10, pos);
          const end = nl < 0 ? buf.length : nl;
          if (headerLen + end - pos > headerBuf.length) return fail();
          buf.copy(headerBuf, headerLen, pos, end);
          headerLen += end - pos;
          if (nl < 0) return true;
          const header = headerBuf.toString("latin1", 0, headerLen);
          [headerLen, pos, bodyPos] = [0, nl + 1, 0];
          if (objects.length < oids.length) {
            const oid = oids[objects.length]!;
            const size = Number(header.split(" ")[2]);
            if (
              !Number.isSafeInteger(size) ||
              size < 0 ||
              header !== `${oid} ${type} ${size}`
            )
              return fail();
            if (size > SETTINGS_BUNDLE_BYTES) {
              over = true;
              return fail();
            }
            objects.push({ oid, size, header });
            continue;
          }
          const item = objects[index];
          if (!item || item.header !== header) return fail();
          body = item.size ? Buffer.allocUnsafe(item.size) : Buffer.alloc(0);
          state = item.size ? "body" : "newline";
        } else if (state === "body") {
          const item = objects[index]!;
          const take = Math.min(item.size - bodyPos, buf.length - pos);
          buf.copy(body!, bodyPos, pos, pos + take);
          bodyPos += take;
          pos += take;
          if (bodyPos === item.size) state = "newline";
        } else {
          if (buf[pos++] !== 0x0a) return fail();
          const [item, data] = [objects[index++]!, body!];
          body = undefined;
          state = "header";
          if (!onObject(item.oid, data)) return fail();
        }
      }
      return !failed;
    },
    error: () => (over ? "too-large" : "failed"),
    checked: () =>
      objects.length === oids.length &&
      headerLen === 0 &&
      index === 0 &&
      state === "header",
    done: () =>
      !failed && index === oids.length && state === "header" && headerLen === 0,
  };
}

export async function settingsLocation(
  git: GitRunner,
): Promise<"root" | "nested" | "unavailable"> {
  const result = await git
    .run("settings location", [
      ...HARDENED,
      "rev-parse",
      "--is-inside-work-tree",
      "--show-prefix",
    ])
    .catch(() => undefined);
  if (!result || result.timedOut || result.truncated || result.exitCode !== 0)
    return "unavailable";
  const output = result.stdout.replaceAll("\r\n", "\n");
  if (!output.startsWith("true\n")) return "unavailable";
  return output === "true\n\n" ? "root" : "nested";
}

export function answerSettingsBundle(deviceRoot: string): MeshAnswer["handle"] {
  type Entry = {
    dir: string;
    commit: string;
    branch: string;
    digest: string;
    body: Buffer;
    at: number;
    readers: number;
  };
  const cached = new Map<string, Entry>();
  const keyOf = (d: string, h = "", c = "", s = "") => [d, h, c, s].join("\0");
  const sweep = (dir: string) => {
    for (const [k, v] of cached)
      if (v.dir !== dir || (Date.now() - v.at > 60_000 && !v.readers))
        cached.delete(k);
  };
  return async (request, _peer, signal) => {
    const live = () => readLiveMeshNodeConfig(deviceRoot).settings;
    const dir = live();
    if (!dir) return (cached.clear(), err("off"));
    sweep(dir);
    const req = decodeRequest(request);
    if (!req) return err("invalid");
    const base = gitRunner(dir, 30_000, signal, true);
    if ((await settingsLocation(base)) !== "root")
      return (cached.clear(), err("not-full"));
    const f = await base
      .run("filters", [
        "config",
        "--null",
        "--name-only",
        "--get-regexp",
        "^filter\\..*\\.(clean|process|required)$",
      ])
      .catch(() => undefined);
    if (!f || f.timedOut || f.truncated || ![0, 1].includes(f.exitCode ?? -1))
      return err("failed");
    const opts = [...HARDENED];
    for (const k of f.stdout.split("\0").filter(Boolean)) {
      if (!/^filter\.[\w.-]+\.(clean|process|required)$/.test(k))
        return err("failed");
      opts.push("-c", k + (k.endsWith(".required") ? "=false" : "="));
    }
    const run = (a: string[]) => base.run(a[0]!, [...opts, ...a]);
    const headOf = async () => {
      const branch = (await run(["symbolic-ref", "-q", "HEAD"])).stdout.trim();
      const commit = /^refs\/heads\/[^\0\r\n ]+$/.test(branch)
        ? (await run(["rev-parse", "--verify", branch])).stdout.trim()
        : "";
      return COMMIT_SHA.test(commit) ? { branch, commit } : undefined;
    };
    const bytes = async (a: string[], max: number, stdin?: string) => {
      const stop = new AbortController();
      const g = gitRunner(
        dir,
        30_000,
        AbortSignal.any([signal, stop.signal]),
        true,
      );
      const chunks: Buffer[] = [];
      let [total, over] = [0, false];
      const r = await g
        .run(a[0]!, [...opts, ...a], stdin, {
          push(s, c) {
            if (s !== "stdout" || over) return;
            if ((total += c.byteLength) > max) {
              over = true;
              chunks.length = 0;
              stop.abort();
            } else chunks.push(Buffer.from(c));
          },
        })
        .catch(() => ({ exitCode: null }));
      return { body: Buffer.concat(chunks), over, exitCode: r.exitCode };
    };
    const piece = (c: Entry, off: number) =>
      frame(
        {
          commit: c.commit,
          branch: c.branch,
          digest: c.digest,
          size: c.body.length,
        },
        c.body.subarray(off, off + MESSAGE_BYTES - 1024),
      );
    if (req.off > 0) {
      const c = cached.get(keyOf(dir, req.have, req.commit, req.sum));
      if (!c || Date.now() - c.at > 60_000 || req.off >= c.body.length)
        return err("changed");
      c.readers++;
      const now = await headOf().finally(() => c.readers--);
      if (live() !== dir) return (cached.clear(), err("changed"));
      return now &&
        now.branch === c.branch &&
        now.commit === c.commit &&
        Date.now() - c.at <= 60_000
        ? piece(c, req.off)
        : err("changed");
    }
    const pRe =
      "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$";
    const full =
      (await run(["rev-parse", "--is-shallow-repository"])).stdout.trim() ===
        "false" &&
      (await run(["config", "--name-only", "--get-regexp", pRe])).exitCode ===
        1;
    if (!full) return err("not-full");
    const head = await headOf();
    if (!head) return err("detached");
    if (sec.secretShape(head.branch))
      return err("secret", [head.commit.slice(0, 7)]);
    if (req.have === head.commit) return frame({ ...head, same: true });
    const known =
      req.have &&
      (await run(["cat-file", "-e", `${req.have}^{commit}`])).exitCode === 0;
    const ahead =
      known &&
      (await run(["merge-base", "--is-ancestor", head.commit, req.have!]))
        .exitCode === 0;
    const exclude = known && !ahead ? [`^${req.have!}`] : [];
    const scanRange = [head.commit, ...exclude];
    const bundleRange = [head.branch, ...exclude];
    const list = await bytes(["rev-list", ...scanRange], SETTINGS_BUNDLE_BYTES);
    if (list.over) return err("too-large");
    const commits = list.body.toString().trimEnd().split("\n");
    if (
      list.exitCode !== 0 ||
      commits[0] !== head.commit ||
      commits.some((id) => !COMMIT_SHA.test(id))
    )
      return err("failed");
    let limited = false;
    const limit = () => {
      limited = true;
      return false;
    };
    const readBatch = async (
      type: "commit" | "tree" | "blob",
      oids: string[],
      visit: (oid: string, body: Buffer) => boolean,
    ) => {
      const parser = createBatchParser(oids, type, visit);
      const blobsOnly = type === "blob";
      const input = blobsOnly
        ? oids.join("\n") + "\n"
        : ["info", "contents"]
            .map((command) =>
              oids.map((id) => command + " " + id + "\n").join(""),
            )
            .join("");
      if (blobsOnly) {
        const chk = await bytes(
          ["cat-file", "--batch-check"],
          LIST_BYTES,
          input,
        );
        if (chk.over) return "too-large";
        if (chk.exitCode !== 0 || !parser.push(chk.body) || !parser.checked())
          return parser.error();
      }
      const stop = new AbortController();
      const g = gitRunner(
        dir,
        30_000,
        AbortSignal.any([signal, stop.signal]),
        true,
      );
      const r = await g
        .run(
          "cat-file",
          [...opts, "cat-file", blobsOnly ? "--batch" : "--batch-command"],
          input,
          {
            push(s, c) {
              if (s === "stdout" && !parser.push(c)) stop.abort();
            },
          },
        )
        .catch(() => undefined);
      if (!r || r.timedOut || r.exitCode !== 0 || !parser.done())
        return limited ? "too-large" : parser.error();
    };
    const batch = async (
      type: Parameters<typeof readBatch>[0],
      ids: string[],
      visit: Parameters<typeof readBatch>[2],
    ) => {
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const error = await readBatch(
          type,
          ids.slice(i, i + BATCH_SIZE),
          visit,
        );
        if (error) return error;
      }
    };
    const hits = new Set<string>();
    const blobs = new Map<string, string>();
    const visited = new Set<string>();
    let pending = new Map<string, string[]>();
    const checked = new Map<string, boolean>();
    let remaining = SETTINGS_BUNDLE_BYTES;
    let retained = 32 * LIST_BYTES;
    let entries = 0;
    const enqueue = (oid: string, path: string) => {
      const key = oid + ":" + path;
      if (visited.has(key)) return true;
      if ((retained -= Buffer.byteLength(key) + 96) < 0) return limit();
      visited.add(key);
      const paths = pending.get(oid) ?? [];
      paths.push(path);
      pending.set(oid, paths);
      return true;
    };
    const commitError = await batch("commit", commits, (oid, body) => {
      const rand = !body.includes(0);
      const parts = body.toString().replaceAll("\0", "").split("\n");
      const skip = rand ? signedCommitBodyLines(parts) : undefined;
      if (
        hits.size < 10 &&
        parts.some((t, i) => sec.secretShape(t, rand && !skip?.has(i)))
      )
        hits.add(oid.slice(0, 7));
      const tree = body.toString("latin1", 5, 5 + oid.length);
      return (
        body.toString("latin1", 0, 5) === "tree " &&
        body[5 + oid.length] === 10 &&
        COMMIT_SHA.test(tree) &&
        enqueue(tree, "")
      );
    });
    if (commitError) return err(commitError);
    while (pending.size) {
      const level = pending;
      pending = new Map();
      const treeError = await batch("tree", [...level.keys()], (oid, body) =>
        parseTreeNames(body, oid.length / 2, (mode, name, id) => {
          for (const folder of level.get(oid)!) {
            const path = folder + name;
            if (++entries > MAX_ENTRIES) return limit();
            if (!checked.has(path)) {
              if ((remaining -= Buffer.byteLength(path) + 96) < 0)
                return limit();
              checked.set(
                path,
                Boolean(sec.secretShape(path) || sec.secretShape(name)),
              );
            }
            if (checked.get(path)) {
              hits.add("[redacted]");
              continue;
            }
            if (mode === "40000") {
              if (!enqueue(id, path + "/")) return false;
            } else if (
              mode !== "160000" &&
              (!blobs.has(id) ||
                (path !== PIN_PATH && blobs.get(id) === PIN_PATH))
            ) {
              if ((retained -= Buffer.byteLength(path) + 128) < 0)
                return limit();
              blobs.set(id, path);
            }
          }
          return true;
        }),
      );
      if (treeError) return err(treeError);
    }
    if (hits.has("[redacted]")) return err("secret", [...hits]);
    const ordered = [...blobs.keys()].sort((a, b) =>
      blobs.get(a)!.localeCompare(blobs.get(b)!),
    );
    const blobError = await batch("blob", ordered, (oid, body) => {
      const path = blobs.get(oid)!;
      if (
        scanFileBytes(path === PIN_PATH ? PIN_PATH : "/" + path, body).length &&
        hits.size < 10
      )
        hits.add(sec.redactPathSecrets(path));
      return true;
    });
    if (blobError) return err(blobError);
    if (hits.size) return err("secret", [...hits]);
    const bundle = await bytes(
      ["bundle", "create", "-", ...bundleRange],
      SETTINGS_BUNDLE_BYTES,
    );
    if (bundle.over || bundle.exitCode !== 0 || !bundle.body.length)
      return err(bundle.over ? "too-large" : "failed");
    const stripped = stripBundleComments(bundle.body);
    if (!stripped) return err("failed");
    const files = io.createPrivateRunDirectory(tmpdir());
    try {
      nodeConfigFiles(files, { strict: true }).write("b", stripped, undefined);
      const file = join(files, "b");
      const h = await run(["bundle", "list-heads", file]);
      if (
        h.exitCode !== 0 ||
        h.stdout.trim() !== `${head.commit} ${head.branch}` ||
        (await run(["bundle", "verify", file])).exitCode !== 0
      )
        return err("failed");
    } finally {
      io.removePrivateTreeNow(files);
    }
    if (live() !== dir) return (cached.clear(), err("off"));
    sweep(dir);
    const entry: Entry = {
      dir,
      ...head,
      digest: digest(stripped),
      body: stripped,
      at: Date.now(),
      readers: 0,
    };
    const k = keyOf(dir, req.have, entry.commit, entry.digest);
    if (!cached.has(k) && cached.size >= 4) {
      const old = [...cached].find(([, v]) => !v.readers)?.[0];
      if (!old) return piece(entry, 0);
      cached.delete(old);
    }
    cached.set(k, entry);
    return piece(entry, 0);
  };
}

export interface DeviceUpstream {
  target: string | null;
  remote: string | null;
  branch: string;
  accept: (c: string) => Promise<void>;
  acceptLocked: (c: string) => void;
  ref?: string;
  same?: true;
  cleanup?: () => Promise<void>;
}
type R = {
  error?: string;
  files?: string[];
  commit?: string;
  branch?: string;
  same?: true;
  digest?: string;
  size?: number;
  piece?: Uint8Array;
};
type Got =
  | { kind: "same"; commit: string; branch: string }
  | {
      kind: "bundle";
      commit: string;
      branch: string;
      digest: string;
      body: Buffer;
    };
const ok = (r: {
  exitCode: number | null;
  timedOut: boolean;
  truncated?: boolean;
}) => r.exitCode === 0 && !r.timedOut && !r.truncated;
const bad = (m: string): never => refuse("VERIFY_FAILED", m);
const str = (v: unknown) => (typeof v === "string" ? v : "");
export const dead = (n: string, re: RegExp): boolean => {
  const pid = Number(re.exec(n)?.[1]);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return io.errorCode(e) === "ESRCH";
  }
};
const cleanDeadDirs = (parent: string, re: RegExp) => {
  if (!ops.pathIsDirectory(parent)) return;
  for (const n of ops.directoryEntries(parent)) {
    const t = join(parent, n);
    if (!dead(n, re) || !ops.pathIsDirectory(t)) continue;
    try {
      io.removePrivateTreeNow(t);
    } catch {
      continue;
    }
  }
};
const F_OPTS = [
  ...HARDENED,
  "-c",
  "protocol.file.allow=always",
  "-c",
  "fetch.fsckObjects=true",
  "-c",
  "transfer.fsckObjects=true",
];
const F_ARGS =
  "fetch --no-write-fetch-head --no-tags --no-prune --no-recurse-submodules --no-auto-maintenance --refmap= --".split(
    " ",
  );
type RunFn = (s: string, a: string[], o?: string[]) => Promise<ProcessResult>;

async function importBundle(
  run: RunFn,
  from: string,
  branch: string,
  commit: string,
  file: string,
  tempRef: string,
  onAdd?: () => void,
) {
  const hd = await run(
    "bundle list-heads",
    ["bundle", "list-heads", file],
    HARDENED,
  );
  if (
    !ok(hd) ||
    hd.stdout.trim() !== `${commit} ${branch}` ||
    !ok(await run("bundle verify", ["bundle", "verify", file], HARDENED))
  )
    bad(`Bundle verification failed for ${from}.`);
  onAdd?.();
  if (
    !ok(await run("fetch", [...F_ARGS, file, `${branch}:${tempRef}`], F_OPTS))
  )
    bad(`Could not import bundle from ${from}.`);
  const rev = await run("rev-parse", ["rev-parse", "--verify", tempRef]);
  if (!ok(rev) || rev.stdout.trim() !== commit)
    bad("Imported commit did not match bundle header.");
}

export function decodeSettingsReply(bytes: Uint8Array): R | undefined {
  if (bytes.length > MESSAGE_BYTES) return;
  const end = Buffer.from(bytes.subarray(0, 1024)).indexOf(10);
  const ln = end < 0 ? "" : Buffer.from(bytes.subarray(0, end)).toString();
  if (!ln.startsWith(settingsPrefix)) return;
  try {
    const o = parseJsonWithUniqueNames(
      ln.slice(settingsPrefix.length),
    ) as Record<string, unknown>;
    if (!o || typeof o !== "object" || Array.isArray(o)) return;
    const [e, c, b, d] = [
      str(o.error),
      str(o.commit),
      str(o.branch),
      str(o.digest),
    ];
    if (e && Object.hasOwn(SETTINGS_ERRORS, e)) {
      const fs = o.files;
      const files =
        Array.isArray(fs) && fs.every((f) => typeof f === "string")
          ? fs
          : undefined;
      return { error: e, ...(files ? { files } : {}) };
    }
    if (!COMMIT_SHA.test(c) || !BRANCH_RE.test(b)) return;
    if (o.same === true) return { commit: c, branch: b, same: true };
    const sz = o.size;
    if (
      !SHA256_RE.test(d) ||
      typeof sz !== "number" ||
      !Number.isSafeInteger(sz) ||
      sz <= 0
    )
      return;
    return {
      commit: c,
      branch: b,
      digest: d,
      size: sz,
      piece: bytes.subarray(end + 1),
    };
  } catch {
    return;
  }
}

export async function fetchSettingsBundle(
  ex: (req: Uint8Array, sig: AbortSignal) => Promise<Uint8Array>,
  have: string | undefined,
  sig: AbortSignal,
): Promise<Got> {
  const ps: Uint8Array[] = [];
  let [off, sz, c, b, d] = [0, 0, "", "", ""];
  for (;;) {
    const req = encodeSettingsRequest(
      have,
      off,
      c || undefined,
      d || undefined,
    );
    const raw = await ex(req, sig).catch((e: unknown) => {
      if (e instanceof ForgeFailure) throw e;
      refuse("UNAVAILABLE", "Connection lost.");
    });
    const r = decodeSettingsReply(raw) ?? bad("Invalid reply.");
    if (r.error)
      refuse(
        r.error === "too-large" ? "LIMIT_EXCEEDED" : "UNAVAILABLE",
        `${SETTINGS_ERRORS[r.error]}${r.files?.length ? `: ${r.files.map((file) => escapeDisplayText(file, "fragment")).join(", ")}` : ""}`,
      );
    if (r.same) return { kind: "same", commit: r.commit!, branch: r.branch! };
    if (r.size! > SETTINGS_BUNDLE_BYTES)
      refuse("LIMIT_EXCEEDED", SETTINGS_ERRORS["too-large"]!);
    if (!off) [c, b, d, sz] = [r.commit!, r.branch!, r.digest!, r.size!];
    else if (
      r.commit !== c ||
      r.branch !== b ||
      r.digest !== d ||
      r.size !== sz
    )
      bad("Changed during transfer.");
    const p = r.piece!;
    if (p.length !== Math.min(sz - off, MESSAGE_BYTES - 1024))
      bad("Invalid bundle piece size.");
    ps.push(p);
    if ((off += p.length) < sz) continue;
    const body = Buffer.concat(ps);
    if (body.length !== sz || digest(body) !== d)
      bad("Bundle digest does not match.");
    return { kind: "bundle", commit: c, branch: b, digest: d, body };
  }
}

export async function fetchFromDevice(
  git: GitRunner,
  root: string,
  deviceRoot: string,
  before: string,
  localBranch: string,
  from: string,
  signal?: AbortSignal,
): Promise<DeviceUpstream> {
  const run = (s: string, a: string[], o: string[] = []) =>
    git.run(s, [...o, ...a]);
  const parent = join(deviceRoot, SETTINGS_PULL_DIR);
  cleanDeadDirs(parent, PULL_ENTRY);
  const refs = await run("for-each-ref", [
    "for-each-ref",
    "--format=%(refname)",
    SETTINGS_PULL_REF_PREFIX,
  ]);
  if (ok(refs))
    for (const ref of refs.stdout.split(/\r?\n/))
      if (dead(ref, PULL_REF))
        await run("update-ref", ["update-ref", "-d", ref]);
  const up = await currentBranchUpstream(git);
  const remote =
    up.remote && up.branch?.startsWith("refs/heads/") ? up.remote : null;
  const branch = remote ? up.branch! : `refs/heads/${localBranch}`;
  const upstream = remote
    ? upstreamRecord(deviceRoot, upstreamKey(root, remote, branch))
    : undefined;
  const device = upstreamRecord(
    deviceRoot,
    upstreamKey(root, null, branch),
    upstream?.assertCurrent,
  );
  const { accept, acceptLocked } = device;
  const checkAnc = async (t: string) => {
    for (const previous of new Set([upstream?.previous, device.previous]))
      if (
        previous &&
        !ok(
          await run("merge-base", ["merge-base", "--is-ancestor", previous, t]),
        )
      )
        refuse(
          "INPUT_CONFLICT",
          `Device history no longer proves ancestry from ${previous}. Inspect the history with git log and verify it with the owner.`,
        );
  };
  const deadline = AbortSignal.timeout(60_000);
  const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const { connectTrusted } = await import("../mesh-commands.ts");
  const got = await connectTrusted(deviceRoot)(from, cancel, (ch) =>
    fetchSettingsBundle((q, s) => ch.exchange(q, s), before, cancel),
  ).catch((error: unknown) => {
    if (deadline.aborted && !signal?.aborted)
      refuse("UNAVAILABLE", "Settings transfer timed out after 60 seconds.");
    throw error;
  });
  if (got.branch !== branch)
    bad(
      `Expected branch ${escapeDisplayText(branch, "fragment")} from ${from}, got ${escapeDisplayText(got.branch, "fragment")}.`,
    );
  if (got.kind === "same") {
    if (got.commit !== before)
      bad("Device reported a different commit as unchanged.");
    await checkAnc(before);
    return { target: before, remote, branch, accept, acceptLocked, same: true };
  }
  const id = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const [runDir, tempRef] = [
    join(parent, `pull-${id}`),
    `${SETTINGS_PULL_REF_PREFIX}${id}`,
  ];
  const file = join(runDir, "b");
  let added = false;
  const cleanup = async () => {
    if (added) {
      added = false;
      await gitRunner(root, 10_000, undefined, true)
        .run("update-ref", [...HARDENED, "update-ref", "-d", tempRef])
        .catch(() => undefined);
    }
    try {
      io.removePrivateTreeNow(runDir);
    } catch {
      return;
    }
  };
  try {
    ops.ensurePrivateDirectory(parent);
    io.createPrivateDirectory(runDir);
    nodeConfigFiles(runDir, { strict: true }).write("b", got.body, undefined);
    await importBundle(run, from, branch, got.commit, file, tempRef, () => {
      added = true;
    });
    await checkAnc(got.commit);
    return {
      target: got.commit,
      remote,
      branch,
      accept,
      acceptLocked,
      ref: tempRef,
      cleanup,
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}
