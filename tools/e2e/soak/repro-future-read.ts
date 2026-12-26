import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildIsolatedEnv } from "./env-guard.ts";

const soakBase = process.argv[2]!;
const mainBin = resolve("dist/bin/forge.js");

function runOnce(tag: string) {
  const dir = join(soakBase, `repro-g3-${tag}-${randomUUID().slice(0, 8)}`);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".forge"), { recursive: true, mode: 0o700 });
  writeFileSync(join(repo, ".forge", "config.yaml"), "schemaVersion: forge.config/1\nblocks:\n  memory: {}\n  work: {}\n");
  writeFileSync(join(repo, ".forge", "project.json"), JSON.stringify({ schema: 1, id: randomUUID() }));
  const env = buildIsolatedEnv({ baseDir: dir, deviceId: "repro-g3", sessionId: "repro-g3-s" });
  const run = (args: string[]) => {
    const res = spawnSync("node", [mainBin, ...args], { cwd: repo, env, encoding: "utf8", windowsHide: true });
    let j: Record<string, unknown> = {};
    try { j = JSON.parse(res.stdout) as Record<string, unknown>; } catch {}
    const err = j.error as { code?: string; message?: string } | undefined;
    return { exit: res.status, ok: j.ok ?? null, code: err?.code ?? null, message: err?.message ?? null };
  };
  const seed = run(["memory", "add", "--input", JSON.stringify({ level: "device", text: "alpha marker" })]);
  const issueSeed = run(["issue", "create", "--input", JSON.stringify({ title: "seed issue" })]);
  const deviceDb = join(env.FORGE_DEVICE_ROOT!, "records.sqlite");
  const projDb = join(repo, ".forge", "state.sqlite");
  const ddb = new Database(deviceDb);
  ddb.run("INSERT INTO state_migrations (id) VALUES ('999_future_migration')");
  ddb.close();
  const hasProj = (() => {
    try {
      const pdb = new Database(projDb);
      pdb.run("INSERT INTO state_migrations (id) VALUES ('999_future_migration')");
      pdb.close();
      return true;
    } catch {
      return false;
    }
  })();
  return {
    tag,
    seedExit: seed.exit,
    issueSeedExit: issueSeed.exit,
    projDbStamped: hasProj,
    memorySearch: run(["memory", "search", "--input", JSON.stringify({ level: "device", query: "alpha" })]),
    memoryShow: run(["memory", "show", "--input", JSON.stringify({ id: "device/note-1" })]),
    memoryAdd: run(["memory", "add", "--input", JSON.stringify({ level: "device", text: "beta marker" })]),
    issueList: run(["issue", "list"]),
    issueCreate: run(["issue", "create", "--input", JSON.stringify({ title: "blocked issue" })]),
  };
}

process.stdout.write(`${JSON.stringify([runOnce("r1"), runOnce("r2")], null, 2)}\n`);
