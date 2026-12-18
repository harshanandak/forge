import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { SHARING_ORIGIN } from "../../../../src/assembly/report-sharing.ts";
import { withDeviceReportState } from "../fixtures.ts";

const DAY_MS = 86_400_000;
export const SENDER_NOW = Date.UTC(2026, 11, 3, 12 * 3_600_000);
export const CLOSED_DAY = Math.floor(SENDER_NOW / DAY_MS) - 1;
export const SENDER_SECRET = "A".repeat(43);
const NS = "~builtin/forge-report-sharing-v2";
const actor = { kind: "human", id: "sender-packed-fixture" } as const;
export type SeedVariant = "ready" | "off" | "legacy" | "stale";

export async function seedSenderDevice(device: string, variant: SeedVariant) {
  const midnight = new Date(CLOSED_DAY * DAY_MS).toISOString();
  const os = "linux";
  const row = {
    fingerprint: "fp1:" + "1".repeat(64),
    kind: "bug",
    count: 1,
    firstSeen: midnight,
    lastSeen: midnight,
    forgeVersion: "0.0.17",
    os,
    harness: "cli",
    op: "unknown",
    code: "unknown",
  };
  const ready = variant !== "off";
  const policy = {
    enabled: ready,
    policyVersion: 2,
    origin: SHARING_ORIGIN,
    consentAt: CLOSED_DAY * DAY_MS + 3_600_000,
    consentDigest: `sha256:${"a".repeat(64)}`,
    ...(ready ? { confirmation: "attended-code" } : {}),
  };
  const policyEntry = { key: "policy", expectRevision: 0, value: policy };
  const clockEntry = {
    key: "clock",
    expectRevision: 0,
    value: { version: 1, epoch: 1, day: CLOSED_DAY },
  };
  await withDeviceReportState(device, async (state) => {
    const owner = (await state.open(true))!;
    owner.putMany(
      NS,
      ready ? [policyEntry, clockEntry] : [policyEntry],
      actor,
      {
        private: [
          {
            key: "identity",
            epoch: variant === "stale" ? 2 : 1,
            value: ready
              ? { secret: SENDER_SECRET, startDay: CLOSED_DAY }
              : null,
          },
          {
            key: "pending",
            epoch: 1,
            value: ready ? [{ day: CLOSED_DAY, rows: [row] }] : null,
          },
        ],
      },
    );
    if (variant === "legacy")
      owner.putMany(
        "~builtin/forge-report-sharing-v1",
        [{ key: "policy", expectRevision: 0, value: { enabled: true } }],
        actor,
      );
  });
}

export async function readSenderState(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    const pending = owner?.getPrivate(NS, "pending")?.value;
    return {
      sender: owner?.get(NS, "sender"),
      frozen: owner?.getPrivate(NS, "frozen"),
      pendingDays: Array.isArray(pending)
        ? pending.map((d) => (d as { day: number }).day)
        : [],
    };
  });
}

export const preloadSource = `
import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
const { FORGE_SENDER_TEST_REQUESTS: logFile, FORGE_SENDER_TEST_INFO: infoFile, FORGE_SENDER_TEST_RELEASE: releaseFile, FORGE_SENDER_TEST_MODE: mode } = process.env;
const preloadDateNow = Date.now();
const preloadPerf = performance.now();
const preloadTimeOrigin = performance.timeOrigin;
const preloadAt = preloadTimeOrigin + preloadPerf;
const now = Number(process.env.FORGE_SENDER_TEST_NOW);
if (now > 0) Date.now = () => now;
const writePhase = (event) => {
  if (mode === "stall" && infoFile) appendFileSync(infoFile, JSON.stringify({ event, at: performance.timeOrigin + performance.now(), perf: performance.now() }) + String.fromCharCode(10));
};
globalThis.senderTestPhase = writePhase;
if (mode === "stall") process.once("exit", () => writePhase("exit"));
if (infoFile) appendFileSync(infoFile, JSON.stringify({ event: "preload", argv: process.argv.slice(2), pid: process.pid, ipc: typeof process.send === "function", stdinTTY: process.stdin.isTTY ?? null, stdoutTTY: process.stdout.isTTY ?? null, timeOrigin: preloadTimeOrigin, dateNow: preloadDateNow, perf: preloadPerf, at: preloadAt }) + "\\n");
globalThis.senderTestHttpsRequest = (url, options, cb) => {
  const req = new EventEmitter();
  let body = "";
  req.end = (chunk) => { if (chunk) body += String(chunk); void serve(); };
  async function serve() {
    const parsed = JSON.parse(body);
    const digest = createHash("sha256").update(body).digest("hex");
    if (logFile) appendFileSync(logFile, JSON.stringify({ url: String(url), method: options.method, day: parsed.day, digest }) + "\\n");
    const signal = options.signal;
    signal?.addEventListener("abort", () => { writePhase("postAbort"); req.emit("error", new Error("aborted")); }, { once: true });
    if (mode === "stall") {
      const hold = setInterval(() => undefined, 1_000);
      signal?.addEventListener("abort", () => clearInterval(hold), { once: true });
      return;
    }
    while (!existsSync(releaseFile)) { if (signal?.aborted) return; await new Promise((r) => setTimeout(r, 10)); }
    if (signal?.aborted) return;
    const res = new Readable({ read() {} });
    res.statusCode = 200; res.headers = { "content-type": "application/json", "x-forge-field-reports": "forge.field-reports/1" };
    res.push(JSON.stringify({ day: parsed.day, digest })); res.push(null); cb(res);
  }
  return req;
};
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (mode === "stall" && url.endsWith("/src/assembly/report-sender.js")) {
    const source = Buffer.from(loaded.source).toString();
    const needle = "export async function runReportSender(deviceRoot, options = {}) {";
    if (!source.includes(needle)) throw new Error("sender phase hook missing sender seam");
    const insertion = needle + String.fromCharCode(10) + "    globalThis.senderTestPhase('senderStart');";
    return { ...loaded, source: source.replace(needle, insertion) };
  }
  if (!url.endsWith("/adapters/http/index.js")) return loaded;
  const source = Buffer.from(loaded.source).toString();
  const needle = 'import { request as httpsRequest } from "node:https";';
  if (!source.includes(needle)) throw new Error("sender test hook missing https seam");
  return { ...loaded, source: source.replace(needle, "const httpsRequest = globalThis.senderTestHttpsRequest;") };
} });
`;

export const parentSource = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [node, entry, device, preload, pidFile] = process.argv.slice(2);
const child = spawn(node, ["--import", preload, entry, device], { cwd: device, detached: true, env: { ...process.env }, shell: false, stdio: "ignore", windowsHide: true });
writeFileSync(pidFile, String(child.pid));
child.unref();
`;

export const launcherSource = `
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [modulePath, device, resultFile] = process.argv.slice(2);
const mod = await import(pathToFileURL(modulePath).href);
let starts = 0;
const launcher = mod.createReportSenderLauncher(undefined, { start: () => { starts += 1; return Promise.resolve(); } });
const env = { DO_NOT_TRACK: "0", GITHUB_TOKEN: "sender-packed-secret-marker", LANG: "en_US.UTF-8", LC_ALL: "C", NODE_OPTIONS: "--require=observer-marker", PATH: "observer-marker", SystemRoot: "system-root-fixture", WINDIR: "windows-dir-fixture" };
const prepared = launcher.prepare(device, env);
const argv = prepared?.argv ?? null;
const preparedEnv = prepared?.options.env ?? null;
prepared?.close();
const started = await launcher.launch(device, env);
writeFileSync(resultFile, JSON.stringify({ argv, env: preparedEnv, started, starts, stdinTTY: process.stdin.isTTY ?? null }));
`;

export function senderWorkspace(f: {
  root: string;
  node: string;
  installed: string;
}) {
  const windows = process.platform === "win32";
  const work = dirname(f.root);
  const runtimeDir = join(work, "runtime Ω node");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const spacedNode = join(runtimeDir, basename(f.node));
  if (windows) fs.copyFileSync(f.node, spacedNode);
  else fs.symlinkSync(f.node, spacedNode);
  const packageLink = join(work, "package Ω forge");
  fs.symlinkSync(f.installed, packageLink, windows ? "junction" : "dir");
  const files = join(work, "files Ω sender");
  fs.mkdirSync(files, { recursive: true });
  fs.writeFileSync(join(files, "preload.mjs"), preloadSource);
  fs.writeFileSync(join(files, "parent.mjs"), parentSource);
  fs.writeFileSync(join(files, "launcher.mjs"), launcherSource);
  return {
    work,
    spacedNode,
    entry: join(packageLink, "dist", "bin", "forge-report-sender.js"),
    preload: join(files, "preload.mjs"),
    parent: join(files, "parent.mjs"),
    launcher: join(files, "launcher.mjs"),
    launcherModule: join(
      f.installed,
      "dist",
      "src",
      "assembly",
      "report-sender-launch.js",
    ),
    device: (label: string) => join(work, `device ${label} Ω`),
  };
}

export function senderRun(
  f: { env: Record<string, string | undefined> },
  w: ReturnType<typeof senderWorkspace>,
  label: string,
  mode: string,
  extra: Record<string, string> = {},
) {
  const device = w.device(label);
  const dir = join(w.work, `run ${label} Ω`);
  fs.mkdirSync(dir, { recursive: true });
  const requests = join(dir, "requests.log");
  const release = join(dir, "release");
  const info = join(dir, "info.log");
  const env: Record<string, string | undefined> = {
    ...f.env,
    ...extra,
    FORGE_SENDER_TEST_MODE: mode,
    FORGE_SENDER_TEST_NOW: String(SENDER_NOW),
    FORGE_SENDER_TEST_REQUESTS: requests,
    FORGE_SENDER_TEST_RELEASE: release,
    FORGE_SENDER_TEST_INFO: info,
  };
  delete env.NODE_OPTIONS;
  return { device, requests, release, info, env };
}

export async function runSenderChild(
  w: ReturnType<typeof senderWorkspace>,
  run: ReturnType<typeof senderRun>,
) {
  const started = performance.now();
  const spawnAt = performance.timeOrigin + started;
  return await new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    elapsed: number;
    spawnAt: number;
    closeAt: number;
  }>((resolve, reject) => {
    const child = spawn(
      w.spacedNode,
      ["--import", pathToFileURL(w.preload).href, w.entry, run.device],
      { cwd: run.device, env: run.env, shell: false, windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill(), 12_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout,
        stderr,
        elapsed: performance.now() - started,
        spawnAt,
        closeAt: performance.timeOrigin + performance.now(),
      });
    });
  });
}

export async function waitFor(check: () => boolean, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for fixture");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function jsonLines(path: string): Record<string, unknown>[] {
  if (!fs.existsSync(path)) return [];
  const text = fs.readFileSync(path, "utf8").trim();
  const lines = text ? text.split("\n") : [];
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}
