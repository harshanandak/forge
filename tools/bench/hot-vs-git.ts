import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cpus, homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitExecutable } from "../git-executable.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};
const runs = Number(flag("--runs") ?? 21);
const calls = Number(flag("--calls") ?? 30);
const maxBusy = Number(flag("--max-busy") ?? 25);
const shimExe = flag("--shim");
const jsonOut = flag("--json");
const dist = resolve(import.meta.dirname, "../../dist");
const forgeBin = join(dist, "bin/forge.js");
const phasesScript = resolve(import.meta.dirname, "hot-phases.mjs");
const windows = process.platform === "win32";
const git = gitExecutable();
const pipePath = windows
  ? `\\\\.\\pipe\\forge-bench-${process.pid}`
  : join(tmpdir(), `forge-bench-${process.pid}.sock`);

function busyPercent(windowMs = 1000): number {
  const snapshot = () =>
    cpus().reduce(
      (sum, cpu) => {
        const t = cpu.times;
        return {
          idle: sum.idle + t.idle,
          total: sum.total + t.idle + t.user + t.sys + t.nice + t.irq,
        };
      },
      { idle: 0, total: 0 },
    );
  const before = snapshot();
  const until = Date.now() + windowMs;
  while (Date.now() < until)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  const after = snapshot();
  const total = after.total - before.total;
  return total === 0 ? 0 : (100 * (total - (after.idle - before.idle))) / total;
}

const folder = mkdtempSync(
  join(flag("--root") ?? tmpdir(), "forge-hot-bench-"),
);
const project = join(folder, "project");
mkdirSync(join(project, ".forge"), { recursive: true });
writeFileSync(
  join(project, ".forge/config.yaml"),
  [
    "schemaVersion: forge.config/1",
    "blocks:",
    "  work:",
    "    source:",
    "      builtin: forge/work",
    "  memory:",
    "    source:",
    "      builtin: forge/memory",
    "",
  ].join("\n"),
);
writeFileSync(
  join(folder, "gitconfig"),
  "[user]\n  name = bench\n  email = bench@example.invalid\n",
);
const env: Record<string, string> = {
  FORGE_DEVICE_ROOT: join(folder, "device"),
  FORGE_DEVICE_ID: "bench",
  FORGE_SESSION: "bench",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(folder, "gitconfig"),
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
])
  if (process.env[name] !== undefined) env[name] = process.env[name];

const knownPaths = [
  [folder, "<bench>"],
  [resolve(import.meta.dirname, "../.."), "<repo>"],
  [homedir(), "<home>"],
] as const;
function redactPaths(text: string): string {
  let redacted = text;
  for (const [path, label] of knownPaths)
    for (const form of new Set([path, path.replaceAll("\\", "/")]))
      redacted = redacted.replaceAll(form, label);
  return redacted;
}
interface Sample {
  readonly ms: number;
  readonly stdout: string;
}
function exec(program: string, args: readonly string[]): Sample {
  const started = performance.now();
  const result = spawnSync(program, args, {
    cwd: project,
    env,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  const ms = performance.now() - started;
  if (result.error || result.status !== 0)
    throw new Error(
      redactPaths(
        `${program} ${args.join(" ")} failed (${result.status}): ${result.error?.message ?? result.stderr}\n${result.stdout}`,
      ),
    );
  return { ms, stdout: result.stdout };
}
const node = (args: readonly string[]) => exec(process.execPath, args);
const forge = (args: readonly string[]) => node([forgeBin, ...args]);

exec(git, ["init", "-q", "-b", "main"]);
const sh = windows
  ? resolve(
      spawnSync(git, ["--exec-path"], { encoding: "utf8" }).stdout.trim(),
      "../../../bin/sh.exe",
    )
  : "/bin/sh";
let issueId = "";
for (let n = 0; n < 20; n += 1) {
  const created = JSON.parse(
    forge([
      "issue",
      "create",
      "--input",
      JSON.stringify({ title: `seed ${n}`, body: `body ${n}` }),
    ]).stdout,
  ) as { result: { id: string } };
  issueId = created.result.id;
  mkdirSync(join(project, "issues"), { recursive: true });
  writeFileSync(
    join(project, "issues", `${created.result.id}.md`),
    `# seed ${n}\n\nbody ${n}\n`,
  );
}
forge([
  "memory",
  "add",
  "--input",
  JSON.stringify({ level: "project", text: "bench note about speed" }),
]);
exec(git, ["add", "-A"]);
exec(git, ["commit", "-q", "-m", "seed"]);
const issueFile = `issues/${issueId}.md`;
const script = (name: string, body: string): string => {
  const path = join(folder, `${name}.sh`);
  writeFileSync(path, `#!/bin/sh\nset -e\n${body}\n`);
  return path;
};
const listScript = script(
  "issue-list",
  "git ls-tree --name-only HEAD issues/ | head -n 50",
);
const showScript = script("issue-show", `git show "HEAD:${issueFile}"`);
const statusScript = script(
  "status",
  "git rev-parse --abbrev-ref HEAD\ngit status --porcelain\ngit log -n 5 --format='%h %s'",
);
const searchScript = script(
  "memory-search",
  "git grep -n -i speed HEAD -- . || true",
);

const ipcServer = join(folder, "ipc-server.mjs");
writeFileSync(
  ipcServer,
  [
    'import { createServer } from "node:net";',
    "const path = process.argv[2];",
    'const reply = JSON.stringify({ ok: true, op: "issue.show", result: { id: "x", title: "t" } }) + "\\n";',
    'createServer((socket) => { socket.once("data", () => socket.end(reply)); }).listen(path, () => process.stdout.write("ready\\n"));',
    "",
  ].join("\n"),
);
const ipcClient = join(folder, "ipc-client.mjs");
writeFileSync(
  ipcClient,
  [
    'import { connect } from "node:net";',
    "const socket = connect(process.argv[2]);",
    'socket.on("connect", () => socket.write(JSON.stringify({ argv: process.argv.slice(3), cwd: process.cwd() }) + "\\n"));',
    'socket.on("data", (chunk) => { process.stdout.write(chunk); if (chunk.at(-1) === 10) socket.destroy(); });',
    "",
  ].join("\n"),
);
const server = spawn(process.execPath, [ipcServer, pipePath], {
  stdio: ["ignore", "pipe", "inherit"],
  windowsHide: true,
});
await new Promise<void>((done, fail) => {
  server.stdout.once("data", () => done());
  server.once("exit", (code) => fail(new Error(`ipc server exited ${code}`)));
});

interface Case {
  readonly group: string;
  readonly name: string;
  readonly run: () => Sample;
}
const bunPath = spawnSync(windows ? "where" : "which", ["bun"], {
  encoding: "utf8",
})
  .stdout.split(/\r?\n/)[0]
  ?.trim();
const cases: Case[] = [
  { group: "floor", name: "node -e 0", run: () => node(["-e", "0"]) },
  ...(bunPath
    ? [
        {
          group: "floor",
          name: "bun -e 0",
          run: () => exec(bunPath, ["-e", "0"]),
        },
      ]
    : []),
  {
    group: "floor",
    name: "git --version",
    run: () => exec(git, ["--version"]),
  },
  { group: "floor", name: "sh -c true", run: () => exec(sh, ["-c", "true"]) },
  {
    group: "shim",
    name: "node ipc client",
    run: () => node([ipcClient, pipePath, "issue", "show"]),
  },
  ...(bunPath
    ? [
        {
          group: "shim",
          name: "bun ipc client",
          run: () => exec(bunPath, [ipcClient, pipePath, "issue", "show"]),
        },
      ]
    : []),
  ...(shimExe && existsSync(shimExe)
    ? [
        {
          group: "shim",
          name: "native ipc client",
          run: () => exec(shimExe, [pipePath, "issue", "show"]),
        },
      ]
    : []),
  { group: "forge", name: "forge --version", run: () => forge(["--version"]) },
  {
    group: "forge",
    name: "forge issue list",
    run: () => forge(["issue", "list", "--limit", "50"]),
  },
  {
    group: "forge",
    name: "forge issue show",
    run: () => forge(["issue", "show", issueId]),
  },
  {
    group: "forge",
    name: "forge issue ready",
    run: () => forge(["issue", "ready"]),
  },
  {
    group: "forge",
    name: "forge memory search",
    run: () =>
      forge([
        "memory",
        "search",
        "--input",
        JSON.stringify({ level: "project", query: "speed" }),
      ]),
  },
  {
    group: "git",
    name: "git ls-tree (list)",
    run: () => exec(git, ["ls-tree", "--name-only", "HEAD", "issues/"]),
  },
  {
    group: "git",
    name: "git show (show)",
    run: () => exec(git, ["show", `HEAD:${issueFile}`]),
  },
  {
    group: "git",
    name: "git status --porcelain",
    run: () => exec(git, ["status", "--porcelain"]),
  },
  {
    group: "git",
    name: "git grep (search)",
    run: () => exec(git, ["grep", "-n", "-i", "speed", "HEAD", "--", "."]),
  },
  {
    group: "script",
    name: "sh issue-list.sh",
    run: () => exec(sh, [listScript]),
  },
  {
    group: "script",
    name: "sh issue-show.sh",
    run: () => exec(sh, [showScript]),
  },
  {
    group: "script",
    name: "sh status.sh (3 git)",
    run: () => exec(sh, [statusScript]),
  },
  {
    group: "script",
    name: "sh memory-search.sh",
    run: () => exec(sh, [searchScript]),
  },
];

const quantile = (values: readonly number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
};

const busyBefore = busyPercent();
if (busyBefore > maxBusy) {
  server.kill();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  console.error(
    `CPU busy ${busyBefore.toFixed(0)}% > ${maxBusy}%; refusing to record. Pass --max-busy to override.`,
  );
  process.exit(2);
}

const times = new Map<string, number[]>(cases.map((c) => [c.name, []]));
for (const c of cases) c.run();
for (let round = 0; round < runs; round += 1) {
  const order = round % 2 === 0 ? cases : [...cases].reverse();
  for (const c of order) times.get(c.name)!.push(c.run().ms);
}

interface Phases {
  bootMs: number;
  modulesMs: number;
  composeMs: number;
  workMs: number;
  closeMs: number;
  exitCode: number;
}
const phaseCommands: Record<string, readonly string[]> = {
  "issue list": ["issue", "list", "--limit", "50"],
  "issue show": ["issue", "show", issueId],
  "memory search": [
    "memory",
    "search",
    "--input",
    JSON.stringify({ level: "project", query: "speed" }),
  ],
};
const phases = new Map<string, Phases[]>();
const phaseWall = new Map<string, number[]>();
for (const [name, args] of Object.entries(phaseCommands)) {
  const list: Phases[] = [];
  const walls: number[] = [];
  for (let n = 0; n <= Math.min(runs, 11); n += 1) {
    const sample = node([phasesScript, "cold", "--", ...args]);
    if (n === 0) continue;
    const phase = JSON.parse(sample.stdout) as Phases;
    if (phase.exitCode !== 0)
      throw new Error(`forge ${args.join(" ")} exited ${phase.exitCode}`);
    list.push(phase);
    walls.push(sample.ms);
  }
  phases.set(name, list);
  phaseWall.set(name, walls);
}

const warm = new Map<string, Record<string, number>>();
for (const [name, args] of Object.entries(phaseCommands)) {
  const row: Record<string, number> = {};
  for (const [label, mode, singleFlight] of [
    ["reuse (long-lived host)", "reuse", false],
    ["reuse (single flight)", "reuse", true],
    ["recompose (single flight)", "recompose", true],
  ] as const) {
    const report = JSON.parse(
      node([
        phasesScript,
        mode,
        "--calls",
        String(calls),
        ...(singleFlight ? ["--single-flight"] : []),
        "--",
        ...args,
      ]).stdout,
    ) as { perCallMs: number[] };
    row[`${label} p50`] = quantile(report.perCallMs, 0.5);
    row[`${label} p95`] = quantile(report.perCallMs, 0.95);
  }
  warm.set(name, row);
}
const busyAfter = busyPercent();
server.kill();
rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
if (busyAfter > maxBusy) {
  console.error(
    `CPU busy ${busyAfter.toFixed(0)}% > ${maxBusy}% after measuring; refusing to record. Pass --max-busy to override.`,
  );
  process.exit(2);
}

const fmt = (n: number) => n.toFixed(0);
const lines: string[] = [];
lines.push(
  `Hot CLI vs git on ${process.platform}, Node ${process.versions.node}, ${cpus().length} CPUs; ${runs} interleaved runs after one warm-up; CPU busy ${busyBefore.toFixed(0)}% before, ${busyAfter.toFixed(0)}% after.`,
  "",
  "| Group | Case | p50 ms | p95 ms | min ms |",
  "| ----- | ---- | -----: | -----: | -----: |",
);
for (const c of cases) {
  const t = times.get(c.name)!;
  lines.push(
    `| ${c.group} | ${c.name} | ${fmt(quantile(t, 0.5))} | ${fmt(quantile(t, 0.95))} | ${fmt(Math.min(...t))} |`,
  );
}
lines.push(
  "",
  "Cold forge phase breakdown (median ms; wall = spawn to exit):",
  "",
  "| Command | wall | node boot | module load | compose | work | close | exit+other |",
  "| ------- | ---: | --------: | ----------: | ------: | ---: | ----: | ---------: |",
);
for (const [name, list] of phases) {
  const m = (key: keyof Phases) =>
    quantile(
      list.map((p) => p[key]),
      0.5,
    );
  const wall = quantile(phaseWall.get(name)!, 0.5);
  const inside =
    m("bootMs") + m("modulesMs") + m("composeMs") + m("workMs") + m("closeMs");
  lines.push(
    `| ${name} | ${fmt(wall)} | ${fmt(m("bootMs"))} | ${fmt(m("modulesMs"))} | ${fmt(m("composeMs"))} | ${fmt(m("workMs"))} | ${fmt(m("closeMs"))} | ${fmt(wall - inside)} |`,
  );
}
lines.push(
  "",
  `Warm in-process per-call cost (${calls} calls after one warm-up; ms):`,
  "",
);
const warmKeys = Object.keys([...warm.values()][0]!);
lines.push(
  `| Command | ${warmKeys.join(" | ")} |`,
  `| ------- | ${warmKeys.map(() => "---:").join(" | ")} |`,
);
for (const [name, row] of warm)
  lines.push(`| ${name} | ${warmKeys.map((k) => fmt(row[k]!)).join(" | ")} |`);
console.log(lines.join("\n"));
if (jsonOut)
  writeFileSync(
    jsonOut,
    JSON.stringify(
      {
        platform: process.platform,
        node: process.versions.node,
        busyBefore,
        busyAfter,
        runs,
        cases: Object.fromEntries(times),
        phases: Object.fromEntries(phases),
        phaseWall: Object.fromEntries(phaseWall),
        warm: Object.fromEntries(warm),
      },
      null,
      2,
    ),
  );
