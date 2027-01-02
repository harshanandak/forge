import { expect, test, setDefaultTimeout, afterEach } from "bun:test";
import {
  statSync,
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openCommandOutbox } from "../../src/assembly/command-outbox.ts";
import { remoteEdits } from "../../src/assembly/remote-edits.ts";

setDefaultTimeout(30000);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-edits-"));
  roots.push(root);
  const deps = {
    signal: new AbortController().signal,
    root,
    deviceRoot: root,
    home: root,
    env: {},
  };
  return { root, run: (input = {}) => remoteEdits(deps, input) };
}
test("empty and unreadable queues remain untouched", async () => {
  const { root, run } = fixture();
  expect((await run()).lines).toEqual([
    "Offline edits are off.",
    "Nothing is waiting to be sent.",
  ]);
  const path = join(root, "command-outbox.sqlite");
  writeFileSync(path, "broken", { flag: "wx", mode: 0o600 });
  await expect(run()).rejects.toThrow("Cannot read");
  expect(readFileSync(path, "utf8")).toBe("broken");
});
test("signed out with sending off, inspect and discard across Homes without exposing content", async () => {
  const { root, run } = fixture();
  const box = await openCommandOutbox(root);
  try {
    for (const project of ["one", "one", "one", "two"])
      box.enqueue(
        {
          project,
          origin: "https://home.example",
          epoch: "epoch",
          tokenId: "marker-id",
          requestId: "request",
          savedAt: 1000,
          actor: { id: "agent", kind: "agent" },
          session: { id: "session", device: "device" },
          op: "issue.comment",
          input: { id: "demo-1", body: "marker-body" },
        },
        () => true,
      );
    box.attempt("Q2", 10, 20);
    box.block("Q3", "not delivered in time");
    box.attempt("Q4", 10, 20);
    box.sent("Q4", "demo-1-C1");
  } finally {
    await box.close();
  }
  await expect(run({ send: true })).rejects.toThrow(
    "forge remote edits --offline on",
  );
  await run({ offline: "on" });
  await run({ offline: "off" });
  const shown = await run();
  expect(JSON.stringify(shown)).not.toContain("marker");
  expect(shown.entries.map((e) => e.state)).toEqual([
    "waiting",
    "attempting",
    "blocked",
    "sent",
  ]);
  expect(shown.entries[3]).toMatchObject({
    project: "two",
    permanentId: "demo-1-C1",
  });
  expect(shown.entries[2]).toMatchObject({
    issue: "demo-1",
    reason: "not delivered in time",
  });
  await expect(run({ discard: "Q2" })).rejects.toThrow("--maybe-sent");
  expect((await run()).entries).toHaveLength(4);
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: "11111111-1111-4111-8111-111111111111" }),
  );
  writeFileSync(
    join(root, ".forge", "local.json"),
    JSON.stringify({
      schema: 1,
      identity: "11111111-1111-4111-8111-111111111111",
      origin: "https://home.example",
      project: "one",
    }),
  );
  expect((await run()).entries.map((e) => e.ref)).toEqual(["Q1", "Q2", "Q3"]);
  expect((await run({ all: true })).entries).toHaveLength(4);
  const cli = (...args: string[]) =>
    Bun.spawnSync({
      cmd: [
        "node",
        join(import.meta.dir, "../../dist/bin/forge.js"),
        "remote",
        "edits",
        ...args,
      ],
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        FORGE_DEVICE_ROOT: root,
      },
    });
  const plain = cli().stdout.toString();
  expect(plain).toContain("Q1 issue.comment demo-1 waiting");
  expect(plain).not.toContain("marker");
  expect(plain).not.toContain("Q4");
  const dry = cli("--discard", "Q1", "--dry-run");
  expect(dry.stdout.toString()).toContain("dry-run");
  expect((await run()).entries).toHaveLength(3);
  expect(cli("--offline", "on").stdout.toString()).toContain(
    "Offline edits are on",
  );
  const sent = cli("--send", "--json");
  expect(sent.stdout.toString()).not.toContain("marker");
  expect(
    (
      JSON.parse(sent.stdout.toString()) as {
        result?: { entries: { ref: string }[] };
      }
    ).result?.entries.map((e: { ref: string }) => e.ref),
  ).toEqual(["Q1", "Q2", "Q3"]);
  for (const discard of ["Q1", "Q2", "Q3", "Q4"])
    expect(
      (await run({ discard, maybeSent: discard === "Q2" })).lines.join(" "),
    ).toContain(discard);
  expect((await run()).entries).toHaveLength(0);
});

test("switching offline edits is local, repeatable and preserves settings", async () => {
  const { root, run } = fixture();
  const folder = join(root, "cloud");
  mkdirSync(folder, { mode: 0o700 });
  const path = join(folder, "settings.json");
  writeFileSync(path, '{"offlineEdits":"on","other":{"key":1}}');
  if (process.platform !== "win32") chmodSync(path, 0o644);
  expect((await run()).offline).toBe("off");
  for (const offline of ["on", "on", "off", "off"]) {
    expect((await run({ offline })).lines.join(" ")).toContain(
      "Offline edits are " + offline,
    );
    expect(await run()).toMatchObject({ offline });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      other: { key: 1 },
      offlineEdits: offline,
    });
  }
  writeFileSync(path, "{");
  await run({ offline: "on" });
  expect((await run()).lines).toContain("Offline edits are on.");
  linkSync(path, join(root, "linked"));
  await expect(run({ offline: "off" })).rejects.toThrow(/integrity|private/);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    offlineEdits: "on",
  });
});

test("offline must be used alone", async () => {
  const { run } = fixture();
  for (const flag of [
    { send: true },
    { discard: "Q1" },
    { maybeSent: true },
    { all: true },
  ])
    await expect(run({ offline: "on", ...flag })).rejects.toThrow("--offline");
});

test("settings with a BOM retain other keys when switched", async () => {
  const { root, run } = fixture();
  await run({ offline: "on" });
  const path = join(root, "cloud", "settings.json");
  writeFileSync(path, '\uFEFF{"offlineEdits":"on","other":1}');
  expect((await run()).offline).toBe("on");
  await run({ offline: "off" });
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    offlineEdits: "off",
    other: 1,
  });
}, 30_000);

test("listing and sending explain damaged and oversized settings", async () => {
  const { root, run } = fixture();
  await run({ offline: "on" });
  const path = join(root, "cloud", "settings.json");
  for (const text of ["{", " ".repeat(1048577)]) {
    writeFileSync(path, text);
    const reason = (await run()).lines[1]!;
    expect(reason).toContain(
      text === "{" ? "Run forge remote edits --offline on." : "private",
    );
    await expect(run({ send: true })).rejects.toThrow(reason);
  }
  await expect(run({ offline: "on" })).rejects.toThrow(/integrity|private/);
  expect(statSync(path).size).toBe(1048577);
}, 30_000);
import { present, unavailableCopy } from "../../src/assembly/comment-views.ts";
import { respond } from "../../src/surface/result.ts";

test("only matching comments follow Home records and delivery notices appear once", async () => {
  const { root } = fixture();
  const home = {
    origin: "https://home.example",
    project: "one",
    tokenId: "token",
    device: "device",
  };
  const box = await openCommandOutbox(root);
  try {
    for (const [id, body, project] of [
      ["demo-1", "first", "one"],
      ["demo-1", "second", "one"],
      ["demo-1", "third", "one"],
      ["demo-2", "other issue", "one"],
      ["demo-1", "other Home", "two"],
      ["demo-1", "delivered", "one"],
    ] as const)
      box.enqueue(
        {
          ...home,
          project,
          epoch: "epoch",
          tokenId: "token",
          requestId: "request",
          savedAt: 1000,
          actor: { id: "agent", kind: "agent" },
          session: { id: "session", device: "device" },
          op: "issue.comment",
          input: { id, body },
        },
        () => true,
      );
    for (const origin of [home.origin, "https://other.example"])
      box.enqueue(
        {
          ...home,
          origin,
          epoch: "epoch",
          tokenId: "token",
          requestId: "creation",
          savedAt: 1000,
          actor: { id: "agent", kind: "agent" },
          session: { id: "session", device: "device" },
          op: "issue.create",
          input: {
            title: origin === home.origin ? "own title" : "foreign title",
          },
        },
        () => true,
      );
    box.attempt("Q2", 10, 20);
    box.block("Q3", "expired");
    box.attempt("Q6", 10, 20);
    box.sent("Q6", "C1");
  } finally {
    await box.close();
  }
  const id = "demo-1";
  const answer = {
    ok: true,
    op: "issue.comments",
    status: "OK",
    result: { records: [{ revision: 7 }], next: "cursor" },
    warnings: [],
  } as const;
  const read = () => present(root, home, answer.op, { id }, answer);
  for (const other of [
    { tokenId: "other", device: "device" },
    { tokenId: "token", device: "other" },
  ]) {
    const foreign = await present(
      root,
      { ...home, ...other },
      answer.op,
      { id },
      answer,
    );
    const creations = await present(
      root,
      { ...home, ...other },
      "issue.list",
      {},
      { ...answer, result: { items: [] } },
    );
    expect(creations.local).toEqual([{ message: "Q7 needs a decision." }]);
    expect(JSON.stringify(foreign)).not.toContain("first");
    expect(JSON.stringify(foreign)).toContain("Q1 needs a decision");
    expect(JSON.stringify(foreign)).not.toContain("Q6 sent");
  }
  const first = await read();
  expect(first.result).toEqual(answer.result);
  const text = respond(first, true).stdout;
  for (const mark of [
    "not sent yet (Q1)",
    "may have arrived (Q2)",
    "needs a decision (Q3)",
    "first",
    "second",
    "third",
    "Q6 sent.",
    "Q3 needs a decision.",
  ])
    expect(text).toContain(mark);
  for (const hidden of ["other issue", "other Home", "delivered"])
    expect(text).not.toContain(hidden);
  expect(JSON.stringify(await read())).not.toContain("Q6 sent.");
  const list = {
    ...answer,
    result: { items: [{ id, revision: 8 }, { id: "demo-3" }], next: "cursor" },
  };
  const page = await present(root, home, "issue.list", {}, list);
  expect(page.result).toEqual(list.result);
  expect(respond(page, true).stdout).toContain(
    "not created yet (Q7): own title",
  );
  expect(JSON.stringify(page)).not.toContain("foreign title");
  expect(await present(root, undefined, "issue.list", {}, list)).toBe(list);
  expect(respond(page, true).stdout).toContain(
    "3 comments wait on this device",
  );
  expect(
    JSON.stringify(
      await present(root, home, "issue.show", { id: "demo-2" }, answer),
    ),
  ).toContain("1 comment waits on this device");
  for (const copy of [
    undefined,
    {
      result: {
        lease: { live: true },
        attempts: [{ live: true }],
        participants: [{ live: true }],
        revision: 7,
      },
      fetchedAt: 1,
    },
  ]) {
    const warnings = [{ code: "UNAVAILABLE", message: "cache warning" }];
    expect(unavailableCopy(answer.op, copy, 720001, warnings).warnings).toEqual(
      warnings,
    );
    const offline = await present(
      root,
      home,
      answer.op,
      { id },
      unavailableCopy(answer.op, copy, 720001),
    );
    expect(offline.status).toBe("INCOMPLETE");
    expect(JSON.stringify(offline)).toContain(
      copy ? "12 minutes ago" : "no copy",
    );
    expect(JSON.stringify(offline)).not.toContain("live");
    expect(JSON.stringify(offline)).toContain("first");
  }
});
test("missing copies retain cache warnings", () => {
  const warnings = [{ code: "UNAVAILABLE", message: "cache warning" }];
  expect(
    unavailableCopy("issue.show", undefined, 0, warnings).warnings,
  ).toEqual(warnings);
}, 10000);
test("disabled views bypass a broken outbox while enabled views retain the answer", async () => {
  const { root } = fixture();
  writeFileSync(join(root, "command-outbox.sqlite"), "broken", { mode: 0o600 });
  const answer = {
    ok: true,
    op: "issue.show",
    status: "OK",
    result: { revision: 2 },
    warnings: [],
  } as const;
  expect(await present(root, undefined, answer.op, {}, answer)).toBe(answer);
  const view = await present(
    root,
    { origin: "home", project: "one" },
    answer.op,
    {},
    answer,
  );
  expect(view.result).toEqual(answer.result);
  expect(view.warnings[0]?.message).toContain("waiting");
});

test("views leave a missing outbox untouched and report orphaned journals", async () => {
  const { root } = fixture();
  const home = { origin: "home", project: "one" };
  const answer = {
    ok: true,
    op: "issue.show",
    status: "OK",
    result: { revision: 2 },
    warnings: [],
  } as const;
  const view = () => present(root, home, answer.op, {}, answer);
  expect(await view()).toBe(answer);
  for (const suffix of ["-wal", "-journal"]) {
    const path = join(root, "command-outbox.sqlite" + suffix);
    writeFileSync(path, "orphan");
    expect((await view()).warnings[0]?.message).toContain("waiting");
    rmSync(path);
  }
  expect(() => statSync(join(root, "command-outbox.sqlite"))).toThrow();
}, 30000);

test("an offline issue list hides saved claims on every item", () => {
  const claims = { lease: {}, attempts: [{}], participants: [{}] };
  const copy = {
    fetchedAt: 1,
    result: {
      items: [
        { id: "demo-1", title: "kept", ...claims },
        { id: "demo-2", ...claims },
      ],
      next: "cursor",
    },
  };
  expect(unavailableCopy("issue.list", copy, 2).result).toEqual({
    items: [{ id: "demo-1", title: "kept" }, { id: "demo-2" }],
    next: "cursor",
  });
}, 10000);
