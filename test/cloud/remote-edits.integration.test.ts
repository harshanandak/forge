import { expect, test, setDefaultTimeout, afterEach } from "bun:test";
import {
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
  expect((await run()).lines).toEqual(["Nothing is waiting to be sent."]);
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
  await expect(run({ send: true })).rejects.toThrow("offlineEdits");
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
  mkdirSync(join(root, "cloud"), { mode: 0o700 });
  writeFileSync(
    join(root, "cloud", "settings.json"),
    JSON.stringify({ offlineEdits: "on" }),
    { mode: 0o600 },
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
