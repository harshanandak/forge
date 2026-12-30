import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createForgeEngine } from "../../src/assembly/engine.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import { idPrefixObservation } from "../../src/assembly/providers.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { ProcessPort } from "../../src/ports/process.ts";

const cwd = process.cwd();
const call = {
  cwd,
  env: { HOME: cwd, USERPROFILE: cwd },
  argv: ["issue", "list"],
};

test("a typed warm failure keeps the CLI exit code", async () => {
  const engine = createForgeEngine(1, undefined, async (options) => ({
    ...(await createAssembly(options)),
    warmCall() {
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message: "bad input",
        retry: "never",
      });
    },
  }));
  try {
    expect(await engine.run(call)).toMatchObject({ kind: "done", exitCode: 6 });
  } finally {
    await engine.close();
  }
}, 10000);

test("disconnect cancels an in-flight workspace open", async () => {
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  const engine = createForgeEngine(1, undefined, async (options) => {
    entered.resolve(options.signal);
    await release.promise;
    throw new Error("closed");
  });
  const controller = new AbortController();
  try {
    const pending = engine.run({ ...call, signal: controller.signal });
    const signal = await entered.promise;
    controller.abort();
    expect(signal?.aborted).toBe(true);
    expect(await pending).toMatchObject({ reason: "busy" });
  } finally {
    release.resolve();
    await engine.close();
  }
}, 5000);

test("a stalled Git lookup does not queue another checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-discovery-"));
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  const processPort: ProcessPort = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "git" }),
    async run(_exe, _args, options) {
      started.push(options.cwd);
      if (started.length === 1) await gate.promise;
      throw new Error("lookup ended");
    },
  };
  const lookup = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, ".git"), "gitdir: missing");
    return idPrefixObservation(dir, dir, { processPort }).catch(
      () => undefined,
    );
  };
  const calls = [lookup("one"), lookup("two")];
  try {
    await new Promise<void>((done) => setImmediate(done));
    expect(new Set(started).size).toBe(2);
  } finally {
    gate.resolve();
    await Promise.all(calls);
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);
