import { tmpdir } from "node:os";
import { join } from "node:path";
import * as io from "../../adapters/fs/durable-io.ts";
import { nodeConfigFiles } from "../../adapters/fs/index.ts";
import * as sec from "../../blocks/agent-config/secrets.ts";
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
  ..."core.fsmonitor=false core.hooksPath=/dev/null core.autocrlf=false core.pager=cat protocol.allow=never submodule.recurse=false gc.auto=0 maintenance.auto=false"
    .split(" ")
    .flatMap((v) => ["-c", v]),
];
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

export function answerSettingsBundle(deviceRoot: string): MeshAnswer["handle"] {
  let cached: {
    dir: string;
    have?: string;
    commit: string;
    branch: string;
    digest: string;
    body: Buffer;
    at: number;
  };
  return async (request, _peer, signal) => {
    const live = () => readLiveMeshNodeConfig(deviceRoot).settings;
    const dir = live();
    if (!dir) return err("off");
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
    const piece = (off: number) =>
      frame(
        {
          commit: cached.commit,
          branch: cached.branch,
          digest: cached.digest,
          size: cached.body.length,
        },
        cached.body.subarray(off, off + MESSAGE_BYTES - 1024),
      );
    if (req.off > 0) {
      const c = cached;
      const stale =
        !c ||
        Date.now() - c.at > 60_000 ||
        c.dir !== dir ||
        c.have !== req.have ||
        c.commit !== req.commit ||
        c.digest !== req.sum ||
        req.off >= c.body.length;
      const now = stale ? undefined : await headOf();
      return now &&
        live() === dir &&
        now.branch === c.branch &&
        now.commit === c.commit
        ? piece(req.off)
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
      if (sp > 0 && COMMIT_SHA.test(l.slice(0, sp)))
        seen.set(l.slice(0, sp), l.slice(sp + 1));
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
        if (type !== "blob" || !oid) continue;
        const p = seen.get(oid) ?? "";
        const b = sec.secretShape(p)
          ? undefined
          : Number(sz) > SETTINGS_BUNDLE_BYTES
            ? "too-large"
            : await bytes(["cat-file", "blob", oid], SETTINGS_BUNDLE_BYTES);
        if (b === "too-large" || (b && b.over)) return err("too-large");
        if (b && b.exitCode !== 0) return err("failed");
        const rand = b && !p.endsWith("bundle.pin.json") && !b.body.includes(0);
        const bad =
          !b ||
          b.body
            .toString("latin1")
            .split("\n")
            .some((t) => sec.secretShape(t, !!rand));
        if (bad && hits.size < 10)
          hits.add(
            sec.secretShape(p) ? "[redacted]" : sec.redactPathSecrets(p),
          );
      }
      if (hits.size) return err("secret", [...hits]);
    }
    const bundle = await bytes(
      ["bundle", "create", "-", ...range],
      SETTINGS_BUNDLE_BYTES,
    );
    if (bundle.over || bundle.exitCode !== 0 || !bundle.body.length)
      return err(bundle.over ? "too-large" : "failed");
    const files = io.createPrivateRunDirectory(tmpdir());
    try {
      nodeConfigFiles(files, { strict: true }).write(
        "b",
        bundle.body,
        undefined,
      );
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
    if (live() !== dir) return err("off");
    cached = {
      dir,
      ...head,
      ...(req.have ? { have: req.have } : {}),
      digest: digest(bundle.body),
      body: bundle.body,
      at: Date.now(),
    };
    return piece(0);
  };
}
