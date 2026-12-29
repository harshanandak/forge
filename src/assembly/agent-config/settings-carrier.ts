import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as io from "../../adapters/fs/durable-io.ts";
import { nodeConfigFiles } from "../../adapters/fs/index.ts";
import * as ops from "../../adapters/store-sqlite/file-ops.ts";
import * as sec from "../../blocks/agent-config/secrets.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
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
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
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
const HARDENED_BASE = [
  "--no-optional-locks",
  "--no-replace-objects",
  ..."core.fsmonitor=false core.hooksPath=/dev/null core.autocrlf=false core.pager=cat submodule.recurse=false gc.auto=0 maintenance.auto=false"
    .split(" ")
    .flatMap((v) => ["-c", v]),
];
const HARDENED = [...HARDENED_BASE, "-c", "protocol.allow=never"];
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
    (!sum || SHA256_RE.test(sum)) &&
    (!off || (commit && sum));
  return ok ? { have, off, commit, sum } : undefined;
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
      const commit = BRANCH_RE.test(branch)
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
      (await run(["rev-parse", "--is-inside-work-tree"])).stdout.trim() ===
        "true" &&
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
    const range =
      known && !ahead ? [head.branch, `^${req.have!}`] : [head.branch];
    const list = await bytes(["rev-list", "--objects", ...range], 1024 * 1024);
    if (list.over || list.exitCode !== 0) return err("failed");
    const seen = new Map<string, string>();
    for (const l of list.body.toString("utf8").split("\n")) {
      const sp = l.indexOf(" ");
      const oid = sp > 0 ? l.slice(0, sp) : l;
      if (COMMIT_SHA.test(oid)) seen.set(oid, sp > 0 ? l.slice(sp + 1) : "");
    }
    if (seen.size) {
      const chk = await bytes(
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        1024 * 1024,
        [...seen.keys()].join("\n") + "\n",
      );
      if (chk.over || chk.exitCode !== 0) return err("failed");
      const hits = new Set<string>();
      for (const l of chk.body.toString("utf8").split("\n")) {
        const [oid, type, sz] = l.split(" ");
        if (!oid) continue;
        if (type !== "blob" && type !== "commit" && type !== "tree")
          return err("failed");
        const p = seen.get(oid) ?? "";
        const tree = type === "tree";
        const b = sec.secretShape(p)
          ? undefined
          : Number(sz) > SETTINGS_BUNDLE_BYTES
            ? "too-large"
            : await bytes(
                tree
                  ? ["ls-tree", "-z", "--name-only", oid]
                  : ["cat-file", type, oid],
                SETTINGS_BUNDLE_BYTES,
              );
        if (b === "too-large" || (b && b.over)) return err("too-large");
        if (b && b.exitCode !== 0) return err("failed");
        const rand =
          tree || (b && !p.endsWith("bundle.pin.json") && !b.body.includes(0));
        const bad =
          !b ||
          b.body
            .toString("latin1")
            .split(tree ? "\0" : "\n")
            .some((t) => sec.secretShape(t, !!rand));
        const id = oid.slice(0, 7);
        const name = sec.secretShape(p)
          ? "[redacted]"
          : sec.redactPathSecrets(p) || id;
        if (bad && hits.size < 10) hits.add(type === "commit" ? id : name);
      }
      if (hits.size) return err("secret", [...hits]);
    }
    const bundle = await bytes(
      ["bundle", "create", "-", ...range],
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
const dead = (n: string, re: RegExp) => {
  const pid = Number(re.exec(n)?.[1]);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return io.errorCode(e) === "ESRCH";
  }
};
const rmEmpty = (p: string) => {
  try {
    ops.removeEmptyDirectory(p);
  } catch {
    return;
  }
};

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
    if (r.error) {
      const tail = r.files?.length ? `: ${r.files.join(", ")}` : "";
      refuse(
        r.error === "too-large" ? "LIMIT_EXCEEDED" : "UNAVAILABLE",
        `${SETTINGS_ERRORS[r.error]}${tail}`,
      );
    }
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
    if (!p.length || off + p.length > sz) bad("Invalid bundle piece size.");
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
  if (ops.pathIsDirectory(parent)) {
    for (const n of ops.directoryEntries(parent)) {
      const t = join(parent, n);
      if (dead(n, PULL_ENTRY) && ops.pathIsDirectory(t))
        io.removePrivateTreeNow(t);
    }
    rmEmpty(parent);
  }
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
  const { previous, accept, acceptLocked } = upstreamRecord(
    deviceRoot,
    upstreamKey(root, remote, branch),
  );
  const checkAnc = async (t: string) => {
    if (
      previous &&
      !ok(await run("merge-base", ["merge-base", "--is-ancestor", previous, t]))
    )
      refuse(
        "INPUT_CONFLICT",
        `Device history no longer proves ancestry from ${previous}. Inspect the history with git log and verify it with the owner.`,
      );
  };
  const cancel = signal ?? new AbortController().signal;
  const { connectTrusted } = await import("../mesh-commands.ts");
  const got = await connectTrusted(deviceRoot)(from, cancel, (ch) =>
    fetchSettingsBundle((q, s) => ch.exchange(q, s), before, cancel),
  );
  if (got.branch !== branch)
    bad(`Expected branch ${branch} from ${from}, got ${got.branch}.`);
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
    io.removePrivateTreeNow(runDir);
    rmEmpty(parent);
  };
  try {
    ops.ensurePrivateDirectory(parent);
    io.createPrivateDirectory(runDir);
    nodeConfigFiles(runDir, { strict: true }).write("b", got.body, undefined);
    const hd = await run(
      "bundle list-heads",
      ["bundle", "list-heads", file],
      HARDENED,
    );
    if (
      !ok(hd) ||
      hd.stdout.trim() !== `${got.commit} ${branch}` ||
      !ok(await run("bundle verify", ["bundle", "verify", file], HARDENED))
    )
      bad(`Bundle verification failed for ${from}.`);
    added = true;
    const fOpts = [
      ...HARDENED_BASE,
      "-c",
      "fetch.fsckObjects=true",
      "-c",
      "transfer.fsckObjects=true",
    ];
    const fArgs = [
      ..."fetch --no-write-fetch-head --no-tags --no-prune --no-recurse-submodules --no-auto-maintenance --refmap= --".split(
        " ",
      ),
      file,
      `${branch}:${tempRef}`,
    ];
    if (!ok(await run("fetch", fArgs, fOpts)))
      bad(`Could not import bundle from ${from}.`);
    const rev = await run("rev-parse", ["rev-parse", "--verify", tempRef]);
    if (!ok(rev) || rev.stdout.trim() !== got.commit)
      bad("Imported commit did not match bundle header.");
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
