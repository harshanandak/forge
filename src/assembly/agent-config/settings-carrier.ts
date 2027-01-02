import { requireAgentConfig } from "../../registration.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as io from "../../adapters/fs/durable-io.ts";
import { entryKind, nodeConfigFiles } from "../../adapters/fs/index.ts";
import * as sec from "../../contract/secrets.ts";
import { digest } from "../../core/trust/index.ts";
import { MESSAGE_BYTES } from "../artifact-transfer/format.ts";
import { readLiveMeshNodeConfig } from "../mesh-config.ts";
import type { MeshAnswer } from "../mesh-exchange.ts";
import { COMMIT_SHA, gitRunner, type GitRunner } from "./git-sync.ts";

export const settingsPrefix = "forge.mesh-settings/1 ";
export const SETTINGS_BUNDLE_BYTES: number = 8 * 1024 * 1024;
export const HARDENED: readonly string[] = [
  "--no-optional-locks",
  "--no-replace-objects",
  ..."core.fsmonitor=false core.hooksPath=/dev/null core.autocrlf=false core.pager=cat protocol.allow=never submodule.recurse=false gc.auto=0 maintenance.auto=false core.commitGraph=false"
    .split(" ")
    .flatMap((v) => ["-c", v]),
];
const MAX_ENTRIES = 2_097_152;
const BATCH_SIZE = 4096;
const LIST_BYTES = 1024 * 1024;
const FILTER_KEY = /^filter\.[\w.-]+\.(clean|smudge|process|required)$/;
export type HistoryScanError = "secret" | "unsafe" | "too-large" | "failed";
export interface HistoryScanFailure {
  readonly error: HistoryScanError;
  readonly files: string[];
}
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

export function stripBundleComments(body: Buffer): Buffer | undefined {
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

export async function localFilterOptions(
  base: GitRunner,
  extra: readonly string[] = HARDENED,
): Promise<string[] | undefined> {
  const result = await base
    .run("filters", [
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process|required)$",
    ])
    .catch(() => undefined);
  if (
    !result ||
    result.timedOut ||
    result.truncated ||
    ![0, 1].includes(result.exitCode ?? -1)
  )
    return undefined;
  const opts = [...extra];
  for (const key of result.stdout.split("\0").filter(Boolean)) {
    if (!FILTER_KEY.test(key)) return undefined;
    opts.push("-c", key + (key.endsWith(".required") ? "=false" : "="));
  }
  return opts;
}

export async function readGitBytes(
  dir: string,
  opts: readonly string[],
  signal: AbortSignal,
  args: readonly string[],
  max: number,
  stdin?: string,
): Promise<{ body: Buffer; over: boolean; exitCode: number | null }> {
  const stop = new AbortController();
  const git = gitRunner(
    dir,
    30_000,
    AbortSignal.any([signal, stop.signal]),
    true,
  );
  const chunks: Buffer[] = [];
  let [total, over] = [0, false];
  const result = await git
    .run(args[0]!, [...opts, ...args], stdin, {
      push(stream, chunk) {
        if (stream !== "stdout" || over) return;
        if ((total += chunk.byteLength) > max) {
          over = true;
          chunks.length = 0;
          stop.abort();
        } else chunks.push(Buffer.from(chunk));
      },
    })
    .catch(() => ({ timedOut: true, exitCode: null }));
  return {
    body: Buffer.concat(chunks),
    over,
    exitCode: result.timedOut ? null : result.exitCode,
  };
}

function hasUnsafeChar(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0xfffd) return true;
  }
  return /[\\/:]/.test(name);
}

function isUnsafeTreeEntry(mode: string, name: string): boolean {
  if (mode === "120000" || mode === "160000") return true;
  if (
    !name ||
    name === "." ||
    name === ".." ||
    hasUnsafeChar(name) ||
    /[ .]$/.test(name)
  )
    return true;
  const lower = name.toLowerCase();
  return (
    lower === ".git" ||
    lower === ".gitmodules" ||
    lower === ".gitattributes" ||
    lower === ".lfsconfig" ||
    /^\.?git~\d+/.test(lower)
  );
}

export async function scanHistory(input: {
  readonly dir: string;
  readonly opts: readonly string[];
  readonly signal: AbortSignal;
  readonly range: readonly string[];
  readonly head: string;
  readonly rejectUnsafe?: boolean;
}): Promise<HistoryScanFailure | undefined> {
  const { dir, opts, signal, range, head, rejectUnsafe = false } = input;
  const list = await readGitBytes(
    dir,
    opts,
    signal,
    ["rev-list", ...range],
    SETTINGS_BUNDLE_BYTES,
  );
  if (list.over) return { error: "too-large", files: [] };
  const commits = list.body.toString().trimEnd().split("\n");
  if (
    list.exitCode !== 0 ||
    commits[0] !== head ||
    commits.some((id) => !COMMIT_SHA.test(id))
  )
    return { error: "failed", files: [] };
  let stopped: HistoryScanError | undefined;
  const halt = (reason: HistoryScanError) => {
    stopped = reason;
    return false;
  };
  const readBatch = async (
    type: "commit" | "tree" | "blob",
    oids: string[],
    visit: (oid: string, body: Buffer) => boolean,
  ): Promise<HistoryScanError | undefined> => {
    const parser = createBatchParser(oids, type, visit);
    const blobsOnly = type === "blob";
    const batchInput = blobsOnly
      ? oids.join("\n") + "\n"
      : ["info", "contents"]
          .map((command) =>
            oids.map((id) => command + " " + id + "\n").join(""),
          )
          .join("");
    if (blobsOnly) {
      const chk = await readGitBytes(
        dir,
        opts,
        signal,
        ["cat-file", "--batch-check"],
        LIST_BYTES,
        batchInput,
      );
      if (chk.over) return "too-large";
      if (chk.exitCode !== 0 || !parser.push(chk.body) || !parser.checked())
        return parser.error();
    }
    const stop = new AbortController();
    const git = gitRunner(
      dir,
      30_000,
      AbortSignal.any([signal, stop.signal]),
      true,
    );
    const result = await git
      .run(
        "cat-file",
        [...opts, "cat-file", blobsOnly ? "--batch" : "--batch-command"],
        batchInput,
        {
          push(stream, chunk) {
            if (stream === "stdout" && !parser.push(chunk)) stop.abort();
          },
        },
      )
      .catch(() => undefined);
    if (!result || result.timedOut || result.exitCode !== 0 || !parser.done())
      return stopped ?? parser.error();
    return undefined;
  };
  const batch = async (
    type: "commit" | "tree" | "blob",
    ids: string[],
    visit: (oid: string, body: Buffer) => boolean,
  ): Promise<HistoryScanError | undefined> => {
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const failure = await readBatch(
        type,
        ids.slice(i, i + BATCH_SIZE),
        visit,
      );
      if (failure) return failure;
    }
    return undefined;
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
    if ((retained -= Buffer.byteLength(key) + 96) < 0) return halt("too-large");
    visited.add(key);
    const paths = pending.get(oid) ?? [];
    paths.push(path);
    pending.set(oid, paths);
    return true;
  };
  const { PIN_PATH, scanFileBytes } = requireAgentConfig();
  const commitError = await batch("commit", commits, (oid, body) => {
    const rand = !body.includes(0);
    const parts = body.toString().replaceAll("\0", "").split("\n");
    const skip = rand ? signedCommitBodyLines(parts) : undefined;
    if (parts.some((text, i) => sec.secretShape(text, rand && !skip?.has(i)))) {
      if (rejectUnsafe) return halt("secret");
      if (hits.size < 10) hits.add(oid.slice(0, 7));
    }
    const tree = body.toString("latin1", 5, 5 + oid.length);
    return (
      body.toString("latin1", 0, 5) === "tree " &&
      body[5 + oid.length] === 10 &&
      COMMIT_SHA.test(tree) &&
      enqueue(tree, "")
    );
  });
  if (commitError) return { error: commitError, files: [] };
  while (pending.size) {
    const level = pending;
    pending = new Map();
    const treeError = await batch("tree", [...level.keys()], (oid, body) =>
      parseTreeNames(body, oid.length / 2, (mode, name, id) => {
        if (rejectUnsafe && isUnsafeTreeEntry(mode, name))
          return halt("unsafe");
        for (const folder of level.get(oid)!) {
          const path = folder + name;
          if (++entries > MAX_ENTRIES) return halt("too-large");
          if (!checked.has(path)) {
            if ((remaining -= Buffer.byteLength(path) + 96) < 0)
              return halt("too-large");
            checked.set(
              path,
              Boolean(sec.secretShape(path) || sec.secretShape(name)),
            );
          }
          if (checked.get(path)) {
            if (rejectUnsafe) return halt("secret");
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
              return halt("too-large");
            blobs.set(id, path);
          }
        }
        return true;
      }),
    );
    if (treeError) return { error: treeError, files: [] };
  }
  if (hits.has("[redacted]")) return { error: "secret", files: [...hits] };
  const ordered = [...blobs.keys()].sort((a, b) =>
    blobs.get(a)!.localeCompare(blobs.get(b)!),
  );
  const blobError = await batch("blob", ordered, (oid, body) => {
    const path = blobs.get(oid)!;
    if (scanFileBytes(path === PIN_PATH ? PIN_PATH : "/" + path, body).length) {
      if (rejectUnsafe) return halt("secret");
      if (hits.size < 10) hits.add(sec.redactPathSecrets(path));
    }
    return true;
  });
  if (blobError) return { error: blobError, files: [] };
  return hits.size ? { error: "secret", files: [...hits] } : undefined;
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
  type Inflight = {
    control: AbortController;
    waiters: number;
    promise: Promise<Uint8Array>;
  };
  const cached = new Map<string, Entry>();
  const preparing = new Map<string, Inflight>();
  const keyOf = (d: string, h = "", c = "", s = "") => [d, h, c, s].join("\0");
  const sweep = (dir: string) => {
    for (const [k, v] of cached)
      if (v.dir !== dir || (Date.now() - v.at > 60_000 && !v.readers))
        cached.delete(k);
  };
  const isPresentDirectory = (dir: string) => {
    try {
      return entryKind(dir, "") === "directory";
    } catch (error) {
      const code = io.errorCode(error);
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  };
  const toError = (reason: unknown): Error =>
    reason instanceof Error ? reason : new Error(String(reason));
  const waitFor = (
    key: string,
    job: Inflight,
    signal: AbortSignal,
  ): Promise<Uint8Array> => {
    if (signal.aborted) return Promise.reject(toError(signal.reason));
    job.waiters++;
    return new Promise<Uint8Array>((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return false;
        done = true;
        signal.removeEventListener("abort", onAbort);
        job.waiters--;
        return true;
      };
      const onAbort = () => {
        if (!finish()) return;
        if (job.waiters === 0) {
          if (preparing.get(key) === job) preparing.delete(key);
          job.control.abort();
        }
        reject(toError(signal.reason));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      job.promise.then(
        (value) => {
          if (finish()) resolve(value);
        },
        (error) => {
          if (finish()) reject(toError(error));
        },
      );
    });
  };
  const handle: MeshAnswer["handle"] = async (request, _peer, signal) => {
    const live = () => readLiveMeshNodeConfig(deviceRoot).settings;
    const dir = live();
    if (!dir) return (cached.clear(), err("off"));
    sweep(dir);
    const req = decodeRequest(request);
    if (!req) return err("invalid");
    const base = gitRunner(dir, 30_000, signal, true);
    const location = await settingsLocation(base);
    if (location !== "root") {
      if (location === "unavailable" && isPresentDirectory(dir))
        return err("failed");
      return (cached.clear(), err("not-full"));
    }
    const opts = await localFilterOptions(base);
    if (!opts) return err("failed");
    const run = (a: string[]) => base.run(a[0]!, [...opts, ...a]);
    const headOf = async () => {
      const branch = (await run(["symbolic-ref", "-q", "HEAD"])).stdout.trim();
      const commit = /^refs\/heads\/[^\0\r\n ]+$/.test(branch)
        ? (await run(["rev-parse", "--verify", branch])).stdout.trim()
        : "";
      return COMMIT_SHA.test(commit) ? { branch, commit } : undefined;
    };
    const bytes = (a: string[], max: number, stdin?: string) =>
      readGitBytes(dir, opts, signal, a, max, stdin);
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
    const scanError = await scanHistory({
      dir,
      opts,
      signal,
      range: scanRange,
      head: head.commit,
    });
    if (scanError) return err(scanError.error, scanError.files);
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
  return async (request, peer, signal) => {
    const dir = readLiveMeshNodeConfig(deviceRoot).settings;
    const req = dir ? decodeRequest(request) : undefined;
    if (!dir || !req || req.off > 0) return handle(request, peer, signal);
    if (signal.aborted) throw signal.reason;
    const key = keyOf(dir, req.have);
    let job = preparing.get(key);
    if (!job) {
      const control = new AbortController();
      const promise = Promise.resolve(
        handle(request, peer, control.signal),
      ).finally(() => {
        if (preparing.get(key) === job) preparing.delete(key);
      });
      job = { control, waiters: 0, promise };
      preparing.set(key, job);
    }
    return waitFor(key, job, signal);
  };
}
