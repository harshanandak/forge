import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";

test("Node rejects a minimum reader version truncated at an embedded NUL", () => {
  const script = `
    import { throws } from "node:assert/strict";
    import { Registry } from "./src/serve/registry.ts";
    import { makeDatabase } from "./test/serve/support.ts";

    const db = makeDatabase();
    new Registry(db).init();
    db.exec("INSERT INTO serve_meta VALUES ('min_reader_version', '1' || char(0) || 'x')");
    throws(() => new Registry(db), /data folder is not valid\\.$/);
    db.close();
  `;
  expect(
    execFileSync("node", ["--input-type=module", "-e", script], {
      encoding: "utf8",
    }),
  ).toBe("");
}, 30_000);
