import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../../src/generated/types.ts";

const driver = resolve(
  import.meta.dirname,
  "../../assembly/agent-config/operation-driver.mjs",
);

test("mandate apply refuses overflow without writes, reapplies as a no-op and rolls back every original", () => {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-mandate-")),
  );
  try {
    const root = join(work, "config");
    const home = join(work, "home");
    const deviceRoot = join(work, "device");
    mkdirSync(home);
    mkdirSync(join(root, "instructions/shared"), { recursive: true });
    writeFileSync(
      join(root, "instructions/shared/base.md"),
      "Original rules.\r\n",
    );
    const configure = (forgeMandate: boolean, limit: number) =>
      writeFileSync(
        join(root, "agent-config.yaml"),
        `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, codex, antigravity]
  instructions: [instructions/shared/base.md]
  forgeMandate: ${forgeMandate}
budgets:
  codexAgentsMaxBytes: ${limit}
`,
      );
    const run = (verb: string) => {
      const payload = {
        root,
        deviceRoot,
        op: `setup.${verb}`,
        input: verb === "apply" ? { nonInteractive: true } : {},
        schema: `src/blocks/agent-config/schemas/${verb}-input.json`,
      };
      const { stdout, stderr, exitCode } = Bun.spawnSync(
        [Bun.which("node")!, driver, JSON.stringify(payload)],
        {
          cwd: root,
          windowsHide: true,
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            FORGE_HOME: home,
            FORGE_DEVICE_ROOT: deviceRoot,
          },
        },
      );
      if (exitCode !== 0) throw new Error(stderr.toString());
      return (JSON.parse(stdout.toString()) as { envelope: ResultEnvelope })
        .envelope;
    };
    const snapshot = () =>
      [
        ".claude/AGENTS.md",
        ".claude/CLAUDE.md",
        ".codex/AGENTS.md",
        ".gemini/AGENTS.md",
        ".gemini/GEMINI.md",
      ].map((path) => readFileSync(join(home, path)));
    configure(false, 256);
    expect(run("init").ok).toBe(true);
    expect(run("trust").ok).toBe(true);
    expect(run("apply").ok).toBe(true);
    const original = snapshot();
    configure(true, 256);
    const refused = run("apply");
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain("codexAgentsMaxBytes");
    expect(snapshot()).toEqual(original);
    configure(true, 32768);
    expect(run("trust").ok).toBe(true);
    expect(run("apply")).toMatchObject({
      ok: true,
      result: { changedSections: ["instructions"] },
    });
    const projected = snapshot();
    expect(projected[2]!.toString()).toContain("# FORGE MANDATE");
    expect(run("apply")).toMatchObject({
      ok: true,
      result: { written: [], changedSections: [] },
    });
    expect(snapshot()).toEqual(projected);
    expect(run("rollback").ok).toBe(true);
    expect(snapshot()).toEqual(original);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 60000);
