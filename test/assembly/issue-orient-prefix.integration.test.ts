import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { removeQuietly } from "../spawn-budget.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");
let root: string;
let device: string;

function run(command: string, args: readonly string[]): string {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    env: {
      ...inherited,
      FORGE_DEVICE_ROOT: device,
      FORGE_DEVICE_ID: "orient-prefix",
      FORGE_SESSION: "orient-prefix",
    },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr + result.stdout).toBe(0);
  return result.stdout;
}

function forge(...args: string[]): { id: string; pack: string } {
  const answer = JSON.parse(run("node", [bin, ...args])) as {
    result: { id: string; pack: string };
  };
  return answer.result;
}

function configure(idPrefix: string): void {
  write(
    ".forge/config.yaml",
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: { source: { builtin: "forge/work" }, config: { idPrefix } },
        memory: {
          source: { builtin: "forge/memory" },
          config: {
            decisions: { idPattern: "D-NNN" },
            approval: { adopt: "agent" },
          },
        },
      },
    }),
  );
}

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function guide(id: string, links: string, path: string): void {
  write(
    `docs/context/${id}.md`,
    `---\nid: ${id}\nkind: doc\ntitle: ${id} title\nstatus: active\nlinks: [${links}]\nupdated: 2026-12-11\n---\nSee \`${path}\`.\n`,
  );
}

function decided(names: string, path: string): string {
  const { id } = forge(
    "decision",
    "propose",
    "--input",
    JSON.stringify({
      title: `Decision on ${names}`,
      text: `${names} keeps its context.`,
      evidence: [`${names} cites \`${path}\`.`],
    }),
  );
  forge(
    "decision",
    "adopt",
    "--input",
    JSON.stringify({
      id,
      approval: { by: "agent", reason: "orient fixture" },
    }),
  );
  return id;
}

function changedFile(path: string): void {
  write(path, "export const cited = 1;\n");
  run("git", ["add", "--", path]);
  run("git", ["commit", "--quiet", "-m", `cite ${path}`]);
  write(path, "export const cited = 2;\n");
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "forge-orient-prefix-"));
  device = mkdtempSync(join(tmpdir(), "forge-orient-prefix-device-"));
  run("git", ["init", "--quiet"]);
  run("git", ["config", "user.email", "orient@example.test"]);
  run("git", ["config", "user.name", "Orient Test"]);
}, 60_000);

afterAll(() => {
  removeQuietly(root);
  removeQuietly(device);
}, 30_000);

test.each([
  { typed: "current", named: "earlier" },
  { typed: "earlier", named: "current" },
])(
  "issue orient finds docs and decisions naming the $named id when the $typed id is typed",
  ({ typed, named }) => {
    configure("old");
    const earlier = forge("issue", "create", "--title", `Typed ${typed}`).id;
    const number = earlier.slice(earlier.lastIndexOf("-") + 1);
    const current = `renamed-${number}`;
    const name = named === "current" ? current : earlier;
    const both = `${earlier}, ${current}`;
    const near = `bold-${number}, ${current}1`;
    const path = `src/${typed}.ts`;
    changedFile(path);
    const one = decided(name.toUpperCase(), path);
    const two = decided(both, path);
    const lookalike = decided(near, path);
    guide(`${typed}-one`, name, path);
    guide(`${typed}-both`, both, path);
    guide(`${typed}-near`, near, path);
    configure("renamed");

    const orient = forge(
      "issue",
      "orient",
      typed === "current" ? current : earlier,
    );
    expect(orient.id).toBe(current);
    const { pack } = orient;
    expect(occurrences(pack, `forge-context://doc/${typed}-one`)).toBe(1);
    expect(occurrences(pack, `forge-context://doc/${typed}-both`)).toBe(1);
    expect(pack).toContain("## Recheck");
    expect(pack).toContain(`${typed}-one — ${path}`);
    expect(occurrences(pack, `- ${one} — ${path}`)).toBe(1);
    expect(occurrences(pack, `- ${two} — ${path}`)).toBe(1);
    expect(pack).not.toContain(`${typed}-near`);
    expect(pack).not.toContain(lookalike);
  },
  120_000,
);
