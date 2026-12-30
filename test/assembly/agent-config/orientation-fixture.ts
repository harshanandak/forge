import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { approvalReply } from "../../fixtures/owner-approval.mjs";

export const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
export const edit = {
  session_id: "one",
  tool_name: "Edit",
  tool_input: { file_path: "target.txt" },
};
export function fixture(identity: Record<string, string> = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "orientation-")));
  const root = join(base, "repo");
  const device = join(base, "device");
  const home = join(base, "home");
  mkdirSync(home);
  function config(repo: string, work = true, noun?: string, memory = false) {
    mkdirSync(join(repo, ".forge"), { recursive: true });
    writeFileSync(
      join(repo, ".forge", "config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          "agent-config": { source: { builtin: "forge/agent-config" } },
          ...(work
            ? {
                work: {
                  source: { builtin: "forge/work" },
                  ...(noun ? { rename: { issue: noun } } : {}),
                  config: { idPrefix: "demo" },
                },
              }
            : {}),
          ...(memory
            ? {
                memory: {
                  source: { builtin: "forge/memory" },
                  config: { decisions: { idPattern: "D-NNN" } },
                },
              }
            : {}),
        },
      }),
    );
  }
  function bindProject(repo: string, name: string, id = randomUUID()) {
    mkdirSync(join(repo, ".forge"), { recursive: true });
    writeFileSync(
      join(repo, ".forge", "project.json"),
      JSON.stringify({ schema: 1, id, name }),
    );
    return id;
  }
  function preflightFile(session: string, target = root) {
    const key = createHash("sha256")
      .update(JSON.stringify([target, session]))
      .digest("hex");
    return join(device, "orientation", key + ".preflight");
  }
  function preflightStamp(session: string, target = root) {
    const file = preflightFile(session, target);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }
  function adoptDecision(target: string, title: string, text: string) {
    const proposed = invokeIn(target, [
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title, text }),
      "--json",
    ]).result as { id: string; revision: number };
    const claim = { by: "owner", quote: "yes" };
    const first = invokeIn(
      target,
      [
        "decision",
        "adopt",
        "--input",
        JSON.stringify({
          id: proposed.id,
          expectRevision: proposed.revision,
          approval: claim,
        }),
        "--json",
      ],
      false,
    );
    const approval = approvalReply(
      first,
      { harness: "fixture", thread: "fixture" },
      claim.quote,
    );
    const adopted = invokeIn(target, [
      "decision",
      "adopt",
      "--input",
      JSON.stringify({
        id: proposed.id,
        expectRevision: proposed.revision,
        approval,
      }),
      "--json",
    ]);
    expect(adopted.ok).toBe(true);
    return proposed.id;
  }
  config(root);
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required");
  function launch(cwd: string, input: object) {
    return {
      cwd,
      windowsHide: true,
      stdin: Buffer.from(JSON.stringify(input)),
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        FORGE_HOME: join(base, "forge"),
        FORGE_DEVICE_ROOT: device,
        FORGE_SESSION: "",
        FORGE_HARNESS: "",
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_SESSION_ID: "",
        CODEX_THREAD_ID: "",
        ...identity,
        FORGE_DAEMON: "0",
      },
    };
  }
  function invokeIn(
    cwd: string,
    args: string[],
    expectOk = true,
    input: object = {},
  ) {
    const run = Bun.spawnSync([node!, bin, ...args], launch(cwd, input));
    if (expectOk) expect(run.exitCode).toBe(0);
    const reply = JSON.parse(run.stdout.toString()) as {
      ok: boolean;
      result: unknown;
      error?: { code: string; message?: string };
    };
    if (expectOk) expect(reply.ok).toBe(true);
    return reply;
  }
  function invoke(args: string[], input: object = {}) {
    return invokeIn(root, args, true, input);
  }
  function call(args: string[], input: object = {}) {
    return invoke(args, input).result as {
      decision: string;
      message: string;
      id: string;
      items: { id: string }[];
      truncated: boolean;
    };
  }
  return {
    root,
    device,
    config,
    bindProject,
    preflightFile,
    preflightStamp,
    startAsync: (hook = "hook.session-start") =>
      Bun.spawn([node, bin, "--hook", hook], {
        ...launch(root, { session_id: "one", cwd: root }),
        stdout: "pipe",
        stderr: "ignore",
      }),
    async hook(name: string, input: object) {
      const child = Bun.spawn([node, bin, "--hook", name], {
        ...launch(root, input),
        stdout: "pipe",
        stderr: "inherit",
      });
      const [code, text] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
      ]);
      expect(code).toBe(0);
      const reply = JSON.parse(text) as ReturnType<typeof invokeIn>;
      expect(reply.ok).toBe(true);
      return reply.result as ReturnType<typeof call>;
    },
    issueClient() {
      const { cwd, env, windowsHide } = launch(root, {});
      const child = spawn(
        node,
        [join(import.meta.dirname, "../sync-cli.fixture.ts")],
        {
          cwd,
          env,
          windowsHide,
          stdio: ["pipe", "pipe", "inherit"],
        },
      );
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      async function invoke(...args: string[]) {
        child.stdin.write(JSON.stringify(["issue", ...args, "--json"]) + "\n");
        const output = await lines.next();
        const status = await lines.next();
        expect(status.value, output.value).toBe("exit 0");
        if (output.done)
          throw new Error("Orientation client exited before reply");
        const reply = JSON.parse(output.value) as ReturnType<typeof invokeIn>;
        expect(reply.ok).toBe(true);
        return reply;
      }
      return {
        invoke,
        async [Symbol.asyncDispose]() {
          child.kill();
          await closed;
        },
      };
    },
    adoptDecision,
    call,
    invoke,
    invokeIn,
    start: (session_id = "one", target = root) =>
      call(["--hook", "hook.session-start"], { session_id, cwd: target }),
    before: (event: object) => call(["--hook", "hook.pre-tool-use"], event),
    [Symbol.dispose]: () => rmSync(base, { recursive: true, force: true }),
  };
}
