import { tmpdir } from "node:os";
import { join } from "node:path";
import * as io from "../../adapters/fs/durable-io.ts";
import { nodeConfigFiles } from "../../adapters/fs/index.ts";
import * as sec from "../../blocks/agent-config/secrets.ts";
import { PIN_PATH, scanFileBytes } from "../../blocks/agent-config/source.ts";
import { digest } from "../../core/trust/index.ts";
import { MESSAGE_BYTES } from "../artifact-transfer/format.ts";
import { readLiveMeshNodeConfig } from "../mesh-config.ts";
import type { MeshAnswer } from "../mesh-exchange.ts";
import { COMMIT_SHA, gitRunner } from "./git-sync.ts";

export const settingsPrefix = "forge.mesh-settings/1 ";
export const SETTINGS_BUNDLE_BYTES: number = 8 * 1024 * 1024;
const HARDENED = [
  "--no-optional-locks",
  "--no-replace-objects",
  ..."core.fsmonitor=false core.hooksPath=/dev/null core.autocrlf=false core.pager=cat protocol.allow=never submodule.recurse=false gc.auto=0 maintenance.auto=false log.showSignature=false log.diffMerges=separate diff.renames=false core.quotePath=false diff.orderFile=/dev/null"
    .split(" ")
    .flatMap((v) => ["-c", v]),
];
const RAW_ENTRY =
  /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([AMDTUX])$/;

function parseRawChanges(
  body: Buffer,
  toScanPath: (path: string) => string,
):
  | {
      readonly ok: true;
      readonly hasSecretPath: boolean;
      readonly pinBlobs: ReadonlySet<string>;
      readonly nonPinBlobs: ReadonlySet<string>;
    }
  | { readonly ok: false } {
  const pinBlobs = new Set<string>();
  const nonPinBlobs = new Set<string>();
  let hasSecretPath = false;
  if (body.length === 0)
    return { ok: true, hasSecretPath, pinBlobs, nonPinBlobs };
  if (body[body.length - 1] !== 0) return { ok: false };
  const tokens = body
    .subarray(0, body.length - 1)
    .toString("utf8")
    .split("\0");
  if (tokens.length % 2 !== 0) return { ok: false };
  for (let i = 0; i < tokens.length; i += 2) {
    const match = RAW_ENTRY.exec(tokens[i]!);
    const path = tokens[i + 1]!;
    if (!match || !path) return { ok: false };
    const [, , dstMode, , dstOid, status] = match;
    if (status === "U" || status === "X") return { ok: false };
    if (status === "D") continue;
    if (sec.secretShape(path)) hasSecretPath = true;
    if (dstMode === "000000" || dstMode === "160000" || /^0+$/.test(dstOid!))
      continue;
    if (toScanPath(path) === PIN_PATH) pinBlobs.add(dstOid!);
    else nonPinBlobs.add(dstOid!);
  }
  return { ok: true, hasSecretPath, pinBlobs, nonPinBlobs };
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
  readonly type: "blob" | "commit" | "tree";
  readonly size: number;
  readonly header: string;
  readonly path: string;
};

function parseTreeNames(body: Buffer, oidBytes: number): string[] | undefined {
  const names: string[] = [];
  for (let i = 0; i < body.length;) {
    const sp = body.indexOf(0x20, i);
    const nul = sp > i ? body.indexOf(0, sp + 1) : -1;
    if (
      sp <= i ||
      nul <= sp + 1 ||
      nul + 1 + oidBytes > body.length ||
      !/^[0-7]{1,6}$/.test(body.subarray(i, sp).toString("latin1"))
    )
      return undefined;
    names.push(body.subarray(sp + 1, nul).toString("utf8"));
    i = nul + 1 + oidBytes;
  }
  return names;
}

function parseBatchCheck(
  body: Buffer,
  seen: ReadonlyMap<string, string>,
  hits: Set<string>,
): BatchObject[] | "too-large" | "failed" {
  const oids = [...seen.keys()];
  if (!body.length || body[body.length - 1] !== 0x0a) return "failed";
  const lines = body.subarray(0, -1).toString("utf8").split("\n");
  if (lines.length !== oids.length) return "failed";
  const objects: BatchObject[] = [];
  for (let i = 0; i < oids.length; i++) {
    const line = lines[i]!;
    const expected = oids[i]!;
    const [oid, type, sz, extra] = line.split(" ");
    const size = Number(sz);
    if (
      extra !== undefined ||
      oid !== expected ||
      (type !== "blob" && type !== "commit" && type !== "tree") ||
      !/^(?:0|[1-9][0-9]*)$/.test(sz ?? "") ||
      !Number.isSafeInteger(size)
    )
      return "failed";
    const path = seen.get(expected) ?? "";
    if (sec.secretShape(path)) {
      if (hits.size < 10)
        hits.add(type === "commit" ? expected.slice(0, 7) : "[redacted]");
    } else if (size > SETTINGS_BUNDLE_BYTES) return "too-large";
    else objects.push({ oid: expected, type, size, header: line, path });
  }
  return objects;
}

function createBatchParser(
  objects: readonly BatchObject[],
  onObject: (item: BatchObject, body: Buffer) => boolean,
) {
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
          const item = objects[index];
          const nl = buf.indexOf(0x0a, pos);
          const end = nl < 0 ? buf.length : nl;
          if (!item || headerLen + end - pos > item.header.length)
            return fail();
          buf.copy(headerBuf, headerLen, pos, end);
          headerLen += end - pos;
          if (nl < 0) return true;
          if (
            headerLen !== item.header.length ||
            headerBuf.subarray(0, headerLen).toString("latin1") !== item.header
          )
            return fail();
          [headerLen, pos, bodyPos] = [0, nl + 1, 0];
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
          if (!onObject(item, data)) return fail();
        }
      }
      return !failed;
    },
    done: () =>
      !failed &&
      index === objects.length &&
      state === "header" &&
      headerLen === 0,
  };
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
      (await run(["rev-parse", "--is-inside-work-tree"])).stdout.trim() ===
        "true" &&
      (await run(["rev-parse", "--is-shallow-repository"])).stdout.trim() ===
        "false" &&
      (await run(["config", "--name-only", "--get-regexp", pRe])).exitCode ===
        1;
    if (!full) return err("not-full");
    const prefixResult = await run(["rev-parse", "--show-prefix"]);
    if (
      prefixResult.timedOut ||
      prefixResult.truncated ||
      prefixResult.exitCode !== 0
    )
      return err("failed");
    const prefix = prefixResult.stdout.replace(/\r?\n$/, "");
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
    const list = await bytes(
      ["rev-list", "--objects", ...scanRange],
      1024 * 1024,
    );
    if (list.over || list.exitCode !== 0) return err("failed");
    const seen = new Map<string, string>();
    for (const l of list.body.toString("utf8").split("\n")) {
      const sp = l.indexOf(" ");
      const oid = sp > 0 ? l.slice(0, sp) : l;
      if (COMMIT_SHA.test(oid)) seen.set(oid, sp > 0 ? l.slice(sp + 1) : "");
    }
    const toScanPath = (p: string) =>
      prefix === ""
        ? p
        : p.startsWith(prefix)
          ? p.slice(prefix.length)
          : `/${p}`;
    if (seen.size) {
      const raw = await bytes(
        [
          "log",
          "-m",
          "--root",
          "--no-renames",
          "--raw",
          "--no-abbrev",
          "-z",
          "--format=",
          ...scanRange,
          "--",
        ],
        1024 * 1024,
      );
      if (raw.over || raw.exitCode !== 0) return err("failed");
      const changes = parseRawChanges(raw.body, toScanPath);
      if (!changes.ok) return err("failed");
      if (changes.hasSecretPath) return err("secret", ["[redacted]"]);
      const chk = await bytes(
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        1024 * 1024,
        [...seen.keys()].join("\n") + "\n",
      );
      if (chk.over || chk.exitCode !== 0) return err("failed");
      const hits = new Set<string>();
      const objects = parseBatchCheck(chk.body, seen, hits);
      if (typeof objects === "string") return err(objects);
      if (objects.length) {
        const stop = new AbortController();
        const g = gitRunner(
          dir,
          30_000,
          AbortSignal.any([signal, stop.signal]),
          true,
        );
        let failed = false;
        const parser = createBatchParser(objects, (item, body) => {
          const { oid, type, path: p } = item;
          let bad: boolean;
          if (type === "blob") {
            const pinOnly =
              toScanPath(p) === PIN_PATH &&
              changes.pinBlobs.has(oid) &&
              !changes.nonPinBlobs.has(oid);
            bad = scanFileBytes(pinOnly ? PIN_PATH : `/${p}`, body).length > 0;
          } else if (type === "tree") {
            const names = parseTreeNames(body, oid.length / 2);
            if (!names) return false;
            bad = names.some((t) => sec.secretShape(t, true));
          } else {
            const rand = !body.includes(0);
            const parts = body
              .toString("utf8")
              .replaceAll("\0", "")
              .split("\n");
            const skip = rand ? signedCommitBodyLines(parts) : undefined;
            bad = parts.some((t, i) =>
              sec.secretShape(t, rand && !skip?.has(i)),
            );
          }
          const id = oid.slice(0, 7);
          const name = sec.redactPathSecrets(p) || id;
          if (bad && hits.size < 10) hits.add(type === "commit" ? id : name);
          return true;
        });
        const r = await g
          .run(
            "cat-file",
            [...opts, "cat-file", "--batch"],
            objects.map((o) => o.oid).join("\n") + "\n",
            {
              push(s, c) {
                if (s === "stdout" && !failed && !parser.push(c)) {
                  failed = true;
                  stop.abort();
                }
              },
            },
          )
          .catch(() => ({ exitCode: null, timedOut: false }));
        if (failed || r.timedOut || r.exitCode !== 0 || !parser.done())
          return err("failed");
      }
      if (hits.size) return err("secret", [...hits]);
    }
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
