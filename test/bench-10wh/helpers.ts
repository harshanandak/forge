import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  arch,
  cpus,
  loadavg,
  platform,
  tmpdir,
  totalmem,
} from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { bundleCli } from "../../tools/bundle-cli.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const UNBUNDLED_DIST = join(REPO_ROOT, "dist");

export function resolveDaemonEndpoint(
  daemonBin: string,
  deviceRoot: string,
): { readonly address: string; readonly keyPath: string } {
  const protocolPath = resolve(daemonBin, "../../src/assembly/daemon-protocol.js");
  const protocolUrl = pathToFileURL(protocolPath).href;
  const res = spawnSync(
    "node",
    [
      "--input-type=module",
      "-e",
      `import { daemonEndpoint } from ${JSON.stringify(protocolUrl)}; console.log(JSON.stringify(daemonEndpoint(process.argv[1])));`,
      deviceRoot,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (res.status !== 0) {
    throw new Error(`resolveDaemonEndpoint failed: ${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim()) as { address: string; keyPath: string };
}

export interface StatSummary {
  readonly n: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface RunnerMeta {
  readonly platform: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly bunVersion: string;
  readonly cpuModel: string;
  readonly cpuCount: number;
  readonly totalMemMb: number;
  readonly loadAvg: readonly number[];
}

export function runnerMeta(): RunnerMeta {
  const cpuList = cpus();
  const nodeProbe = spawnSync("node", ["-p", "process.version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    platform: platform(),
    arch: arch(),
    nodeVersion: (nodeProbe.stdout ?? "").trim(),
    bunVersion: Bun.version,
    cpuModel: cpuList[0]?.model ?? "unknown",
    cpuCount: cpuList.length,
    totalMemMb: Math.round(totalmem() / (1024 * 1024)),
    loadAvg: loadavg(),
  };
}

export function summarize(samples: readonly number[]): StatSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (fraction: number): number => {
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.floor(sorted.length * fraction)),
    );
    return Number((sorted[idx] ?? 0).toFixed(2));
  };
  return {
    n: sorted.length,
    minMs: Number((sorted[0] ?? 0).toFixed(2)),
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

export function emitBench(suite: string, data: Record<string, unknown>): void {
  process.stdout.write(
    `BENCH ${JSON.stringify({ suite, meta: runnerMeta(), ...data })}\n`,
  );
}

export interface RunResult {
  readonly ms: number;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export function runSync(
  program: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    input?: string;
    timeoutMs?: number;
  },
): RunResult {
  const started = performance.now();
  const result = spawnSync(program, [...args], {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 20_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const ms = performance.now() - started;
  const timedOut =
    (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return {
    ms,
    exitCode: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut,
  };
}

export function runAsync(
  program: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    input?: string;
    timeoutMs?: number;
  },
): Promise<RunResult> {
  return new Promise((resolveRun) => {
    const started = performance.now();
    const child = spawn(program, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? 20_000);
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.once("close", (code) => {
      clearTimeout(timer);
      resolveRun({
        ms: performance.now() - started,
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolveRun({
        ms: performance.now() - started,
        exitCode: -1,
        stdout: "",
        stderr: error.message,
        timedOut,
      });
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

export function createBundledCopy(): {
  readonly root: string;
  readonly forgeBin: string;
  readonly daemonBin: string;
  dispose(): void;
} {
  const root = mkdtempSync(join(tmpdir(), "f10b-"));
  for (const name of ["dist", "templates", "package.json"])
    cpSync(join(REPO_ROOT, name), join(root, name), { recursive: true });
  symlinkSync(
    join(REPO_ROOT, "node_modules"),
    join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  return {
    root,
    forgeBin: join(root, "dist/bin/forge.js"),
    daemonBin: join(root, "dist/bin/forge-daemon.js"),
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export async function prepareBundledPackage() {
  const copy = createBundledCopy();
  await bundleCli(join(copy.root, "dist"));
  return copy;
}

export function baseEnv(deviceRoot: string, gitconfig: string): Record<string, string> {
  const env: Record<string, string> = {
    FORGE_DEVICE_ROOT: deviceRoot,
    FORGE_DEVICE_ID: "bench",
    FORGE_SESSION: "bench",
    FORGE_NO_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitconfig,
  };
  for (const name of [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "TMPDIR",
    "LOCALAPPDATA",
    "APPDATA",
  ]) {
    const val = process.env[name];
    if (val !== undefined) env[name] = val;
  }
  return env;
}

function findSqliteFiles(dir: string): string[] {
  const found: string[] = [];
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findSqliteFiles(full));
    else if (entry.name.endsWith(".sqlite")) found.push(full);
  }
  return found;
}

export interface Workspace {
  readonly base: string;
  readonly project: string;
  readonly device: string;
  readonly env: Record<string, string>;
  readonly sampleIssueId: string;
  readonly lastIssueId: string;
  readonly sqlitePath: string;
  readonly issueCount: number;
  readonly memoryCount: number;
  dispose(): void;
}

export function createWorkspace(options: {
  readonly forgeBin: string;
  readonly issueCount: number;
  readonly memoryCount?: number;
  readonly includeAgentConfig?: boolean;
  readonly extraRootFiles?: number;
  readonly extraNestedFiles?: number;
}): Workspace {
  const base = mkdtempSync(join(tmpdir(), "f10w-"));
  const project = join(base, "p");
  const device = join(base, "d");
  const gitconfig = join(base, "gc");
  mkdirSync(join(project, ".forge"), { recursive: true });
  mkdirSync(device, { recursive: true, mode: 0o700 });
  const blocks: Record<string, unknown> = {
    work: { source: { builtin: "forge/work" }, config: { idPrefix: "bench" } },
    memory: { source: { builtin: "forge/memory" } },
  };
  if (options.includeAgentConfig) {
    blocks["agent-config"] = { source: { builtin: "forge/agent-config" } };
  }
  writeFileSync(
    join(project, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks,
      mcp: { expose: ["issue", "memory"] },
    }),
  );
  writeFileSync(
    gitconfig,
    "[user]\n  name = bench\n  email = bench@example.invalid\n",
  );
  const env = baseEnv(device, gitconfig);
  const gitInit = runSync("git", ["init", "-q", "-b", "main"], {
    cwd: project,
    env,
  });
  if (gitInit.exitCode !== 0) throw new Error(`git init failed: ${gitInit.stderr}`);

  if (options.extraRootFiles && options.extraRootFiles > 0) {
    for (let i = 0; i < options.extraRootFiles; i += 1) {
      writeFileSync(join(project, `file-${String(i).padStart(4, "0")}.txt`), `x${i}\n`);
    }
  }
  if (options.extraNestedFiles && options.extraNestedFiles > 0) {
    for (let i = 0; i < options.extraNestedFiles; i += 1) {
      const dir = join(project, "src", `m-${String(i % 20).padStart(2, "0")}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `f-${i}.ts`), `export const v${i} = ${i};\n`);
    }
  }

  const cliEnv = { ...env, FORGE_DAEMON: "0" };
  const forgeJson = (args: readonly string[]): Record<string, unknown> => {
    const res = runSync("node", [options.forgeBin, ...args, "--json"], {
      cwd: project,
      env: cliEnv,
      timeoutMs: 30_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(`seed ${args.join(" ")} failed (${res.exitCode}): ${res.stdout}\n${res.stderr}`);
    }
    return JSON.parse(res.stdout) as Record<string, unknown>;
  };

  const seedIssues = Math.min(options.issueCount, 3);
  const createdIds: string[] = [];
  for (let i = 1; i <= seedIssues; i += 1) {
    const input: Record<string, unknown> = {
      title: `Seed issue ${i} startup benchmark`,
      body: `Body for issue ${i} with realistic text describing runtime latency and IPC.`,
      labels: i % 2 === 0 ? ["perf", "area:runtime"] : ["task"],
    };
    if (i === 2 && createdIds[0] !== undefined) {
      input.dependsOn = [createdIds[0]];
    }
    const created = forgeJson([
      "issue",
      "create",
      "--input",
      JSON.stringify(input),
    ]);
    const id = (created.result as { id: string }).id;
    createdIds.push(id);
    if (i === 2) {
      forgeJson([
        "issue",
        "comment",
        "--input",
        JSON.stringify({
          id,
          body: "First comment describing observed timing breakdown.",
        }),
      ]);
    }
  }

  const memoryCount = options.memoryCount ?? 5;
  const seedMemory = Math.min(memoryCount, 2);
  const seedMemoryTexts = [
    "Bench memory note alpha about daemon IPC speed startup latency and cache behavior",
    "Architecture observation omega regarding repository detection and file probing",
  ];
  for (let i = 1; i <= seedMemory; i += 1) {
    forgeJson([
      "memory",
      "add",
      "--input",
      JSON.stringify({
        level: "project",
        text: seedMemoryTexts[i - 1] ?? `Distinct memory record ${i}`,
      }),
    ]);
  }

  const sqliteFiles = [
    ...findSqliteFiles(join(project, ".git")),
    ...findSqliteFiles(join(project, ".forge")),
    ...findSqliteFiles(device),
  ];
  const uniqueSqlites = [...new Set(sqliteFiles)];
  const findDbFor = (predicate: (r: { key: string; body: string }) => boolean): string | undefined => {
    for (const file of uniqueSqlites) {
      let db: Database | undefined;
      try {
        db = new Database(file, { readonly: true });
        const rows = db
          .query("SELECT key, body FROM state_records")
          .all() as Array<{ key: string; body: string }>;
        if (rows.some(predicate)) return file;
      } catch {
      } finally {
        db?.close();
      }
    }
    return undefined;
  };

  const templateId = createdIds[1] ?? createdIds[0]!;
  const templateNum = templateId.slice(templateId.lastIndexOf("-") + 1);
  const templateWorkId = `work-${templateNum}`;
  const displayPrefix = templateId.slice(0, templateId.lastIndexOf("-") + 1);
  const issueDbPath = findDbFor((r) => r.key === `issue:${templateWorkId}`);
  const memoryDbPath = findDbFor((r) => r.body.includes("Bench memory note alpha"));
  const sqlitePath = issueDbPath ?? uniqueSqlites[0];
  if (sqlitePath === undefined) {
    throw new Error("Could not locate seeded SQLite database");
  }

  let lastIssueId = createdIds[createdIds.length - 1] ?? "";
  if (options.issueCount > seedIssues) {
    if (issueDbPath === undefined) {
      throw new Error(`Could not find DB with issue:${templateWorkId} among: ${uniqueSqlites.join(", ")}`);
    }
    const db = new Database(issueDbPath);
    try {
      const sampleRows = db
        .query("SELECT namespace, key, revision, body FROM state_records")
        .all() as Array<{ namespace: string; key: string; revision: number; body: string }>;
      const issueRow = sampleRows.find((r) => r.key === `issue:${templateWorkId}`)!;
      const commentRow = sampleRows.find((r) => r.key.startsWith(`comment:${templateWorkId}:`));
      const depRow = sampleRows.find((r) => r.key.startsWith(`link:${templateWorkId}:`));
      const allocRows = db
        .query("SELECT namespace, key FROM state_allocation_keys")
        .all() as Array<{ namespace: string; key: string }>;
      const templateAlloc = allocRows.find((a) => a.key.includes(templateWorkId));

      const insertRecord = db.query(
        "INSERT OR REPLACE INTO state_records (namespace, key, revision, body) VALUES (?, ?, ?, ?)",
      );
      const insertAlloc = db.query(
        "INSERT OR IGNORE INTO state_allocation_keys (namespace, key) VALUES (?, ?)",
      );

      db.exec("BEGIN");
      try {
        const baseNum = Number(templateNum);
        const firstWorkId = `work-${createdIds[0]!.slice(createdIds[0]!.lastIndexOf("-") + 1)}`;
        for (let n = seedIssues + 1; n <= options.issueCount; n += 1) {
          const newWorkId = `work-${n}`;
          const newDisplayId = `${displayPrefix}${n}`;
          const newKey = issueRow.key.replaceAll(templateWorkId, newWorkId);
          const parsed = JSON.parse(issueRow.body) as Record<string, unknown>;
          parsed.id = newWorkId;
          parsed.title = `Bench issue ${n} runtime measurement`;
          parsed.body = `Synthetic benchmark issue ${n} with comments and dependency metadata.`;
          if (Array.isArray(parsed.dependsOn)) {
            parsed.dependsOn = n % 5 === 0 ? [firstWorkId] : [];
          }
          if (Array.isArray(parsed.comments)) {
            parsed.comments =
              n % 3 === 0
                ? [
                    {
                      id: `${newWorkId}-c1`,
                      body: `Comment on ${newWorkId} verifying comment decoding cost`,
                      author: "bench",
                      createdAt: "2026-12-01T00:00:00.000Z",
                    },
                  ]
                : [];
          }
          if (typeof parsed.status === "string") {
            parsed.status = n % 10 === 0 ? "closed" : "open";
          }
          insertRecord.run(
            issueRow.namespace,
            newKey,
            1,
            JSON.stringify(parsed),
          );
          if (templateAlloc) {
            insertAlloc.run(
              templateAlloc.namespace,
              templateAlloc.key.replaceAll(templateWorkId, newWorkId),
            );
          }
          if (commentRow && n % 3 === 0) {
            const cKey = commentRow.key.replaceAll(templateWorkId, newWorkId);
            const cBody = commentRow.body.replaceAll(templateWorkId, newWorkId);
            insertRecord.run(commentRow.namespace, cKey, 1, cBody);
          }
          if (depRow && n % 5 === 0) {
            const dKey = depRow.key.replaceAll(templateWorkId, newWorkId);
            const dBody = depRow.body.replaceAll(templateWorkId, newWorkId);
            insertRecord.run(depRow.namespace, dKey, 1, dBody);
          }
          lastIssueId = newDisplayId;
        }
        const floorAlloc = allocRows.find((a) =>
          a.key.startsWith("allocation:") && a.key.includes("issue"),
        );
        if (floorAlloc) {
          const floorRow = db
            .query("SELECT namespace, key, revision, body FROM state_records WHERE namespace=? AND key=?")
            .get(floorAlloc.namespace, floorAlloc.key) as
            | { namespace: string; key: string; revision: number; body: string }
            | null;
          if (floorRow) {
            const fBody = JSON.parse(floorRow.body) as Record<string, unknown>;
            for (const k of Object.keys(fBody)) {
              if (fBody[k] === baseNum || fBody[k] === seedIssues) {
                fBody[k] = options.issueCount;
              }
            }
            insertRecord.run(
              floorRow.namespace,
              floorRow.key,
              floorRow.revision + 1,
              JSON.stringify(fBody),
            );
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  }

  if (memoryCount > seedMemory) {
    if (memoryDbPath === undefined) {
      throw new Error(`Could not find DB with memory note among: ${uniqueSqlites.join(", ")}`);
    }
    const db = new Database(memoryDbPath);
    try {
      const sampleRows = db
        .query("SELECT namespace, key, revision, body FROM state_records")
        .all() as Array<{ namespace: string; key: string; revision: number; body: string }>;
      const memoryRow = sampleRows.find((r) => r.body.includes("Bench memory note alpha"))!;
      const insertMem = db.query(
        "INSERT OR REPLACE INTO state_records (namespace, key, revision, body) VALUES (?, ?, ?, ?)",
      );
      const idMatch = /(\d+)$/.exec(memoryRow.key);
      const keyPrefix = idMatch
        ? memoryRow.key.slice(0, idMatch.index)
        : `${memoryRow.key}-`;
      db.exec("BEGIN");
      try {
        for (let m = seedMemory + 1; m <= memoryCount; m += 1) {
          const newKey = `${keyPrefix}${m}`;
          const parsed = JSON.parse(memoryRow.body) as Record<string, unknown>;
          if (typeof parsed.id === "string") {
            parsed.id = parsed.id.replace(/\d+$/, String(m));
          }
          if (typeof parsed.text === "string") {
            parsed.text = `Bench memory note ${m} about ${m % 7 === 0 ? "speed latency daemon" : "architecture workflow verification"} item ${m}`;
          }
          insertMem.run(memoryRow.namespace, newKey, 1, JSON.stringify(parsed));
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  }

  return {
    base,
    project,
    device,
    env,
    sampleIssueId: createdIds[0]!,
    lastIssueId,
    sqlitePath,
    issueCount: options.issueCount,
    memoryCount,
    dispose() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

export interface RunningDaemon {
  readonly child: ChildProcess;
  readonly address: string;
  readonly keyPath: string;
  stop(): Promise<void>;
}

export async function startDaemon(
  daemonBin: string,
  env: Record<string, string>,
  cwd: string,
): Promise<RunningDaemon> {
  const endpoint = resolveDaemonEndpoint(daemonBin, env.FORGE_DEVICE_ROOT!);
  const child = spawn("node", [daemonBin], {
    cwd,
    env: { ...env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`daemon exited early (${child.exitCode}): ${stderr}`);
    }
    if (existsSync(endpoint.keyPath)) {
      return {
        child,
        address: endpoint.address,
        keyPath: endpoint.keyPath,
        async stop() {
          if (child.exitCode === null) {
            child.kill();
            await new Promise<void>((res) => {
              const t = setTimeout(res, 2000);
              child.once("exit", () => {
                clearTimeout(t);
                res();
              });
            });
          }
        },
      };
    }
    await Bun.sleep(25);
  }
  child.kill();
  const keys = existsSync(env.FORGE_DEVICE_ROOT!)
    ? readdirSync(env.FORGE_DEVICE_ROOT!).join(",")
    : "missing";
  throw new Error(`daemon did not publish ${endpoint.keyPath} within 10s (dir: ${keys}): ${stderr}`);
}

export function writeRecorderScript(dir: string): string {
  const path = join(dir, "recorder.mjs");
  const code = `
import fs from "node:fs";
import cp from "node:child_process";
import net from "node:net";
import { registerHooks, syncBuiltinESMExports } from "node:module";

const counts = {
  modulesLoaded: 0,
  uniqueModules: 0,
  statSync: 0,
  lstatSync: 0,
  readdirSync: 0,
  realpathSync: 0,
  readFileSync: 0,
  openSync: 0,
  existsSync: 0,
  spawns: 0,
  spawnCommands: [],
  netConnects: 0,
  netBytesWritten: 0,
  netBytesRead: 0,
  netChunksRead: 0,
};
const seenModules = new Set();
registerHooks({
  load(url, context, next) {
    counts.modulesLoaded += 1;
    seenModules.add(url);
    return next(url, context);
  },
});

const wrap = (obj, name, key) => {
  const orig = obj[name];
  if (typeof orig !== "function") return;
  obj[name] = function (...args) {
    counts[key] += 1;
    return orig.apply(this, args);
  };
};
wrap(fs, "statSync", "statSync");
wrap(fs, "lstatSync", "lstatSync");
wrap(fs, "readdirSync", "readdirSync");
wrap(fs, "realpathSync", "realpathSync");
wrap(fs, "readFileSync", "readFileSync");
wrap(fs, "openSync", "openSync");
wrap(fs, "existsSync", "existsSync");

for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const orig = cp[name];
  if (typeof orig !== "function") continue;
  cp[name] = function (file, args, ...rest) {
    counts.spawns += 1;
    if (counts.spawnCommands.length < 30) {
      const list = Array.isArray(args) ? args.slice(0, 6).map(String) : [];
      counts.spawnCommands.push([String(file), ...list]);
    }
    return orig.call(this, file, args, ...rest);
  };
}

const origConnect = net.connect;
net.connect = function (...args) {
  counts.netConnects += 1;
  const sock = origConnect.apply(this, args);
  const origWrite = sock.write.bind(sock);
  sock.write = function (chunk, ...rest) {
    if (chunk !== undefined) {
      counts.netBytesWritten += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
    }
    return origWrite(chunk, ...rest);
  };
  sock.on("data", (chunk) => {
    counts.netChunksRead += 1;
    counts.netBytesRead += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
  });
  return sock;
};

syncBuiltinESMExports();

process.on("exit", () => {
  counts.uniqueModules = seenModules.size;
  process.stderr.write("RECORDER:" + JSON.stringify(counts) + "\\n");
});
`;
  writeFileSync(path, code);
  return path;
}

export function parseRecorder(stderr: string): Record<string, unknown> | undefined {
  const line = stderr
    .split(/\r?\n/)
    .find((entry) => entry.startsWith("RECORDER:"));
  if (!line) return undefined;
  return JSON.parse(line.slice("RECORDER:".length)) as Record<string, unknown>;
}

export function roundSamples(
  count: number,
  cases: ReadonlyArray<{ readonly name: string; readonly run: () => RunResult }>,
): Record<string, { readonly stats: StatSummary; readonly exitCodes: readonly (number | null)[] }> {
  const buckets = new Map<string, number[]>();
  const codes = new Map<string, (number | null)[]>();
  for (const c of cases) {
    buckets.set(c.name, []);
    codes.set(c.name, []);
  }
  for (const c of cases) {
    c.run();
  }
  for (let round = 0; round < count; round += 1) {
    const order = round % 2 === 0 ? cases : [...cases].reverse();
    for (const c of order) {
      const res = c.run();
      buckets.get(c.name)!.push(res.ms);
      codes.get(c.name)!.push(res.exitCode);
    }
  }
  const out: Record<string, { readonly stats: StatSummary; readonly exitCodes: readonly (number | null)[] }> = {};
  for (const c of cases) {
    out[c.name] = {
      stats: summarize(buckets.get(c.name)!),
      exitCodes: codes.get(c.name)!,
    };
  }
  return out;
}
