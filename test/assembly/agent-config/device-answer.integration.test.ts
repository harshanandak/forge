import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { answerSetupPulls } from "../../../src/assembly/agent-config/device-answer.ts";
import {
  FAKE_SECRET,
  manifest,
  RULE,
  world,
  type Exchange,
  type World,
} from "./device-transfer-fixture.ts";

setDefaultTimeout(60_000);

const MIB = 1_048_576;
const { signal } = new AbortController();
const peer = { nodeId: "laptop" };
const onlyLaptop = (profile: string) =>
  profile === "personal" ? ["laptop"] : [];

function answering(
  w: World,
  options: Partial<Parameters<typeof answerSetupPulls>[0]> = {},
) {
  const handle = answerSetupPulls({
    root: w.desk.root,
    allowed: onlyLaptop,
    ...options,
  });
  const asked: string[] = [];
  const exchange: Exchange = (request, over) => {
    asked.push(Buffer.from(request).toString());
    return handle(request, peer, over);
  };
  const ask = async (text: string, nodeId = "laptop", over = signal) => {
    const reply = await handle(Buffer.from(text), { nodeId }, over);
    const end = reply.indexOf(10);
    return {
      line: Buffer.from(reply.subarray(0, end)).toString(),
      piece: Buffer.from(reply.subarray(end + 1)),
      size: reply.length,
    };
  };
  return { exchange, asked, ask };
}
const big = (w: World) =>
  w.desk.commit(randomBytes(MIB).toString("base64"), "notes.txt");
const start = "forge-setup/1 personal 0 ";
const restart = "forge-setup/1 refused restart";
const secondPiece = "forge-setup/1 personal 1047552 ";

async function told(w: World, exchange: Exchange, message: RegExp) {
  const head = w.laptop.git(["status", "--branch", "--porcelain=v2"]);
  const failure = await w.laptop.pull(exchange);
  expect("message" in failure && failure.message).toMatch(message);
  expect(w.laptop.git(["status", "--branch", "--porcelain=v2"])).toBe(head);
  expect(w.leftovers()).toEqual([]);
}

test("two devices share a first pull, new commits, the same version and a receiver that is ahead", async () => {
  using w = world();
  const { exchange, asked } = answering(w);
  expect(await w.laptop.pull(exchange)).toEqual({
    before: null,
    after: w.seed,
    changed: true,
  });
  const after = big(w);
  w.desk.write(RULE, "Not committed.\n");
  asked.length = 0;
  expect(await w.laptop.pull(exchange)).toEqual({
    before: w.seed,
    after,
    changed: true,
  });
  expect(asked).toEqual([`${start}${w.seed}`, `${secondPiece}${w.seed}`]);
  expect(w.laptop.rule()).toBe("Be direct.\n");
  const unchanged = { before: after, after, changed: false };
  expect(await w.laptop.pull(exchange)).toEqual(unchanged);
  const ahead = w.laptop.commit("Laptop rule.\n");
  expect(await w.laptop.pull(exchange)).toEqual({
    before: ahead,
    after: ahead,
    changed: false,
  });
  expect(w.leftovers()).toEqual([]);
});

test("only commits the receiver lacks are sent, and both sides changed keeps the folder", async () => {
  using w = world();
  big(w);
  w.follow();
  const { exchange, ask } = answering(w);
  w.desk.commit("Desk rule.\n");
  w.laptop.commit("mine\n", "mine.md");
  const have = w.laptop.git(["rev-list", "HEAD"]).split("\n").join(",");
  expect((await ask(`${start}${have}`)).size).toBeLessThan(5000);
  await told(w, exchange, /Both devices changed the configuration/);
  expect(w.laptop.refs()).toBe("refs/forge/setup/desk");
});

test("nobody is allowed by default, and a caller is allowed for one profile only", async () => {
  using w = world();
  w.follow();
  const denied = "forge-setup/1 refused not-allowed";
  const closed = answerSetupPulls({ root: w.desk.root });
  const reply = await closed(Buffer.from(start), peer, signal);
  expect(Buffer.from(reply).toString()).toBe(`${denied}\n`);
  const { ask } = answering(w);
  expect((await ask(start, "stranger")).line).toBe(denied);
  expect((await ask("forge-setup/1 work 0 ")).line).toBe(denied);
  const wide = answering(w, { allowed: () => ["laptop"] });
  expect((await wide.ask("forge-setup/1 work 0 ")).line).toBe(
    "forge-setup/1 refused wrong-profile",
  );
  await told(w, answering(w, { allowed: () => [] }).exchange, /not allowed/);
});

test("permission taken away during a download stops the next piece", async () => {
  using w = world();
  big(w);
  let names = ["laptop"];
  const { ask } = answering(w, { allowed: () => names });
  expect((await ask(start)).size).toBeLessThanOrEqual(MIB);
  names = [];
  expect((await ask(secondPiece)).line).toContain("not-allowed");
});

test("a secret in the newest commit, another profile and missing history send nothing", async () => {
  using w = world();
  w.follow();
  const { exchange } = answering(w);
  w.desk.commit(`Use ${FAKE_SECRET} here.\n`);
  w.desk.write(RULE, "Fixed but not committed.\n");
  await told(w, exchange, /problem in its newest commit/);
  w.desk.commit("Fixed.\n");
  expect(await w.laptop.pull(exchange)).toMatchObject({ changed: true });
  w.desk.commit(manifest("work"), "agent-config.yaml");
  await told(w, exchange, /different profile/);
  rmSync(join(w.desk.root, ".git"), { recursive: true });
  await told(w, exchange, /no git history. Run `git init`/);
  w.desk.init();
  await told(w, exchange, /no git history. Run `git init`/);
});

test("history over the size limit is refused", async () => {
  using w = world();
  w.follow();
  for (let part = 0; part < 9; part++)
    w.desk.commit(randomBytes(2 * MIB).toString("base64"), "notes.txt");
  const { ask, exchange } = answering(w);
  expect((await ask(start)).line).toBe("forge-setup/1 refused too-large");
  await told(w, exchange, /more history to send/);
});

test("a folder that moves during the download still delivers the version it started with", async () => {
  using w = world();
  w.follow();
  const after = big(w);
  const { exchange } = answering(w);
  let calls = 0;
  const pulled = await w.laptop.pull((request, over) => {
    if (calls++ === 1) w.desk.commit("Later.\n");
    return exchange(request, over);
  });
  expect(pulled).toMatchObject({ after });
  expect(calls).toBe(2);
});

test("a commit that lands while the scan runs is not sent unscanned", async () => {
  using w = world();
  let scanning = true;
  const late = (async () => {
    while (scanning && w.leftovers().length === 0) await nextTurn();
    return w.desk.commit(`Use ${FAKE_SECRET} here.\n`);
  })();
  const { line } = await answering(w).ask(start);
  scanning = false;
  expect(await late).not.toBe(w.seed);
  expect(line).toBe(restart);
  expect(w.leftovers()).toEqual([]);
});

test("hostile requests get no answer", async () => {
  using w = world();
  const { ask } = answering(w);
  const sha = "a".repeat(40);
  for (const text of [
    "",
    "{}",
    `${start}HEAD`,
    `${start}--all`,
    `${start}${sha},`,
    `${start}${sha} refs/heads/main`,
    `${start}${sha}\n`,
    `${start}${Array(257).fill(sha).join(",")}`,
    "forge-setup/2 personal 0 ",
    "forge-setup/1 ../personal 0 ",
    "forge-setup/1 personal -1 ",
    "forge-setup/1 personal 0x1 ",
    "forge-setup/1 personal 0 " + " ".repeat(40_000),
  ])
    expect(await ask(text).catch((error: Error) => error.message)).toBe(
      "Invalid setup request",
    );
});

test("positions that were not promised are refused", async () => {
  using w = world();
  big(w);
  const { ask } = answering(w);
  expect((await ask(secondPiece)).line).toBe(restart);
  await ask(start);
  expect((await ask("forge-setup/1 personal 5 ")).line).toBe(restart);
  expect((await ask(secondPiece)).line).not.toBe(restart);
  expect((await ask(secondPiece)).line).toBe(restart);
});

test("open downloads are few per caller and in all, and a repeat replaces its own", async () => {
  using w = world();
  big(w);
  const names = ["laptop", "b", "c"];
  const { ask } = answering(w, { allowed: () => names });
  const have = (digit: string) => `${start}${digit.repeat(40)}`;
  const busy = "forge-setup/1 refused busy";
  await ask(have("1"));
  await ask(have("2"));
  expect((await ask(have("3"))).line).toBe(busy);
  expect((await ask(have("2"))).line).not.toBe(busy);
  await ask(have("1"), "b");
  await ask(have("2"), "b");
  expect((await ask(have("1"), "c")).line).toBe(busy);
});

test("a closed connection and the time limit each drop the download", async () => {
  using w = world();
  big(w);
  const link = new AbortController();
  const { ask } = answering(w);
  await ask(start, "laptop", link.signal);
  link.abort();
  expect((await ask(secondPiece)).line).toBe(restart);
  const building = new AbortController();
  const stopped = ask(start, "laptop", building.signal).catch(() => "stopped");
  building.abort();
  expect(await stopped).toBe("stopped");
  expect(w.leftovers()).toEqual([]);
  const short = answering(w, { timeoutMs: 1500 });
  await short.ask(start);
  await Bun.sleep(1600);
  expect((await short.ask(secondPiece)).line).toBe(restart);
});

test("hooks and filters configured on the answering device never run", async () => {
  using w = world();
  const { script, ran } = w.marker();
  cpSync(script, join(w.desk.root, ".git/hooks/post-index-change"));
  for (const [key, value] of [
    ["core.fsmonitor", script],
    ["filter.mark.smudge", script],
    ["filter.mark.clean", script],
  ])
    w.desk.git(["config", key!, value!]);
  expect((await answering(w).ask(start)).line).not.toContain("refused");
  writeFileSync(
    join(w.desk.root, ".git/info/attributes"),
    "*.md filter=mark\n",
  );
  expect((await answering(w).ask(start)).line).toContain("not-ready");
  expect(ran()).toBe(false);
});

test("Node pulls the configuration over a real mesh session between two verified devices", () => {
  const cases = new URL("./device-answer-mesh-cases.ts", import.meta.url);
  const result = spawnSync("node", [fileURLToPath(cases)], {
    encoding: "utf8",
    timeout: 50_000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
