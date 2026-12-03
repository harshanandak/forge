import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  existsSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";
import { cloneFixture } from "./git-fixture.ts";

const linux = test.skipIf(process.platform !== "linux");
const cli = fileURLToPath(new URL("forge-sandbox.mjs", sandboxUrl));
const launcher = fileURLToPath(
  new URL("../../dist/bin/forge.js", import.meta.url),
);
setDefaultTimeout(30_000);
afterEach(cleanFixtures);

function builtLauncher(box: ReturnType<typeof fixture>) {
  writeFileSync(
    join(box.bin, "forge"),
    '#!/bin/sh\nexec "' + box.node + '" "' + launcher + '" "$@"\n',
    { mode: 0o755 },
  );
}

function seal(box: ReturnType<typeof fixture>) {
  const result = box.runNode([cli, "seal", "--manifest", box.manifestPath]);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain(marker);
  expect(result.stdout).not.toContain(box.dir);
  const output = JSON.parse(result.stdout) as {
    ok: boolean;
    code?: string;
    sealed?: boolean;
    findings?: { kind: string; path: string; count: number }[];
  };
  return { status: result.status, output };
}

function recordProbe(box: ReturnType<typeof fixture>, extra = "") {
  const logged = join(box.bin, "invoked");
  writeFileSync(
    join(box.bin, "forge"),
    '#!/bin/sh\n: > "' +
      logged +
      '"\n' +
      extra +
      '\nprintf \'%s\\n\' \'{"ok":false,"error":{"code":"ACCOUNT_UNBOUND"}}\'\nexit 1\n',
    { mode: 0o755 },
  );
  return logged;
}

linux(
  "seal accepts a boot-only image and rejects invalid manifest input",
  () => {
    const box = fixture();
    expect(seal(box)).toEqual({
      status: 0,
      output: { ok: true, sealed: true },
    });
    writeFileSync(box.manifestPath, "{}");
    expect(seal(box).status).toBe(40);
  },
);

linux("seal accepts a guarded checkout with separate Git metadata", () => {
  const box = cloneFixture();
  builtLauncher(box);
  expect(seal(box)).toEqual({ status: 0, output: { ok: true, sealed: true } });
  const metadata = join(box.dir, "metadata");
  renameSync(box.common, metadata);
  writeFileSync(box.common, "gitdir: " + metadata + "\n");
  expect(seal(box)).toEqual({ status: 0, output: { ok: true, sealed: true } });
  expect(readdirSync(box.home)).toEqual([]);
});

linux(
  "seal never launches the account check when Git preflight refuses",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box);
    box.git(box.repo, "config", "include.path", "outside");
    expect(seal(box).output.findings).toEqual([
      { kind: "git:config", path: "[git common dir]/config", count: 1 },
    ]);
    expect(existsSync(invoked)).toBe(false);
  },
);

linux(
  "seal refuses when a launcher writes checkout state and reports unbound",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box, ": > unexpected-file");
    expect(seal(box).output.findings).toEqual([
      { kind: "guard:CHECKOUT_CHANGED", path: "[checkout]", count: 1 },
    ]);
    expect(existsSync(invoked)).toBe(true);
  },
);

linux(
  "seal suppresses arbitrary launcher errors and requires an unbound refusal",
  () => {
    const box = cloneFixture();
    for (const reply of [
      '{"ok":true}',
      '{"ok":false,"error":{"code":"PRIVATE_FIXTURE_CODE"}}',
    ]) {
      writeFileSync(
        join(box.bin, "forge"),
        "#!/bin/sh\nprintf '%s\\n' '" +
          marker +
          "' >&2\nprintf '%s\\n' '" +
          reply +
          "'\nexit 1\n",
        { mode: 0o755 },
      );
      expect(seal(box).output.findings).toEqual([
        { kind: "guard:UNEXPECTED_RESULT", path: "[checkout]", count: 1 },
      ]);
    }
  },
);

test.skipIf(process.platform !== "linux" || process.getuid?.() !== 0)(
  "a root builder can seal a checkout owned by the manifest user",
  () => {
    const box = cloneFixture();
    builtLauncher(box);
    chmodSync(box.dir, 0o755);
    chmodSync(box.bin, 0o755);
    chmodSync(join(box.bin, "forge"), 0o755);
    for (const entry of readdirSync(box.repo, {
      recursive: true,
      withFileTypes: true,
    }))
      chownSync(join(entry.parentPath, entry.name), 65534, 65534);
    chownSync(box.repo, 65534, 65534);
    expect(seal(box)).toEqual({
      status: 0,
      output: { ok: true, sealed: true },
    });
  },
);

linux("seal refuses changed startup files before running the launcher", () => {
  const box = cloneFixture();
  writeFileSync(join(box.skeleton, ".profile"), "export LANG=C\n");
  writeFileSync(join(box.home, ".profile"), "export GH_TOKEN=" + marker + "\n");
  const invoked = recordProbe(box);
  expect(seal(box).output.findings).toEqual([
    { kind: "sandbox:state", path: "[home]", count: 1 },
  ]);
  expect(existsSync(invoked)).toBe(false);
});
