import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function requireBin(): string {
  const value = process.env.FORGE_BIN;
  if (!value) throw new Error("FORGE_BIN is required");
  return value;
}
const bin = requireBin();
type Out = { result?: Record<string, unknown>; error?: { code?: string } };
type Cli = (args: string[], code?: number, session?: string) => Out;
const j = JSON.stringify;

function sandbox(blocks: string[], fn: (cli: Cli) => void): void {
  const root = mkdtempSync(join(tmpdir(), "forge-holdout-case-"));
  const p = join(root, "p");
  mkdirSync(p, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    FORGE_DEVICE_ROOT: join(root, "d"),
  };
  const cli: Cli = (args, code = 0, s) => {
    const r = spawnSync(process.execPath, [bin, ...args, "--json"], {
      cwd: p,
      env: s ? { ...env, FORGE_SESSION: s } : env,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(r.status, code, `${args.join(" ")}: ${r.stdout}\n${r.stderr}`);
    return JSON.parse(r.stdout) as Out;
  };
  try {
    const rev = cli(["config", "show"]).result?.revision;
    const patch = blocks.map((n) => ({
      op: "set",
      path: `/blocks/${n}`,
      value: {
        source: { builtin: `forge/${n}` },
        ...(n === "work" ? { bind: { state: "core" } } : {}),
      },
    }));
    cli(["config", "apply", "--input", j({ expectRevision: rev, patch })]);
    fn(cli);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const addIssue = (cli: Cli, title: string) =>
  String(cli(["issue", "create", "--title", title]).result?.id);
const claim = (cli: Cli, id: string, s: string) =>
  cli(["issue", "claim", id], 0, s).result?.generation;
const close = (id: string, g: unknown, extra = {}) => [
  "issue",
  "close",
  "--input",
  j({ id, leaseGeneration: g, ...extra }),
];

void test("create, claim, close, persist", { timeout: 30_000 }, () => {
  sandbox(["work", "memory"], (cli) => {
    const id = addIssue(cli, "Holdout");
    const c = cli(
      close(id, claim(cli, id, "s1"), { withoutReceipt: "ok" }),
      0,
      "s1",
    );
    assert.equal(c.result?.status, "closed");
    const note = cli([
      "memory",
      "add",
      "--input",
      j({ text: "kept", level: "device" }),
    ]);
    assert.equal(cli(["issue", "show", id]).result?.status, "closed");
    const shown = cli(["memory", "show", String(note.result?.id)]).result
      ?.note as { text: { text: string } };
    assert.equal(shown.text.text, "kept");
  });
});

void test("refuse close without receipt", { timeout: 30_000 }, () => {
  sandbox(["work"], (cli) => {
    const id = addIssue(cli, "No receipt");
    assert.equal(
      cli(close(id, claim(cli, id, "s2")), 1, "s2").error?.code,
      "RECEIPT_REQUIRED",
    );
  });
});

void test("refuse secret in memory note", { timeout: 30_000 }, () => {
  sandbox(["memory"], (cli) => {
    const secret = ["gh", "p_", "A".repeat(36)].join("");
    const err = cli(
      ["memory", "add", "--input", j({ text: secret, level: "device" })],
      6,
    );
    assert.equal(err.error?.code, "INPUT_INVALID");
    assert.equal(j(err).includes(secret), false);
  });
});
