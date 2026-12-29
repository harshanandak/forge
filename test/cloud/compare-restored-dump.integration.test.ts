import { expect, test, setDefaultTimeout } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { domain } from "../../cloud/src/project.ts";
import { limitsFrom, restorePage, type Page } from "../../cloud/src/dump.ts";
import { pagesOf } from "../../tools/import-source.ts";
import * as f from "./local-import.fixture.ts";

setDefaultTimeout(15000);
const marker = "PRIVATE-MARKER";
function run(
  change: (page: Page) => void = () => {},
  replace: (dir: string) => void = () => {},
) {
  const source = f.cloudDatabase(),
    target = f.cloudDatabase();
  const state = f.owner(source),
    restored = f.owner(target);
  state.initialize([domain]);
  restored.initialize([domain]);
  state.put(f.ns, "issue:work-1", f.issueValue("work-1", marker), f.actor, {
    expectRevision: 0,
  });
  state.acquire(f.ns, "issue:work-1", f.holder, 60000, "claim");
  const limits = limitsFrom({});
  const before = [...pagesOf(source, limits)][0]!;
  restorePage(target, restored, before, limits);
  f.settleActivation(target);
  const after = [...pagesOf(target, limits)][0]!;
  change(after);
  const root = mkdtempSync(join(tmpdir(), "compare-"));
  try {
    const dirs = [before, after].map((page, i) => {
      const dir = join(root, String(i));
      mkdirSync(dir);
      writeFileSync(join(dir, "000.json"), JSON.stringify(page));
      return dir;
    });
    replace(dirs[1]!);
    const result = Bun.spawnSync([
      process.execPath,
      "tools/compare-restored-dump.ts",
      ...dirs,
      JSON.stringify([f.at, f.at]),
    ]);
    const output = result.stdout.toString() + result.stderr.toString();
    expect(output).not.toContain(marker);
    return { status: result.exitCode, output };
  } finally {
    rmSync(root, { recursive: true });
  }
}
test("a server restore with a generated floor, lease release and stop matches", () => {
  const { status, output } = run();
  expect(status).toBe(0);
  expect(output).toContain("digest");
  expect(output).toContain("state_leases");
});
for (const kind of ["changed", "missing", "extra"]) {
  test(kind + " event identifies its sequence without printing bodies", () => {
    const { status, output } = run(({ tables }) => {
      const events = tables.state_events!;
      if (kind === "changed") events[0]!.body = marker;
      if (kind === "missing") events.shift();
      if (kind === "extra") events.push({ ...events[0]!, sequence: 99 });
    });
    expect(status).toBe(1);
    expect(output).toContain('"table":"state_events"');
    if (kind === "changed") expect(output).toContain("body");
    expect(output).toContain(kind === "extra" ? '"key":["99"]' : '"key":["1"]');
  });
}
test("a stop outside the supplied window names the global record", () => {
  const { status, output } = run(({ tables }) => {
    const row = tables.state_records!.find(
      (r) => r.key === "lane-control:global",
    )!;
    row.body = JSON.stringify({
      ...JSON.parse(String(row.body)),
      updatedAt: new Date(f.at + 1).toISOString(),
    });
  });
  expect(status).toBe(1);
  expect(output).toContain('"table":"state_records"');
  expect(output).toContain("lane-control:global");
});
test("private keys are hashed", () => {
  const { status, output } = run(({ tables }) => {
    tables.state_records!.push({
      namespace: "z",
      key: marker,
      revision: 1,
      body: marker,
    });
  });
  expect(status).toBe(1);
  expect(output).toMatch(/sha256:[a-f0-9]{64}/);
});
for (const field of ["page", "last", "format"]) {
  test("invalid " + field + " is bad input", () => {
    expect(
      run((page) => {
        if (field === "page") page.page++;
        if (field === "last")
          Object.assign(page, { last: false, next: "more" });
        if (field === "format") page.format = "wrong";
      }).status,
    ).toBe(2);
  });
}
test.skipIf(process.platform === "win32")(
  "a dump page reached through a link is bad input",
  () => {
    const { status, output } = run(undefined, (dir) => {
      const moved = `${dir}-moved.json`;
      renameSync(join(dir, "000.json"), moved);
      symlinkSync(moved, join(dir, "000.json"));
    });
    expect(status).toBe(2);
    expect(output).toContain("Invalid dump pages");
  },
);
test("an oversized dump page is bad input", () => {
  const { status } = run(undefined, (dir) =>
    writeFileSync(
      join(dir, "000.json"),
      " ".repeat(2 * limitsFrom({}).pageBytes + 1),
    ),
  );
  expect(status).toBe(2);
});
