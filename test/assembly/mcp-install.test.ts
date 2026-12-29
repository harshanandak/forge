import { expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  rmSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installMcp } from "../../src/assembly/mcp-install.ts";

function temporaryHome(check: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "forge home "));
  try {
    check(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function refusal(run: () => unknown, home: string): string {
  try {
    run();
  } catch (error) {
    const { message } = error as Error;
    for (const place of [
      home,
      process.execPath,
      join(import.meta.dir, "..", ".."),
      "private-value",
    ])
      expect(message.includes(place)).toBe(false);
    return message;
  }
  throw new Error("Expected a refusal");
}

test("t3-code gives manual steps without creating or changing settings and refuses apply and replace", () => {
  temporaryHome((home) => {
    const run = (flags = {}) =>
      installMcp(
        { client: "t3-code", ...flags },
        { HOME: home, USERPROFILE: home },
      );
    const result = run();
    expect(result.action).toBe("manual");
    expect(result).not.toHaveProperty("path");
    expect(result.instructions).toContain("Settings > Tools");
    expect(result.instructions).toContain("stdio server named forge");
    expect(result.instructions).toContain(JSON.stringify(result.entry));
    expect(result.instructions).toContain("Start a new agent session");
    expect(result.instructions).toContain("remove that server");
    expect(readdirSync(home)).toEqual([]);
    const dir = join(home, ".t3", "userdata");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "settings.json");
    writeFileSync(path, "invalid JSON");
    expect(run()).toEqual(result);
    for (const flags of [
      { apply: true },
      { replace: true },
      { apply: true, replace: true },
    ])
      expect(refusal(() => run(flags), home)).toContain("without them");
    expect(readFileSync(path, "utf8")).toBe("invalid JSON");
    expect(readdirSync(dir)).toEqual(["settings.json"]);
  });
}, 5000);

test("cursor previews, applies once, preserves unrelated bytes, requires replace and refuses invalid JSON", () => {
  temporaryHome((home) => {
    const client = "cursor";
    const run = (apply = false, replace = false) =>
      installMcp({ client, apply, replace }, { HOME: home, USERPROFILE: home });
    const path = join(home, ".cursor", "mcp.json");
    expect(run().action).toBe("preview");
    expect(run().path).toBe(path);
    expect(existsSync(path)).toBe(false);
    expect(run(true).action).toBe("installed");
    const first = readFileSync(path, "utf8");
    expect(run(true).action).toBe("unchanged");
    expect(readFileSync(path, "utf8")).toBe(first);
    const other = '{"other":{"args":["}",","]},"n":9007199254740993}';
    for (const prior of [other, '{"mcpServers":' + other + "}"]) {
      writeFileSync(path, prior);
      const installed = run(true);
      const written = readFileSync(path, "utf8");
      const addition =
        prior === other
          ? { mcpServers: { forge: installed.entry } }
          : { forge: installed.entry };
      const undo = written.replace(
        "," + JSON.stringify(addition).slice(1, -1),
        "",
      );
      expect(undo).toBe(prior);
      writeFileSync(path, undo);
      expect(run().action).toBe("preview");
    }
    const original = {
      z: true,
      mcpServers: {
        other: { command: "private-value" },
        forge: { command: "custom" },
      },
      a: [1],
    };
    const before = JSON.stringify(original, null, "\t");
    writeFileSync(path, before);
    expect(refusal(() => run(true), home)).toContain("--replace");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(JSON.stringify(run(true, true))).not.toContain("private-value");
    const after = JSON.parse(readFileSync(path, "utf8")) as typeof original;
    after.mcpServers.forge = original.mcpServers.forge;
    expect(JSON.stringify(after, null, "\t")).toBe(before);
    expect(readFileSync(path, "utf8").startsWith('{\n\t"z"')).toBe(true);
    for (const invalid of [
      '{"private-value":',
      "{/*comment*/}",
      '{"a":1,}',
      '{"a":1,"a":2}',
      "[]",
      '{"mcpServers":null}',
    ]) {
      writeFileSync(path, invalid);
      expect(refusal(() => run(true, true), home)).toMatch(
        /strict JSON.*t3-code/,
      );
      expect(readFileSync(path, "utf8")).toBe(invalid);
    }
  });
}, 5000);
test("missing home refuses", () => {
  expect(() => installMcp({ client: "cursor" }, {})).toThrow("home");
}, 5000);
