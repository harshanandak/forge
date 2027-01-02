import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeQuietly, spawnBudget } from "../spawn-budget.ts";

const block = resolve(import.meta.dirname, "../../examples/t3-wake");
const input = {
  issueId: "forge-3413",
  checkName: "lint.core-1",
  projectId: "project:X-42",
};

test.skipIf(process.platform === "win32")(
  "a fake T3 receives only the fixed start request once and its diagnostics stay private",
  () => {
    const root = mkdtempSync(join(tmpdir(), "t3-wake-"));
    const cli = join(root, "fake t3");
    const log = join(root, "calls");
    const budget = spawnBudget(45000);
    const fake = (body: string) =>
      writeFileSync(
        cli,
        `#!${Bun.which("node")}
import {appendFileSync} from "node:fs";
appendFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2))+"\\n");
console.error("private diagnostic");
${body}`,
        { mode: 0o700 },
      );
    function call(args: unknown, program: string | null = cli) {
      const requests = [
        { id: 1, method: "tools/list" },
        {
          id: 2,
          method: "tools/call",
          params: { name: "start_thread", arguments: args },
        },
      ];
      const { stdout, stderr } = budget.run(
        "wake",
        Bun.which("node")!,
        [join(block, "server.mjs")],
        {
          cwd: root,
          env: {
            HOME: root,
            FORGE_HOME: root,
            ...(program === null ? {} : { T3_CLI: program }),
          },
          input: requests.map((r) => JSON.stringify(r) + "\n").join(""),
        },
        0,
      );
      expect(stdout + stderr).not.toContain("private");
      const lines = stdout.trim().split("\n");
      const list = JSON.parse(lines[0]!) as {
        result: { tools: [{ inputSchema: unknown }] };
      };
      const reply = JSON.parse(lines[1]!) as {
        error?: unknown;
        result: { structuredContent: unknown };
      };
      expect(list.result.tools[0].inputSchema).toEqual(
        JSON.parse(readFileSync(join(block, "input.schema.json"), "utf8")),
      );
      return reply.error ?? reply.result.structuredContent;
    }
    try {
      fake(
        'console.log(JSON.stringify({threadId:"mcp:abc-123",extra:"private"}))',
      );
      for (const bad of [
        { issueId: "forge-0" },
        { issueId: "forge-01" },
        { issueId: "F-1" },
        { issueId: "a-12345678901" },
        { checkName: "x;echo" },
        { checkName: "a".repeat(65) },
        { checkName: ["lint"] },
        { projectId: "--wait" },
        { projectId: "../repo" },
        { projectId: "a".repeat(129) },
        { projectId: "x y" },
        { acceptance_cmd: "echo" },
        { provider: "other" },
        { model: "other" },
        { message: "other" },
      ]) {
        expect(call({ ...input, ...bad })).toMatchObject({ code: -32602 });
      }
      for (const path of [null, "fake t3", root, join(root, "missing")])
        expect(call(input, path)).toMatchObject({
          status: "failed",
          reason: "invalid_cli",
        });
      for (const suffix of [".CMD", ".bat"]) {
        writeFileSync(cli + suffix, "");
        expect(call(input, cli + suffix)).toMatchObject({
          status: "failed",
          reason: "cmd_unsupported",
        });
      }
      writeFileSync(cli + ".blocked", "", { mode: 0o600 });
      expect(call(input, cli + ".blocked")).toMatchObject({
        status: "failed",
        reason: "cli_failed",
      });
      expect(existsSync(log)).toBe(false);
      expect(call(input)).toEqual({
        schemaVersion: "t3.handover/1",
        issueId: input.issueId,
        checkName: input.checkName,
        status: "started",
        reason: "started",
        threadId: "mcp:abc-123",
        recordedAt: expect.any(String) as unknown,
      });
      const expected = [
        "thread",
        "start",
        "--json",
        input.projectId,
        'Forge issue forge-3413 is ready for work. Run check "lint.core-1" after reading it in your tracker.',
      ];
      expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(expected);
      for (const suffix of [".mjs", ".js"]) {
        writeFileSync(cli + suffix, readFileSync(cli), { mode: 0o600 });
        expect(call(input, cli + suffix)).toMatchObject({ status: "started" });
      }
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(
        Array<string>(3).fill(JSON.stringify(expected)),
      );
      fake('console.log("private");process.exit(1)');
      expect(call(input)).toMatchObject({
        status: "unknown",
        reason: "cli_failed",
      });
      for (const body of [
        'console.log("private")',
        'console.log(\'{"threadId":"private data"}\')',
        'console.log("{}")',
      ]) {
        fake(body);
        const reply = call(input);
        expect(reply).toMatchObject({
          status: "unknown",
          reason: "unreadable_reply",
        });
        expect(reply).not.toHaveProperty("threadId");
      }
      fake("setTimeout(()=>{},30000)");
      expect(call(input)).toMatchObject({
        status: "unknown",
        reason: "timeout",
      });
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(8);
    } finally {
      removeQuietly(root);
    }
  },
  45000,
);
