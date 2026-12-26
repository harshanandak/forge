import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installMcp } from "../../src/assembly/mcp-install.ts";

for (const client of ["cursor", "t3-code"]) {
  test(
    client + " preview, apply, drift, replace and manual undo",
    () => {
      const home = mkdtempSync(join(tmpdir(), "forge home "));
      const run = (apply = false, replace = false) =>
        installMcp(
          { client, apply, replace },
          { HOME: home, USERPROFILE: home },
        );
      const path = join(
        home,
        client === "cursor" ? ".cursor/mcp.json" : ".t3/userdata/settings.json",
      );
      expect(run().path).toBe(path);
      expect(existsSync(path)).toBe(false);
      expect(run(true).action).toBe("installed");
      expect(run(true).action).toBe("unchanged");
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
      expect(() => run(true)).toThrow("replace");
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
        expect(() => run(true, true)).toThrow(/strict JSON.*--mcp/);
        expect(readFileSync(path, "utf8")).toBe(invalid);
      }
    },
    5000,
  );
}
test("missing home refuses", () => {
  expect(() => installMcp({ client: "cursor" }, {})).toThrow("home");
}, 5000);
