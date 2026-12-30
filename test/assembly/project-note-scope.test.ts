import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectNoteScope } from "../../src/assembly/state-namespace.ts";

test("changing the project id, checkout path or link target invalidates note approval", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-note-scope-"));
  try {
    const manifest = join(root, ".forge", "project.json");
    mkdirSync(join(root, ".forge"));
    const identify = () =>
      writeFileSync(
        manifest,
        JSON.stringify({ schema: 1, id: crypto.randomUUID() }),
      );
    expect(() => projectNoteScope(root, root, root)).toThrow();
    identify();
    const scope = projectNoteScope(root, root, root);
    expect(projectNoteScope(root, root, root)).toBe(scope);
    expect(projectNoteScope(root, "link", root)).not.toBe(scope);
    expect(projectNoteScope(root, root, "other")).not.toBe(scope);
    expect(projectNoteScope(root, "copy", "copy")).not.toBe(scope);
    identify();
    expect(projectNoteScope(root, root, root)).not.toBe(scope);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);
