import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { resolveFileOverlap } from "../../../src/blocks/work/file-overlap.ts";
import schema from "../../../src/blocks/work/schemas/config.json" with { type: "json" };
import { validateWithSchema } from "../../../src/contract/schema.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import {
  advisoryProject,
  advisoryGitAvailable,
  laneBin,
  laneCli,
  laneCommands,
  laneGit,
  laneRepository,
} from "./lane-repository-fixture.ts";

const brief = ".worktrees/briefs/overlap.md";
const sharedFile = "src/ui/ask.rs";
const launch = (await import(
  new URL("../../../dist/src/adapters/process/run.js", import.meta.url).href
)) as typeof import("../../../src/adapters/process/run.ts");
const runProcess = launch.runProcess;
const advisoryGit = (args: readonly string[]) =>
  args[0] === "--no-replace-objects" || args[0] === "ls-remote";
const mapWarnings = (reply: object) =>
  (reply as Pick<ResultEnvelope, "warnings">).warnings.filter(({ code }) =>
    code.startsWith("WORK_FILE"),
  );
const expectUnprovedGit = (reply: object) =>
  expect(mapWarnings(reply)).toEqual([
    {
      code: "WORK_FILE_MAP_INCOMPLETE",
      message:
        "File overlap map incomplete (advisory Git process cost unavailable). Some overlap may be missing.",
    },
  ]);

for (const mode of [
  "disjoint",
  "shared",
  "racing",
  "embedded",
  "stale default policy",
  "cross-type replacement",
] as const)
  test(`local CLI overlap: ${mode}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-overlap-")));
    let commands: Awaited<ReturnType<typeof laneCommands>> | undefined;
    try {
      const { repo } = laneRepository(root, brief);
      const configPath = join(repo, ".forge/config.yaml");
      const config = readFileSync(configPath, "utf8");
      const replacement = mode === "cross-type replacement";
      const stalePolicy = mode === "stale default policy" || replacement;
      const excluded = config.replace(
        "config: {",
        `config: { generatedFiles: [{glob: ${sharedFile}, regenerate: {argv: [fixture]}}],`,
      );
      if (stalePolicy) writeFileSync(configPath, excluded);
      laneGit(["add", ".forge/config.yaml"], repo);
      laneGit(["commit", "-m", "project policy"], repo);
      laneGit(["push", "origin", "main"], repo);
      const trackedDefault = "refs/remotes/origin/main";
      const stale = laneGit(["rev-parse", trackedDefault], repo);
      if (stalePolicy) {
        writeFileSync(configPath, config);
        laneGit(["add", ".forge/config.yaml"], repo);
        laneGit(["commit", "-m", "stop excluding the shared file"], repo);
        laneGit(["push", "origin", "main"], repo);
        laneGit(["update-ref", trackedDefault, stale], repo);
        laneGit(["switch", "--detach", stale], repo);
        laneGit(["commit", "--allow-empty", "-m", "invoking checkout"], repo);
      }
      commands = await laneCommands(root, repo);
      const { good } = commands;
      const id = async (title: string, file: string) =>
        String(
          (await good("issue.create", { title, expectedFiles: [file] })).id,
        );
      const first = await id("Incumbent lane", sharedFile);
      const second = await id(
        "Candidate lane",
        mode === "disjoint" ? "src/ui/other.rs" : sharedFile,
      );
      const cli = (args: string[]) =>
        laneCli(root, repo, args, "coordinator", {
          FORGE_DEVICE_ID: "lane-fixture",
        });
      const claim = (id: string) => cli(["issue", "claim", id]);
      const start = (id: string) =>
        cli(["lane", "start", "--input", JSON.stringify(laneInput(id))]);
      const checkLane = (lane: Awaited<ReturnType<typeof start>>) => {
        expect(lane.ok, JSON.stringify(lane)).toBe(true);
        expect(existsSync(join(String(lane.result.worktree), ".git"))).toBe(
          true,
        );
      };
      if (mode === "racing" || mode === "embedded") {
        const { createAssembly, localContext } = (await import(
          new URL("../../../dist/src/assembly/index.js", import.meta.url).href
        )) as typeof import("../../../src/assembly/index.ts");
        const tree = (await import(
          new URL(
            "../../../dist/src/adapters/process/process-tree.js",
            import.meta.url,
          ).href
        )) as typeof import("../../../src/adapters/process/process-tree.ts");
        const containment = (await import(
          new URL(
            "../../../dist/src/adapters/process/containment.js",
            import.meta.url,
          ).href
        )) as typeof import("../../../src/adapters/process/containment.ts");
        const options = {
          root: repo,
          deviceRoot: join(root, "device"),
          oneShot: true,
        };
        const host = await createAssembly(options);
        const other =
          mode === "embedded" ? await createAssembly(options) : host;
        const context = localContext(
          host,
          { kind: "human", id: "local-cli" },
          "coordinator",
        );
        const mcp = createMcpHandlers(
          host.mcpCatalog,
          { expose: ["lane"] },
          {
            context: {
              ...context,
              session: {
                ...context.session,
                id: "coordinator",
                device: "lane-fixture",
              },
            },
          },
        );
        const { runCli } = (await import(
          new URL("../../../dist/src/surface/cli.js", import.meta.url).href
        )) as typeof import("../../../src/surface/cli.ts");
        for (const issue of [first, second]) expect(claim(issue).ok).toBe(true);
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let arm = false;
        let held = false;
        const pause = async () => {
          if (!arm || held) return;
          held = true;
          entered.resolve();
          await resume.promise;
        };
        const open = containment.openContainment;
        const runTree = tree.runProcessTree;
        const spies = [
          spyOn(launch, "runProcess").mockImplementation((...args) => {
            if (advisoryGit(args[1])) arm = true;
            return runProcess(...args);
          }),
          spyOn(containment, "openContainment").mockImplementation(
            async (...args) => {
              await pause();
              return open(...args);
            },
          ),
          spyOn(tree, "runProcessTree").mockImplementation(async (...args) => {
            await pause();
            return runTree(...args);
          }),
        ];
        const attach = async (id: string) =>
          mode === "racing"
            ? mcp.callTool("lane_start", laneInput(id))
            : (
                await runCli(
                  (id === first ? host : other).catalog,
                  ["lane", "start", "--input", JSON.stringify(laneInput(id))],
                  {
                    caller: "human",
                    context: {
                      ...context,
                      session: { id: "coordinator", device: "lane-fixture" },
                    },
                  },
                )
              ).envelope;
        const admitting = attach(first);
        try {
          await Promise.race([entered.promise, admitting]);
          const secondStart = await attach(second);
          expect(secondStart?.ok, JSON.stringify(secondStart)).toBe(true);
          resume.resolve();
          const lane = await admitting;
          expect(lane?.ok, JSON.stringify(lane)).toBe(true);
          for (const result of [lane, secondStart])
            expect(mapWarnings(result!)).toContainEqual({
              code: "WORK_FILE_MAP_INCOMPLETE",
              message:
                "File overlap map incomplete (advisory skipped: shared process runner). Some overlap may be missing.",
            });
          expect(held).toBe(false);
        } finally {
          resume.resolve();
          await admitting;
          for (const spy of spies) spy.mockRestore();
          if (other !== host) await other.close();
          await host.close();
        }
        return;
      }
      expect(claim(first).ok).toBe(true);
      const original = start(first);
      checkLane(original);
      const replay = start(first);
      checkLane(replay);
      expect(replay.result).toEqual(original.result);
      const claimed = claim(second);
      expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
      const checkout = laneGit(["rev-parse", "HEAD"], repo);
      const fetched = laneGit(["rev-parse", "refs/heads/main"], repo);
      const base = replacement ? checkout : fetched;
      if (replacement) {
        laneGit(
          ["tag", "-a", "-m", "replacement", "fixture-replacement", checkout],
          repo,
        );
        laneGit(["replace", "-f", fetched, "fixture-replacement"], repo);
      }
      const observed = stalePolicy
        ? observedCli(
            root,
            repo,
            ["lane", "start", "--input", JSON.stringify(laneInput(second))],
            {
              snapshot: { sha: base, config: replacement ? excluded : config },
            },
          )
        : undefined;
      const started = observed?.reply ?? start(second);
      checkLane(started);
      expect(hasIncompleteMap(replay)).toBe(true);
      const linuxAdvisory = await advisoryGitAvailable(repo);
      if (observed) {
        if (linuxAdvisory) expect(mapWarnings(claimed)).toEqual([]);
        else expectUnprovedGit(claimed);
        expect(laneGit(["rev-parse", trackedDefault], repo)).toBe(stale);
        expect(new Set([checkout, stale, fetched]).size).toBe(3);
        if (!replacement) {
          for (const sha of [checkout, stale])
            expect(laneGit(["show", `${sha}:.forge/config.yaml`], repo)).toBe(
              excluded.trim(),
            );
          expect(laneGit(["show", `${fetched}:.forge/config.yaml`], repo)).toBe(
            config.trim(),
          );
        }
        expect(started.result).toMatchObject({ issue: second, base });
        expect(
          laneGit(["rev-parse", "HEAD"], String(started.result.worktree)),
        ).toBe(base);
        const shown = cli(["lane", "show", second]);
        expect(shown.ok).toBe(true);
        expect(started.result).toEqual(shown.result);
        const shownIssue = cli(["issue", "show", second]);
        expect(shownIssue.ok).toBe(true);
        expect(started.result.lease).toEqual(shownIssue.result.lease);
        expect(started.result.lease).toMatchObject({
          generation: claimed.result.generation,
          expiresAt: claimed.result.expiresAt,
        });
        expect(observed.calls.filter(([op]) => op === "fetch")).toHaveLength(1);
        expect(observed.calls.flat()).not.toContain("ls-remote");
        if (replacement) {
          expect(hasIncompleteMap(started)).toBe(true);
          expect(observed.calls.filter(advisoryGit)).toEqual([]);
          return;
        }
        expect(mapWarnings(started)).toMatchObject([
          { code: "WORK_FILE_OVERLAP" },
        ]);
        expect(mapWarnings(started)[0]?.message).toContain(sharedFile);
        expect(mapWarnings(started)[0]?.message).toContain(first);
        return;
      }
      if (!linuxAdvisory) {
        expectUnprovedGit(claimed);
        expectUnprovedGit(started);
        return;
      }
      if (mode === "shared") {
        expect(mapWarnings(started).map(({ code }) => code)).toEqual([
          "WORK_FILE_OVERLAP",
        ]);
      }
      if (mode === "disjoint") expect(mapWarnings(started)).toEqual([]);
      {
        if (mode === "disjoint") expect(mapWarnings(claimed)).toEqual([]);
        else {
          const row = mapWarnings(claimed).find(
            ({ code }) => code === "WORK_FILE_OVERLAP",
          );
          expect(row?.message ?? "").toContain(sharedFile);
          expect(row?.message).toContain(first);
          expect(row?.message).toContain("Incumbent lane");
          expect(row?.message).toContain(`feat/${first}`);
          expect(row?.message).toMatch(/finish .* first/i);
        }
      }
    } finally {
      try {
        await commands?.dispose();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 30_000);

const project = advisoryProject.bind(undefined, brief);
const planned = { title: "Shared file", expectedFiles: [sharedFile] };
const laneInput = (id: string) => ({ id, brief, branch: `feat/${id}` });
const hasIncompleteMap = (reply: object) =>
  mapWarnings(reply).some(({ code }) => code === "WORK_FILE_MAP_INCOMPLETE");

for (const [fault, replacement] of Object.entries({
  "I/O error":
    'throw Object.assign(new Error("Lease read failed"), { code: "EIO" });',
  "missing expiry": "return {};",
  "wrong subject":
    'return { ...read.call(this, namespace, subject), subject: "issue:work-3" };',
}))
  test(`an advisory with a lease ${fault} preserves the healthy overlap`, async () => {
    await project(async ({ good }, repo, root) => {
      const damaged = String((await good("issue.create", planned)).id);
      const candidate = String((await good("issue.create", planned)).id);
      await good("issue.create", planned);
      const incumbent = String((await good("issue.create", planned)).id);
      await good("issue.claim", { id: incumbent });
      await good("issue.claim", { id: damaged });
      const state = new URL(
        "../../../dist/src/core/state/index.js",
        import.meta.url,
      );
      const preload = `data:text/javascript,${encodeURIComponent(`
        import { StateOwner } from ${JSON.stringify(state.href)};
        const read = StateOwner.prototype.lease;
        StateOwner.prototype.lease = function (namespace, subject) {
          if (namespace === "forge/work" && subject === "issue:work-1") {
            ${replacement}
          }
          return read.call(this, namespace, subject);
        };
      `)}`;
      const result = laneCli(
        root,
        repo,
        ["issue", "claim", candidate],
        "reader",
        {
          NODE_OPTIONS: `--import=${preload}`,
        },
      );
      expect(result).toMatchObject({
        exit: 0,
        ok: true,
        result: { id: candidate },
      });
      if (!(await advisoryGitAvailable(repo))) {
        expectUnprovedGit(result);
        return;
      }
      const warnings = mapWarnings(result);
      expect(warnings.map(({ code }) => code)).toEqual([
        "WORK_FILE_MAP_INCOMPLETE",
        "WORK_FILE_OVERLAP",
      ]);
      expect(warnings[1]?.message).toContain(`overlaps ${incumbent}`);
    });
  }, 30_000);

test("the later concurrent one-shot CLI claim reports overlap before lane start", async () => {
  await project(async ({ good }, repo, root) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String((await good("issue.create", planned)).id);
    const reader = JSON.stringify(
      new URL("../../../dist/src/assembly/work-map-read.js", import.meta.url)
        .href,
    );
    const moduleUrl = (source: string) =>
      `data:text/javascript,${encodeURIComponent(source)}`;
    const checkpoint = "before work-map snapshot";
    const gatedReader = moduleUrl(`
      export * from ${reader};
      import { readWorkMap as read } from ${reader};
      export async function readWorkMap(...args) {
        await new Promise((resolve) => {
          process.stdin.once("data", resolve);
          process.stderr.write(${JSON.stringify(checkpoint + "\n")});
        });
        process.stdin.pause();
        return read(...args);
      }
    `);
    const preload = moduleUrl(`
      import { registerHooks } from "node:module";
      const gatedReader = ${JSON.stringify(gatedReader)};
      registerHooks({
        resolve(specifier, context, next) {
          const resolved = next(specifier, context);
          return resolved.url === ${reader} && context.parentURL !== gatedReader
            ? { ...resolved, url: gatedReader }
            : resolved;
        },
      });
    `);
    const session = "overlap-race";
    const device = { FORGE_DEVICE_ID: "lane-fixture" };
    const startClaim = (id: string) => {
      const child = spawn(
        "node",
        ["--import", preload, laneBin, "issue", "claim", id],
        {
          cwd: repo,
          env: {
            ...process.env,
            ...device,
            FORGE_DEVICE_ROOT: join(root, "device"),
            FORGE_SESSION: session,
          },
          timeout: 15_000,
          windowsHide: true,
        },
      );
      let stdout = "";
      let stderr = "";
      const ready = Promise.withResolvers<string>();
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
        if (stderr.includes(checkpoint + "\n")) ready.resolve(checkpoint);
      });
      const done = new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        child.once("error", reject);
        child.stdin.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout, stderr }));
      });
      return { child, done, checkpoint: Promise.race([ready.promise, done]) };
    };
    const linuxAdvisory = await advisoryGitAvailable(repo);
    const claims = [startClaim(first), startClaim(second)] as const;
    try {
      if (linuxAdvisory)
        expect(
          await Promise.all(claims.map(({ checkpoint }) => checkpoint)),
        ).toEqual([checkpoint, checkpoint]);
      const replies: ResultEnvelope[] = [];
      for (const { child, done } of claims) {
        if (linuxAdvisory) child.stdin.end("scan");
        const { code, stdout, stderr } = await done;
        expect(code, stderr + stdout).toBe(0);
        replies.push(JSON.parse(stdout) as ResultEnvelope);
      }
      expect(replies[0]).toMatchObject({ ok: true, result: { id: first } });
      expect(replies[1]).toMatchObject({ ok: true, result: { id: second } });
      const claimOverlap = mapWarnings(replies[1]!).find(
        ({ code }) => code === "WORK_FILE_OVERLAP",
      );
      if (linuxAdvisory) {
        expect(claimOverlap?.message ?? "").toContain(sharedFile);
        expect(claimOverlap?.message ?? "").toContain(first);
      } else {
        for (const reply of replies) expectUnprovedGit(reply);
      }
    } finally {
      for (const { child } of claims) child.kill();
      await Promise.allSettled(claims.map(({ done }) => done));
    }
    const args = [
      "lane",
      "start",
      "--input",
      JSON.stringify(laneInput(second)),
    ];
    const original = laneCli(root, repo, args, session, device);
    expect(original.ok, JSON.stringify(original)).toBe(true);
    if (linuxAdvisory)
      expect(
        mapWarnings(original).some(({ code }) => code === "WORK_FILE_OVERLAP"),
      ).toBe(true);
    else expectUnprovedGit(original);
    const replay = laneCli(root, repo, args, session, device);
    expect(replay.ok, JSON.stringify(replay)).toBe(true);
    expect(replay.result).toEqual(original.result);
    expect(hasIncompleteMap(replay)).toBe(true);
  });
}, 30_000);

for (const entry of ["createAssembly", "wrapper", "runLocalCommand"] as const)
  test(`embedded ${entry} claims leave the sole supervisor free for another admission`, async () => {
    await project(async ({ good }, repo, root) => {
      const first = String((await good("issue.create", planned)).id);
      const second = String(
        (
          await good("issue.create", {
            ...planned,
            expectedFiles: ["elsewhere.rs"],
          })
        ).id,
      );
      const modulePath = (name: string) =>
        JSON.stringify(
          new URL(`../../../dist/src/${name}.js`, import.meta.url).href,
        );
      const run = modulePath("adapters/process/run");
      const heldRunner = `data:text/javascript,${encodeURIComponent(`
        export * from ${run};
        import { runProcess as run } from ${run};
        export async function runProcess(executable, args, options, platform, config) {
          supervisorLimits.add(config?.supervision?.maxConcurrent);
          if (args[0] === "--no-replace-objects" || args[0] === "ls-remote" || args[0] === "pr") {
            scans++;
            const pending = run(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
              { ...options, signal: gate.signal }, platform, config);
            entered.resolve();
            return pending;
          }
          return run(executable, args, options, platform, config);
        }
      `)}`;
      const driver = `
        import { registerHooks } from "node:module";
        globalThis.scans = 0;
        globalThis.gate = new AbortController();
        globalThis.entered = Promise.withResolvers();
        globalThis.supervisorLimits = new Set();
        const held = ${JSON.stringify(heldRunner)};
        registerHooks({ resolve(specifier, context, next) {
          const found = next(specifier, context);
          return found.url === ${run} && context.parentURL !== held
            ? { ...found, url: held } : found;
        } });
        const { createAssembly, withLocalCommandAssembly, localCall } =
          await import(${modulePath("assembly/index")});
        const { runLocalCommand } = await import(${modulePath("assembly/command")});
        const { runCli } = await import(${modulePath("surface/cli")});
        const options = { root: process.cwd(), deviceRoot: process.env.FORGE_DEVICE_ROOT, oneShot: true };
        const left = await createAssembly(options);
        const right = await createAssembly(options);
        const claim = ["issue", "claim", ${JSON.stringify(first)}];
        const run = async (assembly, args) =>
          (await runCli(assembly.catalog, args, localCall(assembly))).envelope;
        const write = process.stdout.write;
        let text = "";
        async function importedCommand() {
          process.stdout.write = (chunk) => { text += chunk; return true; };
          try { await runLocalCommand(claim); return JSON.parse(text); }
          finally { process.stdout.write = write; }
        }
        const mode = ${JSON.stringify(entry)};
        const claiming = mode === "wrapper" ? withLocalCommandAssembly(true, (assembly) => run(assembly, claim))
          : mode === "createAssembly" ? run(left, claim) : importedCommand();
        let started;
        try {
          await Promise.race([entered.promise, claiming]);
          started = await run(right, ["lane", "start", "--input", ${JSON.stringify(JSON.stringify(laneInput(second)))}]);
        } finally { gate.abort(); }
        const claimed = await claiming;
        await Promise.all([left.close(), right.close()]);
        console.log(JSON.stringify({ ok: true, result: { claimed, started, scans, limits: [...supervisorLimits] } }));
      `;
      const result = laneCli(
        root,
        repo,
        [],
        "coordinator",
        { FORGE_DEVICE_ID: "lane-fixture" },
        ["--input-type=module", "-e", driver, "--"],
      );
      expect(result.exit).toBe(0);
      expect(result.result.claimed).toMatchObject({
        ok: true,
        result: { id: first },
      });
      expect(result.result.started).toMatchObject({
        ok: true,
        result: { issue: second },
      });
      for (const reply of [result.result.claimed, result.result.started])
        expect(hasIncompleteMap(reply as object)).toBe(true);
      expect(result.result.scans).toBe(0);
      expect(result.result.limits).toEqual([1]);
    });
  }, 30_000);

function observedCli(
  root: string,
  repo: string,
  args: string[],
  {
    failList = false,
    snapshot,
    now,
    grantChange,
  }: {
    failList?: boolean;
    snapshot?: { sha: string; config: string; ref?: string };
    now?: number;
    grantChange?: { id: string; regrant: boolean };
  } = {},
) {
  const capture = join(root, "processes.log");
  writeFileSync(capture, "");
  const moduleUrl = (source: string) =>
    `data:text/javascript,${encodeURIComponent(source)}`;
  const built = (module: string) =>
    new URL(`../../../dist/src/${module}.js`, import.meta.url).href;
  const run = built("adapters/process/run");
  const wrappedRun = moduleUrl(`
    export * from ${JSON.stringify(run)};
    import { runProcess as run } from ${JSON.stringify(run)};
    import { appendFileSync } from "node:fs";
    import { spawnSync } from "node:child_process";
    export async function runProcess(executable, args, ...tail) {
      appendFileSync(${JSON.stringify(capture)}, JSON.stringify(args) + "\\n");
      const snapshot = ${JSON.stringify(snapshot)};
      if (snapshot && args[0] === "--no-replace-objects") {
        const op = args[2];
        const stdout = op === "rev-parse" && args.at(-1) === (snapshot.ref ?? snapshot.sha) + "^{commit}"
          ? snapshot.sha + "\\n"
          : op === "ls-tree" && args.at(-1) === snapshot.sha
            ? "tracked\\0"
            : op === "cat-file" && args.at(-1) === snapshot.sha + ":.forge/config.yaml"
              ? snapshot.config : undefined;
        return { exitCode: stdout === undefined ? 1 : 0, stdout: stdout ?? "",
          stderr: "", signal: null, timedOut: false, truncated: false, durationMs: 0 };
      }
      const result = await run(executable, args, ...tail);
      const grantChange = ${JSON.stringify(grantChange)};
      if (grantChange && args[0] === "fetch" && result.exitCode === 0) {
        const invoke = (command, input) => {
          const child = spawnSync(process.execPath, [
            ${JSON.stringify(laneBin)}, "issue", command, "--input", JSON.stringify(input),
          ], { encoding: "utf8", windowsHide: true, timeout: 10000 });
          if (child.status !== 0 || !JSON.parse(child.stdout).ok)
            throw new Error("Fixture grant change failed: " + child.stdout + child.stderr);
        };
        invoke("release", { id: grantChange.id });
        if (grantChange.regrant) invoke("claim", { id: grantChange.id, ttlSeconds: 9 });
      }
      return result;
    }
  `);
  const resolver = built("adapters/process/resolve");
  const proof = moduleUrl(`
    export * from ${JSON.stringify(resolver)};
    export async function proveAdvisoryGit(executable) {
      return { executable, unchanged: () => true };
    }
  `);
  const hooks = moduleUrl(`
    import { registerHooks } from "node:module";
    if (${now !== undefined}) Date.now = () => ${now};
    if (${snapshot !== undefined})
      Object.defineProperty(performance, "now", { value: () => 0 });
    if (${failList}) {
      const { Runtime } = await import(${JSON.stringify(built("core/runtime/index"))});
      const invoke = Runtime.prototype.invoke;
      Runtime.prototype.invoke = function(request, ...rest) {
        if (request.op === "issue.list") throw new Error("Fixture issue store read failed");
        return invoke.call(this, request, ...rest);
      };
    }
    registerHooks({ resolve(specifier, context, next) {
      const found = next(specifier, context);
      const wrapped = ${JSON.stringify(wrappedRun)};
      const proof = ${JSON.stringify(proof)};
      if (${snapshot !== undefined} && found.url === ${JSON.stringify(resolver)} && context.parentURL !== proof)
        return { ...found, url: proof };
      return found.url === ${JSON.stringify(run)} && context.parentURL !== wrapped
        ? { ...found, url: wrapped } : found;
    } });
  `);
  const reply = laneCli(
    root,
    repo,
    args,
    "coordinator",
    { FORGE_DEVICE_ID: "lane-fixture" },
    ["--import", hooks],
  );
  const calls = readFileSync(capture, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
  return { reply, calls };
}

test("a short grant skips the advisory process", async () => {
  await project(async ({ good }, repo, root) => {
    const id = String((await good("issue.create", planned)).id);
    const { reply, calls } = observedCli(root, repo, [
      "issue",
      "claim",
      "--input",
      JSON.stringify({ id, ttlSeconds: 1 }),
    ]);
    expect(reply.ok).toBe(true);
    expect(calls.filter(advisoryGit)).toEqual([]);
    expect(mapWarnings(reply)[0]?.message ?? "").toContain(
      "claim lease is too short",
    );
  });
}, 30_000);

test("a branch collision refuses before any advisory reads", async () => {
  await project(async ({ good }, repo, root) => {
    const id = String((await good("issue.create", planned)).id);
    laneGit(["branch", `feat/${id}`], repo);
    const { reply, calls } = observedCli(root, repo, [
      "lane",
      "start",
      "--input",
      JSON.stringify(laneInput(id)),
    ]);
    expect(reply.error?.code).toBe("INPUT_CONFLICT");
    expect(calls.filter(advisoryGit)).toEqual([]);
  });
}, 30_000);

test("lane starts never launch an advisory-owned remote helper", async () => {
  await project(async ({ good }, repo, root) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String(
      (
        await good("issue.create", {
          ...planned,
          expectedFiles: ["elsewhere.rs"],
        })
      ).id,
    );
    const remote = laneGit(["remote", "get-url", "origin"], repo);
    laneGit(["remote", "set-url", "origin", pathToFileURL(remote).href], repo);
    for (const id of [first, second]) {
      const { reply, calls } = observedCli(root, repo, [
        "lane",
        "start",
        "--input",
        JSON.stringify(laneInput(id)),
      ]);
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      expect(existsSync(join(String(reply.result.worktree), ".git"))).toBe(
        true,
      );
      expect(calls.filter(advisoryGit)).toEqual([]);
      expect(mapWarnings(reply)[0]?.message ?? "").toContain(
        "trusted default policy unavailable",
      );
    }
  });
}, 30_000);

for (const mode of [
  "adoption",
  "configured base",
  "short grant",
  "disjoint",
  "release",
  "short re-grant",
] as const)
  test(`a lane start reports the available overlap evidence for ${mode}`, async () => {
    await project(async ({ good }, repo, root) => {
      const id = String((await good("issue.create", planned)).id);
      const cli = (args: string[]) =>
        laneCli(root, repo, args, "coordinator", {
          FORGE_DEVICE_ID: "lane-fixture",
        });
      const claim = cli(["issue", "claim", id]);
      expect(claim.ok).toBe(true);
      const sha = laneGit(["rev-parse", "HEAD"], repo);
      let base = sha;
      const grantChanged = mode === "release" || mode === "short re-grant";
      const configPath = join(repo, ".forge/config.yaml");
      const config = readFileSync(configPath, "utf8");
      if (mode === "adoption")
        laneGit(
          [
            "worktree",
            "add",
            "-b",
            laneInput(id).branch,
            join(repo, ".worktrees", id),
            sha,
          ],
          repo,
        );
      if (mode === "configured base") {
        laneGit(["switch", "-c", "alternate"], repo);
        laneGit(["commit", "--allow-empty", "-m", "alternate tip"], repo);
        base = laneGit(["rev-parse", "HEAD"], repo);
        laneGit(["push", "origin", "alternate"], repo);
        laneGit(["switch", "main"], repo);
        expect(base).not.toBe(sha);
        writeFileSync(
          configPath,
          config.replace('"max":3', '"max":3,"base":"alternate"'),
        );
      }
      const { reply, calls } = observedCli(
        root,
        repo,
        ["lane", "start", "--input", JSON.stringify(laneInput(id))],
        {
          snapshot: { sha: base, config },
          ...(grantChanged
            ? { grantChange: { id, regrant: mode === "short re-grant" } }
            : {}),
          ...(mode === "short grant"
            ? { now: Date.parse(String(claim.result.expiresAt)) - 1000 }
            : {}),
        },
      );
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      expect(reply.result).toMatchObject({
        issue: id,
        base,
        lease: {
          expiresAt: claim.result.expiresAt,
          generation: claim.result.generation,
        },
      });
      const shown = cli(["lane", "show", id]);
      expect(shown.ok).toBe(true);
      if (grantChanged) {
        const { lease: _prior, ...lane } = reply.result;
        const { lease: current, ...saved } = shown.result;
        expect(saved).toEqual(lane);
        if (mode === "release") expect(current).toBeUndefined();
        else
          expect(current).toMatchObject({
            generation: Number(claim.result.generation) + 1,
          });
        expect(hasIncompleteMap(reply)).toBe(true);
        expect(calls.filter(advisoryGit)).toEqual([]);
        return;
      }
      expect(reply.result).toEqual(shown.result);
      expect(calls.flat()).not.toContain("ls-remote");
      if (mode === "disjoint") {
        expect(mapWarnings(reply)).toEqual([]);
        expect(calls.filter(advisoryGit).length).toBeGreaterThan(0);
        return;
      }
      const reason =
        mode === "short grant"
          ? "claim lease is too short"
          : "trusted default policy unavailable";
      expect(mapWarnings(reply)).toEqual([
        {
          code: "WORK_FILE_MAP_INCOMPLETE",
          message: `File overlap map incomplete (${reason}). Some overlap may be missing.`,
        },
      ]);
      expect(calls.filter(advisoryGit)).toEqual([]);
    });
  }, 30_000);

test("a successful lane replay sees a claim made after its original start", async () => {
  await project(async ({ call, good }) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String((await good("issue.create", planned)).id);
    await good("issue.claim", { id: first });
    const original = await good("lane.start", laneInput(first));
    await good("issue.claim", { id: second });
    const replay = await call("lane.start", laneInput(first));
    expect(replay.ok).toBe(true);
    expect(replay.result.worktree).toBe(original.worktree);
    expect(hasIncompleteMap(replay)).toBe(true);
  });
}, 30_000);

test("advisory authority reads stay in the invoking renamed work instance", async () => {
  await project(async ({ good }, repo, root) => {
    const first = String((await good("labissue.create", planned)).id);
    const second = String((await good("labissue.create", planned)).id);
    const claim = (id: string) =>
      laneCli(root, repo, ["labissue", "claim", id], "coordinator");
    expect(claim(first).ok).toBe(true);
    const result = claim(second);
    expect(result.ok).toBe(true);
    if (!(await advisoryGitAvailable(repo))) {
      expectUnprovedGit(result);
      return;
    }
    expect(mapWarnings(result)[0]?.message ?? "").toContain(
      `overlaps ${first}`,
    );
  }, "  zlab:\n    source: {builtin: forge/work}\n    bind: {state: core}\n    rename: {issue: labissue, attempt: labattempt, lane: lablane}\n    config: {idPrefix: lab}\n");
}, 30_000);

test("a broken lane registry preserves claim overlap and reports incomplete evidence", async () => {
  await project(async ({ good }, repo, root) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String((await good("issue.create", planned)).id);
    const claim = (id: string) =>
      laneCli(root, repo, ["issue", "claim", id], "coordinator");
    expect(claim(first).ok).toBe(true);
    writeFileSync(join(repo, ".git", "forge-lanes.json"), "{");
    const result = claim(second);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(hasIncompleteMap(result)).toBe(true);
    if (!(await advisoryGitAvailable(repo))) {
      expectUnprovedGit(result);
      return;
    }
    expect(mapWarnings(result).map(({ code }) => code)).toContain(
      "WORK_FILE_OVERLAP",
    );
  });
}, 30_000);

test("a failed holder read marks the successful claim incomplete", async () => {
  await project(async ({ good }, repo, root) => {
    const id = String((await good("issue.create", planned)).id);
    const { reply } = observedCli(root, repo, ["issue", "claim", id], {
      failList: true,
    });
    expect(reply.ok).toBe(true);
    expect(hasIncompleteMap(reply)).toBe(true);
  });
}, 30_000);

test("advisory authority reads do not repeat prefix discovery per issue", async () => {
  await project(async ({ good }, repo, root) => {
    await good("issue.create", planned);
    const { LocalState } = (await import(
      new URL("../../../dist/src/assembly/state.js", import.meta.url).href
    )) as typeof import("../../../src/assembly/state.ts");
    const state = new LocalState(join(repo, ".forge", "state.sqlite"));
    try {
      const owner = await state.open(true);
      if (owner === undefined)
        throw new Error("Issue fixture store unavailable");
      const createdAt = new Date().toISOString();
      owner.putMany(
        "forge/work",
        Array.from({ length: 63 }, (_, i) => {
          const id = `work-${i + 2}`;
          return {
            key: `issue:${id}`,
            expectRevision: 0,
            value: {
              ...planned,
              id,
              prefix: "sample",
              status: "open",
              labels: [],
              dependsOn: [],
              createdAt,
            },
          };
        }),
        { kind: "human", id: "local-cli" },
      );
    } finally {
      await state.close();
    }
    const ref = "refs/remotes/origin/HEAD";
    const snapshot =
      process.platform === "win32"
        ? {
            ref,
            sha: laneGit(["rev-parse", ref], repo),
            config: readFileSync(join(repo, ".forge/config.yaml"), "utf8"),
          }
        : undefined;
    const { reply, calls } = observedCli(
      root,
      repo,
      ["issue", "claim", "sample-64"],
      snapshot === undefined ? {} : { snapshot },
    );
    expect(reply.ok).toBe(true);
    expect(
      calls.filter((args) => args.includes("remote.origin.url")),
    ).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(65);
    if (snapshot) expect(mapWarnings(reply)).toEqual([]);
  });
}, 30_000);

const generatedRule = {
  glob: "src/generated/*.ts",
  regenerate: { argv: ["bun", "run", "gen"] },
};

test("disjoint literal declarations give a complete empty result", () => {
  expect(
    resolveFileOverlap({
      left: { expectedFiles: ["src/a.ts"] },
      right: { expectedFiles: ["src/b.ts"] },
      trackedPaths: ["src/a.ts", "src/b.ts"],
    }),
  ).toEqual({ complete: true, reasons: [], overlaps: [], generated: [] });
}, 5000);

test("globstar matches zero or many directories and retains both source declarations", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/**/*.ts"] },
    right: { expectedFiles: ["src/a/b.ts", "src/base.ts", "src/a/b/c.ts"] },
    trackedPaths: ["src/base.ts", "src/a/b/c.ts", "src/a/b.ts", "src/base.js"],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual(
    ["src/a/b.ts", "src/a/b/c.ts", "src/base.ts"].map((path) => ({
      path,
      leftPattern: "src/**/*.ts",
      rightPattern: path,
    })),
  );
}, 5000);

test("wildcard matching inspects offsets only in the required package", () => {
  const trackedPaths = Array.from(
    { length: 256 },
    (_, n) =>
      "packages/p" + String(n).padStart(3, "0") + "/src/components/index.ts",
  );
  const paths = new Set(trackedPaths);
  const examined = new Set<string>();
  const descriptor = Object.getOwnPropertyDescriptor(
    String.prototype,
    "codePointAt",
  ) as TypedPropertyDescriptor<string["codePointAt"]>;
  const codePointAt = descriptor.value!;
  String.prototype.codePointAt = function (this: string, index: number) {
    if (paths.has(this)) examined.add(this);
    return codePointAt.call(this, index);
  };
  try {
    const leftPattern = "**/p042/**/*.ts";
    const rightPattern = "**/p042/src/**/*.ts";
    const path = "packages/p042/src/components/index.ts";
    const result = resolveFileOverlap({
      left: { expectedFiles: [leftPattern] },
      right: { expectedFiles: [rightPattern] },
      trackedPaths,
    });
    expect(result.complete).toBe(true);
    expect(result.overlaps).toEqual([{ path, leftPattern, rightPattern }]);
    expect([...examined]).toEqual([path]);
  } finally {
    String.prototype.codePointAt = codePointAt;
  }
}, 5000);

test("single star stays within one path segment", () => {
  const paths = ["src/a.ts", "src/deep/b.ts"];
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/*.ts"] },
    right: { expectedFiles: paths },
    trackedPaths: paths,
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps.map(({ path }) => path)).toEqual(["src/a.ts"]);
}, 5000);

test("question mark matches one Unicode code point and cannot consume a separator", () => {
  const paths = ["src/a/z.ts", "src/abz.ts", "src/az.ts", "src/a😀z.ts"];
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/a?z.ts"] },
    right: { expectedFiles: paths },
    trackedPaths: paths,
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps.map(({ path }) => path)).toEqual([
    "src/abz.ts",
    "src/a😀z.ts",
  ]);
}, 5000);

test("a literal high surrogate cannot split a code point for question mark", () => {
  const pattern = "src/\uD83D?.ts";
  const path = "src/\uD83D\uDE00.ts";
  const result = resolveFileOverlap({
    left: { expectedFiles: [pattern] },
    right: { expectedFiles: [path] },
    trackedPaths: [path],
  });
  expect(result).toEqual({
    complete: false,
    reasons: [{ kind: "unmatched-pattern", side: "left", pattern }],
    overlaps: [],
    generated: [],
  });
}, 5000);

test("globstar can consume separators within a pattern segment", () => {
  const paths = ["src/az.ts", "src/a/deep/z.ts"];
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/a**z.ts"] },
    right: { expectedFiles: paths },
    trackedPaths: paths,
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps.map(({ path }) => path)).toEqual([
    "src/a/deep/z.ts",
    "src/az.ts",
  ]);
}, 5000);

test("case-sensitive paths distinguish both literals and glob matches", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/file.ts", "Src/*.ts"] },
    right: { expectedFiles: ["src/File.ts", "src/other.ts"] },
    trackedPaths: ["src/file.ts", "Src/file.ts", "src/File.ts", "src/other.ts"],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([]);
}, 5000);

test("literal directories do not expand and slash-star names only immediate files", () => {
  const paths = ["src/.hidden file", "src/deep/nested file"] as const;
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src", "src/*"] },
    right: { expectedFiles: paths },
    trackedPaths: paths,
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([
    { path: paths[0], leftPattern: "src/*", rightPattern: paths[0] },
  ]);
}, 5000);

test("a literal future file can satisfy another issue's glob", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["**/*.ts"] },
    right: { expectedFiles: ["new file.ts"] },
    trackedPaths: [],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([
    {
      path: "new file.ts",
      leftPattern: "**/*.ts",
      rightPattern: "new file.ts",
    },
  ]);
}, 5000);

test("a generated overlap is excluded and reported with its regeneration rule", () => {
  const path = "src/generated/types.ts";
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/**/*.ts"] },
    right: { expectedFiles: [path] },
    trackedPaths: [],
    generatedFiles: [
      generatedRule,
      { glob: path, regenerate: { argv: ["other-generator"] } },
    ],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([]);
  expect(result.generated).toEqual([
    {
      path,
      leftPattern: "src/**/*.ts",
      rightPattern: path,
      rule: generatedRule,
    },
  ]);
}, 5000);

test("mixed overlaps keep handwritten files and classify learned paths", () => {
  const generated = "src/generated/types.ts";
  const handwritten = "src/handwritten.ts";
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/**/*.ts"], actualFiles: [handwritten] },
    right: { expectedFiles: [handwritten], actualFiles: [generated] },
    trackedPaths: [],
    generatedFiles: [generatedRule],
  });
  expect(result.complete).toBe(true);
  expect(result.overlaps).toEqual([
    { path: handwritten, leftPattern: handwritten, rightPattern: handwritten },
  ]);
  expect(result.generated).toEqual([
    {
      path: generated,
      leftPattern: "src/**/*.ts",
      rightPattern: generated,
      rule: generatedRule,
    },
  ]);
}, 5000);

test("an unmatched pattern marks an empty overlap incomplete and names its side", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/*.ts"] },
    right: { expectedFiles: ["docs/*.md"] },
    trackedPaths: ["docs/readme.md", "src/sub/file.ts"],
  });
  expect(result.complete).toBe(false);
  expect(result.overlaps).toEqual([]);
  expect(result.reasons).toEqual([
    { kind: "unmatched-pattern", side: "left", pattern: "src/*.ts" },
  ]);
}, 5000);

test("a truncated tracked inventory marks even a known overlap incomplete", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/*.ts"] },
    right: { expectedFiles: ["src/a.ts"] },
    trackedPaths: ["src/a.ts"],
    trackedPathsTruncated: true,
  });
  expect(result.complete).toBe(false);
  expect(result.reasons).toEqual([{ kind: "tracked-paths-truncated" }]);
  expect(result.overlaps.map(({ path }) => path)).toEqual(["src/a.ts"]);
}, 5000);

test("omitted expected lists are unknown, while two explicit empty lists are complete", () => {
  const none = { expectedFiles: [] };
  expect(
    resolveFileOverlap({ left: none, right: none, trackedPaths: [] }),
  ).toEqual({ complete: true, reasons: [], overlaps: [], generated: [] });
  expect(
    resolveFileOverlap({ left: none, right: {}, trackedPaths: [] }),
  ).toEqual({
    complete: false,
    reasons: [{ kind: "undeclared", side: "right" }],
    overlaps: [],
    generated: [],
  });
}, 5000);

test("learned paths remain literal and available with an unknown expected list", () => {
  const result = resolveFileOverlap({
    left: { actualFiles: ["src/name?.ts"], filesAt: "a".repeat(40) },
    right: { expectedFiles: ["src/*.ts", "src/name1.ts"] },
    trackedPaths: ["src/name1.ts"],
  });
  expect(result.complete).toBe(false);
  expect(result.reasons).toEqual([{ kind: "undeclared", side: "left" }]);
  expect(result.overlaps).toEqual([
    {
      path: "src/name?.ts",
      leftPattern: "src/name?.ts",
      rightPattern: "src/*.ts",
    },
  ]);
}, 5000);

test("invalid issue declarations are incomplete and do not inject candidate paths", () => {
  const result = resolveFileOverlap({
    left: { expectedFiles: ["src/[bad].ts", "../outside.ts"] },
    right: { expectedFiles: ["**"] },
    trackedPaths: [],
  });
  expect(result.complete).toBe(false);
  expect(result.overlaps).toEqual([]);
  expect(result.reasons).toEqual([
    { kind: "invalid-declarations", side: "left" },
    { kind: "unmatched-pattern", side: "right", pattern: "**" },
  ]);
}, 5000);

test("generated file config accepts a bounded list of glob and argv pairs", () => {
  expect(validateWithSchema(schema, {})).toEqual([]);
  expect(validateWithSchema(schema, { generatedFiles: [] })).toEqual([]);
  expect(
    validateWithSchema(schema, {
      generatedFiles: [
        generatedRule,
        { ...generatedRule, glob: "src/**/file ?.json" },
        { ...generatedRule, glob: "src/.file" },
      ],
    }),
  ).toEqual([]);
}, 5000);

test("generated file config refuses malformed rules and unsupported paths", () => {
  const invalid = [
    generatedRule,
    [null],
    [{ glob: "src/gen.ts" }],
    [{ ...generatedRule, extra: true }],
    [generatedRule, generatedRule],
    Array.from({ length: 65 }, (_, i) => ({
      ...generatedRule,
      glob: "src/" + i + ".ts",
    })),
    ...[
      "",
      "/src/*.ts",
      "C:/src/*.ts",
      "./C:/src/*.ts",
      "!src/*.ts",
      "src/../file",
      "src/./file",
      "src//file",
      "src/",
      "src\\file",
      "src/[ab].ts",
      "src/{a,b}.ts",
      "src/***.ts",
      "src/\u2028***.ts",
      "src/\u2029***.ts",
      "src/\u0000file",
      "a".repeat(1025),
    ].map((glob) => [{ ...generatedRule, glob }]),
    ...[
      "bun run gen",
      {},
      { argv: [], shell: true },
      { argv: [] },
      { argv: [""] },
      { argv: ["bun", "a\u0000b"] },
      { argv: ["bun", 1] },
    ].map((regenerate) => [{ ...generatedRule, regenerate }]),
  ];
  const accepted = invalid.filter(
    (generatedFiles) =>
      validateWithSchema(schema, { generatedFiles }).length === 0,
  );
  expect(accepted).toEqual([]);
}, 5000);
