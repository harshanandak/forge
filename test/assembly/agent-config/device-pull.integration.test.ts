import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedGit } from "../../../src/assembly/agent-config/git-sync.ts";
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
const reply = (line: string, piece: Uint8Array = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(`forge-setup/1 ${line}\n`), piece]);
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function bundle(w: World, ...range: readonly string[]) {
  const path = join(w.work, "stub-bundle");
  w.desk.git(["bundle", "create", "-q", path, "HEAD", ...range]);
  const bytes = readFileSync(path);
  rmSync(path);
  return { commit: w.desk.head(), bytes };
}
function serve(
  { commit, bytes }: ReturnType<typeof bundle>,
  pieceBytes = 200,
  seen: string[] = [],
): Exchange {
  return (request) => {
    seen.push(Buffer.from(request).toString());
    const at = Number(seen.at(-1)!.split(" ")[2]);
    return Promise.resolve(
      reply(
        `${commit} ${bytes.length} ${digest(bytes)}`,
        bytes.subarray(at, at + pieceBytes),
      ),
    );
  };
}
async function refused(
  w: World,
  exchange: Exchange,
  expected: { code: string; message: RegExp },
) {
  const before = w.laptop.git(["status", "-z", "--branch", "--porcelain=v2"]);
  const failure = await w.laptop.pull(exchange);
  expect(failure).toMatchObject({ code: expected.code });
  expect("message" in failure && failure.message).toMatch(expected.message);
  expect(w.laptop.git(["status", "-z", "--branch", "--porcelain=v2"])).toBe(
    before,
  );
  expect(w.leftovers()).toEqual([]);
}
const mismatch = { code: "ACCOUNT_INTEGRITY", message: /does not match/ };

test("new commits arrive in pieces and fast-forward the folder without activating anything", async () => {
  using w = world();
  w.follow();
  const after = w.desk.commit("Be brief.\n");
  const seen: string[] = [];
  const sent = bundle(w, `^${w.seed}`);
  expect(await w.laptop.pull(serve(sent, 200, seen))).toEqual({
    before: w.seed,
    after,
    changed: true,
  });
  expect(w.laptop.rule()).toBe("Be brief.\n");
  expect(seen.length).toBe(Math.ceil(sent.bytes.length / 200));
  expect(seen.slice(0, 2)).toEqual([
    `forge-setup/1 personal 0 ${w.seed}`,
    `forge-setup/1 personal 200 ${w.seed}`,
  ]);
  expect(w.leftovers()).toEqual([]);
  expect(w.laptop.git(["branch", "--format=%(refname:short)"])).toBe("main");
  expect(
    readFileSync(join(w.laptop.deviceRoot, "agent-config-trust.json"), "utf8"),
  ).toContain('"revision": 0');
});

test("the first pull fills an empty folder that is bound to the profile", async () => {
  using w = world();
  expect(await w.laptop.pull(serve(bundle(w)))).toEqual({
    before: null,
    after: w.seed,
    changed: true,
  });
  expect(w.laptop.rule()).toBe("Be direct.\n");
  expect(w.laptop.git(["status", "--porcelain"])).toBe("");
});

test("the same version and a receiver that is ahead both stay as they are", async () => {
  using w = world();
  w.follow();
  const nothing = { commit: w.seed, bytes: Buffer.alloc(0) };
  const unchanged = (head: string) => ({
    before: head,
    after: head,
    changed: false,
  });
  expect(await w.laptop.pull(serve(nothing))).toEqual(unchanged(w.seed));
  const ahead = w.laptop.commit("Laptop rule.\n");
  expect(await w.laptop.pull(serve(nothing))).toEqual(unchanged(ahead));
  expect(await w.laptop.pull(serve(bundle(w)))).toEqual(unchanged(ahead));
  await refused(w, serve({ ...nothing, commit: "a".repeat(40) }), mismatch);
});

test.each([true, false])(
  "when both sides changed the printed commands compare and merge (shared history: %p)",
  async (shared) => {
    using w = world();
    if (shared) w.follow();
    else {
      w.laptop.write("agent-config.yaml", manifest());
      w.laptop.write(RULE, "Be kind.\n");
    }
    w.laptop.commit("mine\n", shared ? "skills/mine.md" : "notes.md");
    const theirs = w.desk.commit("theirs\n", "theirs.md");
    await refused(w, serve(bundle(w)), {
      code: "INPUT_CONFLICT",
      message: /Both devices changed .* folder is unchanged/,
    });
    const failure = await w.laptop.pull(serve(bundle(w)));
    const commands = [
      ...("message" in failure ? failure.message : "").matchAll(/`git (.*?)`/g),
    ].map((match) => match[1]!.split(" "));
    expect(commands).toHaveLength(2);
    expect(w.laptop.refs()).toBe("refs/forge/setup/desk");
    expect(w.laptop.git(commands[0]!)).toContain("> ");
    if (shared) w.laptop.git([...commands[1]!, "--no-edit"]);
    else w.laptop.git([...commands[1]!, "--no-edit", "-X", "ours"]);
    w.laptop.git(["merge-base", "--is-ancestor", theirs, "HEAD"]);
  },
);

test("a folder without its own git history, an unbound device and unsaved changes stop before asking", async () => {
  using w = world();
  const never: Exchange = () => Promise.reject(new Error("asked"));
  const plain = w.device("plain");
  for (const prepare of [
    () => undefined,
    () => Bun.spawnSync(["git", "init", "-q", w.work]),
  ]) {
    prepare();
    const failure = await plain.pull(never);
    expect(failure).toMatchObject({ code: "CONTEXT_MISSING" });
    expect("message" in failure && failure.message).toContain("`git init`");
  }
  w.follow();
  w.laptop.write("notes.md", "unsaved\n");
  await refused(w, never, {
    code: "INPUT_CONFLICT",
    message: /uncommitted changes/,
  });
  rmSync(join(w.laptop.root, "notes.md"));
  w.laptop.bind("work");
  await refused(w, never, { code: "INPUT_CONFLICT", message: /bound to a/ });
  rmSync(join(w.laptop.deviceRoot, "agent-config-trust.json"));
  await refused(w, never, {
    code: "CONTEXT_MISSING",
    message: /forge setup init/,
  });
});

test("a commit with a secret, a broken configuration or another profile never moves the folder", async () => {
  using w = world();
  w.follow();
  w.desk.commit(`Use ${FAKE_SECRET} here.\n`);
  await refused(w, serve(bundle(w)), {
    code: "INPUT_INVALID",
    message: /Problems found/,
  });
  w.desk.commit("Fixed.\n");
  w.desk.commit(manifest("work"), "agent-config.yaml");
  await refused(w, serve(bundle(w)), {
    code: "INPUT_CONFLICT",
    message: /different profile/,
  });
  expect(w.laptop.refs()).toBe("");
});

test("a secret that is only in older history arrives, as it does through a git remote", async () => {
  using w = world();
  w.follow();
  w.desk.commit(`Use ${FAKE_SECRET} here.\n`);
  const after = w.desk.commit("Removed.\n");
  expect(await w.laptop.pull(serve(bundle(w)))).toMatchObject({ after });
});

test("a commit that unpacks beyond the limit is refused before it is written out", async () => {
  using w = world();
  w.follow();
  for (let part = 0; part < 5; part++)
    w.desk.commit("x".repeat(14 * MIB), `notes/${part}.md`);
  await refused(w, serve(bundle(w), MIB / 2), {
    code: "LIMIT_EXCEEDED",
    message: /unpacks to too much/,
  });
});

test("answers that do not match their description are thrown away", async () => {
  using w = world();
  w.follow();
  w.desk.commit("Be brief.\n");
  const good = bundle(w);
  const size = good.bytes.length;
  const sha = digest(good.bytes);
  const line = `${good.commit} ${size} ${sha}`;
  const flipped = Buffer.from(good.bytes);
  flipped[size - 30]! ^= 1;
  const once =
    (first: Uint8Array, then: Uint8Array): Exchange =>
    (request) =>
      Promise.resolve(Buffer.from(request).includes(" 0 ") ? first : then);
  const half = reply(line, good.bytes.subarray(0, 100));
  const rest = good.bytes.subarray(100);
  for (const bad of [
    reply(line, flipped),
    reply(line, Buffer.concat([good.bytes, Buffer.from("x")])),
    reply(`${"b".repeat(40)} ${size} ${sha}`, good.bytes),
    reply(`HEAD ${size} ${sha}`, good.bytes),
    reply(`${line} refs/heads/main`, good.bytes),
    reply("refused `rm -rf`"),
    Buffer.from(line),
    Buffer.alloc(0),
    reply(`${good.commit} ${2 * MIB} ${sha}`, Buffer.alloc(MIB)),
  ])
    await refused(w, once(bad, bad), mismatch);
  let empty = 0;
  await refused(
    w,
    () =>
      empty++ < 3
        ? Promise.resolve(reply(line))
        : Promise.reject(new Error("asked again")),
    mismatch,
  );
  let asked = 0;
  await refused(
    w,
    () =>
      Promise.resolve(
        asked++ ? reply(`${w.seed} ${size} ${sha}`, rest.subarray(0, 9)) : half,
      ),
    mismatch,
  );
  expect(asked).toBe(2);
  await refused(w, once(reply(`${good.commit} ${16 * MIB + 1} ${sha}`), half), {
    code: "LIMIT_EXCEEDED",
    message: /more history/,
  });
  await refused(w, once(reply("refused not-allowed"), half), {
    code: "UNAVAILABLE",
    message: /has not allowed this device/,
  });
  expect(w.laptop.refs()).toBe("");
});

test("a reply over one mebibyte is refused even when its content is right", async () => {
  using w = world();
  w.follow();
  w.desk.commit(randomBytes(MIB).toString("base64"), "notes.txt");
  await refused(w, serve(bundle(w), 2 * MIB), mismatch);
});

test("a sparse checkout cannot hide a secret from the scan", async () => {
  using w = world();
  w.follow();
  w.laptop.git(["config", "core.sparseCheckout", "true"]);
  writeFileSync(
    join(w.laptop.root, ".git/info/sparse-checkout"),
    "/*\n!/hooks/\n",
  );
  w.desk.commit(`echo ${FAKE_SECRET}\n`, "hooks/start.sh");
  await refused(w, serve(bundle(w)), {
    code: "INPUT_INVALID",
    message: /Problems found/,
  });
});

test("every isolated git call overrides the settings and variables that could start a program", async () => {
  using w = world();
  const unsafe = {
    "core.hooksPath": ["hooks", "/dev/null"],
    "core.fsmonitor": ["watch", "false"],
    "core.alternateRefsCommand": ["refs", "true"],
    "credential.helper": ["store", ""],
    "diff.external": ["tool", ""],
    "merge.verifySignatures": ["true", "false"],
    "submodule.recurse": ["true", "false"],
    "fetch.fsckObjects": ["false", "true"],
    "maintenance.auto": ["true", "false"],
  };
  for (const [key, [value]] of Object.entries(unsafe))
    w.desk.git(["config", key, value!]);
  w.desk.git(["config", "alias.shown", "!env"]);
  Object.assign(process.env, { GIT_SSH: "tool", SSH_ASKPASS: "tool" });
  const git = isolatedGit(w.desk.root, 10_000);
  for (const [key, [, expected]] of Object.entries(unsafe)) {
    const { stdout } = await git.run("config", ["config", "--get", key]);
    expect([key, stdout.trim()]).toEqual([key, expected!]);
  }
  const { stdout } = await git.run("shown", ["shown"]);
  for (const line of [
    "GIT_ALLOW_PROTOCOL=file",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_NO_LAZY_FETCH=1",
    "GIT_NO_REPLACE_OBJECTS=1",
    "GIT_TERMINAL_PROMPT=0",
  ])
    expect(stdout.split(/\r?\n/)).toContain(line);
  expect(stdout).not.toMatch(/^(?:GIT_SSH|SSH_ASKPASS)=/m);
});

test("a lost connection, a cancellation and the time limit each leave nothing behind", async () => {
  using w = world();
  w.follow();
  w.desk.commit("Be brief.\n");
  const answer = serve(bundle(w));
  let calls = 0;
  await refused(
    w,
    (request, signal) =>
      calls++ ? Promise.reject(new Error("gone")) : answer(request, signal),
    { code: "UNAVAILABLE", message: /stopped answering/ },
  );
  const hang: Exchange = (_request, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const cancel = new AbortController();
  const asked: string[] = [];
  const counted = serve(bundle(w), 200, asked);
  const pulls: [Exchange, Parameters<typeof w.laptop.pull>[1]][] = [
    [hang, { timeoutMs: 1500 }],
    [
      (request, signal) => {
        cancel.abort();
        return counted(request, signal);
      },
      { signal: cancel.signal },
    ],
  ];
  for (const [exchange, options] of pulls) {
    const failure = await w.laptop.pull(exchange, options);
    expect(failure).toMatchObject({ code: "UNAVAILABLE" });
    expect("message" in failure && failure.message).toMatch(
      /cancelled or took too long/,
    );
    expect(w.laptop.head()).toBe(w.seed);
    expect(w.leftovers()).toEqual([]);
  }
  expect(asked).toHaveLength(1);
});

test("a malformed git object in the download is refused by git's object checks", async () => {
  using w = world();
  w.follow();
  const tree = w.desk.git(["rev-parse", "HEAD^{tree}"]);
  const who = "x <x@example.test 1700000000 +0000";
  const commit = w.desk.git(
    ["hash-object", "-t", "commit", "-w", "--literally", "--stdin"],
    `tree ${tree}\nparent ${w.seed}\nauthor ${who}\ncommitter ${who}\n\nbad\n`,
  );
  w.desk.git(["update-ref", "HEAD", commit]);
  await refused(w, serve(bundle(w)), {
    code: "UNAVAILABLE",
    message: /git fetch failed/,
  });
});

test("programs named by git configuration never run during a pull", async () => {
  using w = world();
  w.follow();
  const { script, ran } = w.marker();
  const hooks = join(w.laptop.root, ".git/hooks");
  for (const hook of [
    "reference-transaction",
    "post-merge",
    "post-index-change",
    "post-checkout",
  ])
    cpSync(script, join(hooks, hook));
  writeFileSync(
    join(w.laptop.root, ".git/objects/info/alternates"),
    `${join(w.desk.root, ".git/objects")}\n`,
  );
  for (const [key, value] of [
    ["core.hooksPath", hooks],
    ["core.fsmonitor", script],
    ["core.alternateRefsCommand", script],
    ["credential.helper", script],
    ["diff.external", script],
    ["merge.verifySignatures", "true"],
    ["gpg.program", script],
  ])
    w.laptop.git(["config", key!, value!]);
  const rewrite = `[url "ext::${script} "]\n\tinsteadOf = /\n[protocol "ext"]\n\tallow = always\n`;
  writeFileSync(join(w.home, ".gitconfig"), rewrite);
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.ext::${script} .insteadOf`,
    GIT_CONFIG_VALUE_0: "/",
    GIT_ALLOW_PROTOCOL: "ext:file",
  });
  const after = w.desk.commit("Be brief.\n");
  expect(await w.laptop.pull(serve(bundle(w)))).toMatchObject({ after });
  expect(ran()).toBe(false);
  w.desk.commit("Again.\n");
  w.laptop.git(["config", `url.ext::${script} .insteadOf`, "/"]);
  w.laptop.git(["config", "protocol.ext.allow", "always"]);
  expect(await w.laptop.pull(serve(bundle(w)))).toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(ran()).toBe(false);
});

test("a filter on any file, sent or local, is refused before it can run", async () => {
  using w = world();
  w.follow();
  const { script, ran } = w.marker();
  for (const side of ["clean", "smudge"])
    w.laptop.git(["config", `filter.mark.${side}`, script]);
  w.desk.write("notes.txt", "note\n");
  w.desk.commit("notes.txt filter=mark\n", ".gitattributes");
  const filtered = { code: "INPUT_CONFLICT", message: /Git filter mark/ };
  await refused(w, serve(bundle(w)), filtered);
  expect(ran()).toBe(false);
  writeFileSync(
    join(w.laptop.root, ".git/info/attributes"),
    "*.md filter=mark\n",
  );
  w.laptop.write(RULE, "Be direct!\n");
  expect(await w.laptop.pull(serve(bundle(w)))).toMatchObject({
    code: filtered.code,
    message: expect.stringMatching(filtered.message) as string,
  });
  expect(ran()).toBe(false);
});
