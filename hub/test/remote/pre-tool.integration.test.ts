import { setDefaultTimeout } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hookForgeToolNames } from "../../src/contract/hooks.ts";
import {
  answer,
  base,
  guard,
  hookTests,
  idNeeded,
  preload,
  registered,
  replyOnly,
  silence,
  unconfirmed,
} from "./hook-client-fixture.ts";
setDefaultTimeout(30_000);
const test = hookTests("pre-tool");
const read = (cwd: string, file_path: unknown) =>
  guard(cwd, "Read", { file_path });
const invalid = unconfirmed("INVALID_RESPONSE");
const outage = unconfirmed("HUB_UNREACHABLE");
const modes = { normal: silence, reply_only: replyOnly };
const result = (mode: string) =>
  answer("mode", { sessionId: registered.sessionId, mode });
const mismatched = idNeeded(registered.sessionId);

test("H23 mode requires its exact operation", async (f) => {
  for (const op of [undefined, "hub.hook-session"]) {
    f.respond = () =>
      Response.json({ op, ok: true, status: "OK", result: registered });
    await f.check(guard(f.root), invalid);
    f.modes(1);
  }
});

test("H23 mode rejects malformed registration", async (f) => {
  const badSessions = [undefined, 1, "wrong"];
  const badModes = ["unknown", 1];
  const failures = [
    null,
    [],
    ...badSessions.map((sessionId) => ({ ...registered, sessionId })),
    ...badModes.map((mode) => ({ ...registered, mode })),
  ];
  const cases = [
    ...failures.map((value) => [answer("mode", value), invalid] as const),
    [Response.json({ ok: true, status: "FAIL", result: registered }), invalid],
    [answer("mode", { mode: "unregistered" }), unconfirmed("UNREGISTERED")],
    ...Object.entries(modes).map(
      ([mode, expected]) => [result(mode), expected] as const,
    ),
  ] as const;
  for (const [response, expected] of cases) {
    f.respond = () => response;
    await f.check(guard(f.root), expected);
  }
  f.modes(cases.length);
});

for (const [mode, expected] of Object.entries(modes)) {
  const own = registered.sessionId;
  const identities = [
    [own, silence],
    [undefined, mismatched],
    ["ses_foreign", mismatched],
  ] as const;
  const title = "H23 Forge tools require the registered session in " + mode;
  test(title, async (f) => {
    f.respond = () => result(mode);
    for (const tool of hookForgeToolNames("forge-hub"))
      for (const [sessionId, outcome] of identities) {
        await f.check(guard(f.root, tool, { sessionId }), outcome);
        f.modes(1);
      }
  });

  test("H23 non-exempt tools obey mode for " + mode, async (f) => {
    f.respond = () => result(mode);
    const names =
      "Write Edit MultiEdit NotebookEdit Task WebFetch WebSearch ReadMore";
    const tools = [
      ...names.split(" "),
      "mcp__forge-hub__inbox_extra",
      "mcp__other__inbox",
    ];
    for (const tool of tools)
      await f.check(guard(f.root, tool, registered), expected);
    const commands = ["cat README.md", "echo x > out", "sed -i x file"];
    commands.push("pwd\ntouch out");
    for (const command of commands)
      await f.check(guard(f.root, "Bash", { command }), expected);
    f.modes(tools.length + commands.length);
  });
}

test("H23 custom MCP server names change the exact permitted tools", async (f) => {
  f.respond = () => result("reply_only");
  const env = {
    FORGE_HUB_MCP_SERVER: "custom",
    FORGE_HUB_URL: f.url + "/base",
  };
  await f.check(guard(f.root, "mcp__custom__inbox", registered), silence, env);
  const other = guard(f.root, "mcp__forge-hub__inbox", registered);
  await f.check(other, replyOnly, env);
  f.ledger([base, base], "/base/hook/mode");
});

test("H23 every non-exempt tool obtains fresh mode", async (f) => {
  const event = guard(f.root);
  for (const [mode, expected] of Object.entries(modes)) {
    f.respond = () => result(mode);
    await f.check(event, expected);
    f.modes(1);
  }
  await f.held(event, unconfirmed("HUB_TIMEOUT"));
  f.modes(1);
  await f.close();
  await f.check(event, outage);
});

test("H23 contained read tools survive outage", async (f) => {
  const file = join(f.root, "local");
  await writeFile(file, "fixture");
  const local = [
    read(f.root, file),
    guard(f.root, "Glob", { pattern: "*" }),
    guard(f.root, "Grep", { path: ".", pattern: "fixture" }),
  ];
  for (const online of [true, false]) {
    if (!online) await f.close();
    for (const event of local) await f.check(event, silence);
  }
  await f.check(guard(f.root), outage);
  f.modes(0);
});

test("H23 literal dots stay local while traversal does not", async (f) => {
  const name = "release..notes.md";
  await writeFile(join(f.root, name), "fixture");
  f.respond = () => result("reply_only");
  await f.check(read(f.root, name), silence);
  await f.check(guard(f.root, "Glob", { pattern: name }), silence);
  const grep = guard(f.root, "Grep", { glob: name, pattern: "/api/../" });
  await f.check(grep, silence);
  f.modes(0);
  const patterns = String.raw`../* ..\* dir\../* /x/* C:\x\* C:relative \\host\share\*`;
  const cases = patterns
    .split(" ")
    .flatMap((pattern) => [
      guard(f.root, "Glob", { pattern }),
      guard(f.root, "Grep", { glob: pattern }),
    ]);
  for (const event of cases) await f.check(event, replyOnly);
  f.modes(cases.length);
  await f.close();
  for (const event of cases) await f.check(event, outage);
});

test("H23 canonical outside reads need mode", async (f) => {
  const cwd = join(f.root, "work");
  const sibling = cwd + "-outside";
  const file = join(sibling, "file");
  const link = join(cwd, "link");
  await Promise.all([mkdir(cwd), mkdir(sibling)]);
  await Promise.all([
    writeFile(file, "outside"),
    writeFile(join(cwd, "local"), "inside"),
    symlink(sibling, link, "junction"),
  ]);
  const paths = [file, join(link, "file"), "missing", 2, undefined];
  const events = paths.map((path) => read(cwd, path));
  events.push(read(join(cwd, "missing"), file));
  await f.check(read(cwd, "local"), silence);
  f.modes(0);
  for (const [mode, expected] of Object.entries(modes)) {
    f.respond = () => result(mode);
    for (const event of events) await f.check(event, expected);
    f.modes(events.length);
  }
  await f.close();
  for (const event of events) await f.check(event, outage);
});

const override = (realpath: string) =>
  preload(`import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  fs.realpath = ${realpath}; syncBuiltinESMExports();`);

for (const [name, outside] of [
  ["case-sensitive sibling", "C:\\case\\work\\file"],
  ["different volume", "D:\\Work\\file"],
] as const)
  test(
    "H23 Windows " + name + " needs mode",
    async (f) => {
      const flags = override("async (path) => path");
      const cwd = "C:\\case\\Work";
      f.respond = () => result("reply_only");
      await f.check(read(cwd, cwd + "\\file"), silence, {}, flags);
      await f.check(read(cwd, outside), replyOnly, {}, flags);
      f.modes(1);
      await f.close();
      await f.check(read(cwd, outside), outage, {}, flags);
    },
    process.platform !== "win32",
  );

test("H23 UNC and device paths bypass filesystem exemption", async (f) => {
  const flags = override("() => process.exit(79)");
  await f.check(read(f.root, "local"), { ...silence, status: 79 }, {}, flags);
  f.respond = () => result("reply_only");
  const paths = String.raw`\\host\share \\?\UNC\host\share //host/share`;
  for (const path of paths.split(" ")) {
    await f.check(read(f.root, path), replyOnly, {}, flags);
    await f.check(read(path, "local"), replyOnly, {}, flags);
  }
  f.modes(6);
});

test("H23 invalid guard input fails closed without dispatch", async (f) => {
  const event = guard(f.root);
  const failure = unconfirmed("INVALID_INPUT");
  const fields = ["cwd", "session_id", "tool_name"];
  const malformed = fields.flatMap((key) =>
    [undefined, 0, ""].map((value) => ({ ...event, [key]: value })),
  );
  const invalidJson = ["not JSON", "null", "[]", "1", {}];
  const invalidFields = [guard(f.root, "Read", []), ...malformed];
  for (const input of [...invalidJson, ...invalidFields])
    await f.check(input, failure);
  await f.check(event, failure, { FORGE_HUB_MCP_SERVER: "bad/name" });
  f.modes(0);
});
