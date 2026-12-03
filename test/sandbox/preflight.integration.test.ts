import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";

const linux = test.skipIf(process.platform !== "linux");
afterEach(cleanFixtures);

const script =
  'import {loadManifest} from "' +
  sandboxUrl +
  'manifest.mjs"; import {scanState} from "' +
  sandboxUrl +
  'preflight.mjs"; const findings=[]; scanState(loadManifest(process.argv[1]), process.env, findings, process.argv[2]);' +
  "console.log(JSON.stringify(findings));";

function scan(
  box: ReturnType<typeof fixture>,
  env: Record<string, string> = {},
  setup = "",
) {
  const result = box.runNode(
    [
      "--input-type=module",
      "-e",
      setup + script,
      box.manifestPath,
      join(box.dir, "runtime"),
    ],
    env,
  );
  expect(result.stdout + result.stderr).not.toContain(box.dir);
  expect(result.stdout + result.stderr).not.toContain(marker);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as unknown;
}

const state = (path: string) => ({ kind: "sandbox:state", path, count: 1 });
const uninspectable = (path: string) => ({
  kind: "sandbox:state-uninspectable",
  path,
  count: 1,
});
const invalidOverride = (path: string) => ({
  kind: "sandbox:override-invalid",
  path,
  count: 1,
});
const dropRoot =
  "if(process.getuid()===0){process.setgroups([]);process.setgid(65534);process.setuid(65534);}";

function withUnreadableDirectory(
  inspect: (box: ReturnType<typeof fixture>, blocked: string) => void,
) {
  const box = fixture();
  const blocked = join(box.dir, marker);
  mkdirSync(blocked, { mode: 0 });
  chmodSync(box.dir, 0o755);
  chmodSync(box.home, 0o755);
  chmodSync(box.manifestPath, 0o644);
  try {
    inspect(box, blocked);
  } finally {
    chmodSync(blocked, 0o700);
  }
}

linux(
  "preflight refuses a GitHub config override that is a regular file",
  () => {
    const box = fixture();
    const file = join(box.dir, marker);
    writeFileSync(file, "");
    expect(scan(box, { GH_CONFIG_DIR: file })).toEqual([
      uninspectable("[gh config]"),
    ]);
  },
  30_000,
);

linux(
  "preflight refuses an unreadable XDG override directory",
  () =>
    withUnreadableDirectory((box, blocked) => {
      expect(scan(box, { XDG_CONFIG_HOME: blocked }, dropRoot)).toEqual([
        uninspectable("[xdg config]"),
      ]);
    }),
  30_000,
);

linux(
  "preflight refuses uninspectable checkout and override metadata",
  () =>
    withUnreadableDirectory((box, blocked) => {
      expect(
        scan(box, { FORGE_DEVICE_ROOT: join(blocked, "device") }, dropRoot),
      ).toEqual([uninspectable("[device root]")]);
      expect(
        scan(box, { GH_CONFIG_DIR: join(blocked, "gh") }, dropRoot),
      ).toEqual([uninspectable("[gh config]")]);
      box.manifest.repo.dir = join(blocked, "checkout");
      writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
      expect(scan(box, {}, dropRoot)).toEqual([uninspectable("[checkout]")]);
      expect(
        scan(
          box,
          {
            FORGE_DEVICE_ROOT: join(blocked, "device"),
            GH_CONFIG_DIR: join(blocked, "gh"),
          },
          dropRoot,
        ),
      ).toEqual([
        uninspectable("[checkout]"),
        uninspectable("[device root]"),
        uninspectable("[gh config]"),
      ]);
    }),
  30_000,
);

linux(
  "preflight refuses a checkout below a regular file",
  () => {
    const box = fixture();
    const parent = join(box.dir, marker);
    writeFileSync(parent, "");
    box.manifest.repo.dir = join(parent, "checkout");
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    expect(scan(box)).toEqual([uninspectable("[checkout]")]);
  },
  30_000,
);

linux(
  "image mode requires the checkout while boot mode allows it to be absent",
  () => {
    const box = fixture();
    expect(scan(box)).toEqual([]);
    box.manifest.repo.cloneAt = "image";
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    expect(scan(box)).toEqual([
      { kind: "sandbox:checkout", path: "[checkout]", count: 1 },
    ]);
    mkdirSync(box.repo);
    expect(scan(box)).toEqual([]);
  },
  30_000,
);

for (const file of [".env", ".env.local", ".forge-sandbox"]) {
  linux(
    "preflight detects checkout state " + file,
    () => {
      const box = fixture();
      mkdirSync(box.repo);
      symlinkSync("missing-target", join(box.repo, file));
      expect(scan(box)).toEqual([state("[checkout]/" + file)]);
    },
    30_000,
  );
}

linux(
  "preflight detects only the supplied system runtime path in the fixture",
  () => {
    const box = fixture();
    expect(scan(box)).toEqual([]);
    mkdirSync(join(box.dir, "runtime"));
    expect(scan(box)).toEqual([state("[system sandbox]/runtime")]);
  },
  30_000,
);

linux(
  "preflight detects both approval paths and the relocated device root",
  () => {
    const box = fixture();
    writeFileSync(box.manifest.account.approvalFile, marker);
    expect(scan(box)).toEqual([state("[approval file]")]);
    const file = join(box.dir, "override.json");
    writeFileSync(file, marker);
    expect(scan(box, { FORGE_SANDBOX_APPROVAL_FILE: file })).toEqual([
      state("[approval file]"),
      state("[approval override]"),
    ]);
    const device = join(box.dir, "device");
    mkdirSync(device);
    expect(scan(box, { FORGE_DEVICE_ROOT: device })).toEqual([
      state("[approval file]"),
      state("[device root]"),
    ]);
    expect(scan(box, { FORGE_DEVICE_ROOT: "device" })).toEqual([
      state("[approval file]"),
      invalidOverride("[device root]"),
    ]);
    expect(scan(box, { FORGE_SANDBOX_APPROVAL_FILE: "override.json" })).toEqual(
      [state("[approval file]"), invalidOverride("[approval override]")],
    );
  },
  30_000,
);

for (const [name, path] of [
  ["GH_CONFIG_DIR", "[gh config]"],
  ["XDG_CONFIG_HOME", "[xdg config]"],
  ["XDG_DATA_HOME", "[xdg data]"],
  ["XDG_STATE_HOME", "[xdg state]"],
  ["XDG_CACHE_HOME", "[xdg cache]"],
] as const) {
  linux(
    "preflight counts saved entries under " + name,
    () => {
      const box = fixture();
      expect(scan(box, { [name]: join(box.dir, "missing") })).toEqual([]);
      expect(scan(box, { [name]: "missing" })).toEqual([invalidOverride(path)]);
      const outside = fixture();
      const folder = join(outside.dir, "saved");
      mkdirSync(folder);
      writeFileSync(join(folder, marker), marker);
      writeFileSync(join(folder, "café"), marker);
      const expected = [{ kind: "sandbox:state", path, count: 2 }];
      expect(scan(box, { [name]: folder })).toEqual(expected);
      symlinkSync(folder, join(box.dir, "alias"));
      expect(scan(box, { [name]: join(box.dir, "alias") })).toEqual([
        invalidOverride(path),
      ]);
    },
    30_000,
  );
}

linux(
  "preflight refuses an empty override reached through a symlink component",
  () => {
    const box = fixture();
    const outside = fixture();
    const empty = join(outside.dir, "empty");
    mkdirSync(empty);
    const alias = join(box.dir, marker);
    symlinkSync(outside.dir, alias);
    expect(scan(box, { GH_CONFIG_DIR: empty })).toEqual([]);
    expect(scan(box, { GH_CONFIG_DIR: join(alias, "empty") })).toEqual([
      invalidOverride("[gh config]"),
    ]);
  },
  30_000,
);

linux(
  "preflight refuses overrides below ancestors writable by another user",
  () => {
    const box = fixture();
    const outside = fixture();
    const empty = join(outside.dir, "empty");
    mkdirSync(empty);
    expect(scan(box, { GH_CONFIG_DIR: empty })).toEqual([]);
    chmodSync(outside.dir, 0o777);
    try {
      expect(
        scan(box, { GH_CONFIG_DIR: empty, FORGE_DEVICE_ROOT: empty }),
      ).toEqual([
        invalidOverride("[device root]"),
        invalidOverride("[gh config]"),
      ]);
    } finally {
      chmodSync(outside.dir, 0o700);
    }
  },
  30_000,
);

for (const [name, label] of [
  ["XDG_STATE_HOME", "[xdg state]"],
  ["XDG_CACHE_HOME", "[xdg cache]"],
  ["FORGE_DEVICE_ROOT", "[device root]"],
] as const) {
  linux(
    "preflight refuses a symlink followed by a parent segment in " + name,
    () => {
      const box = fixture();
      const outside = fixture();
      const inner = join(outside.dir, "inner");
      const deep = join(inner, "deep");
      const saved = join(inner, "saved");
      mkdirSync(deep, { recursive: true });
      mkdirSync(saved);
      writeFileSync(join(saved, marker), marker);
      const alias = join(outside.dir, marker);
      symlinkSync(deep, alias);
      expect(scan(box, { [name]: saved })).toEqual([state(label)]);
      expect(scan(box, { [name]: alias + "/../saved" })).toEqual([
        invalidOverride(label),
      ]);
    },
    30_000,
  );
}

linux(
  "preflight detects each credential and identity variable without exposing names or values",
  () => {
    const box = fixture();
    for (const name of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
      "FORGE_DEVICE_ID",
      "GIT_AUTHOR_NAME",
      "GIT_AUTHOR_EMAIL",
      "GIT_AUTHOR_DATE",
      "GIT_COMMITTER_NAME",
      "GIT_COMMITTER_EMAIL",
      "GIT_COMMITTER_DATE",
      "GIT_CONFIG",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_SYSTEM",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
      "GIT_ASKPASS",
      "GIT_SSH",
      "GIT_SSH_COMMAND",
      "GIT_PROXY_COMMAND",
      "GIT_AUTHOR_" + marker,
    ])
      expect(scan(box, { [name]: marker })).toEqual([
        { kind: "sandbox:environment", path: "[environment]", count: 1 },
      ]);
    expect(scan(box, { GH_TOKEN: "", FORGE_DEVICE_ID: "" })).toEqual([]);
    expect(scan(box, { GH_TOKEN: marker, GITHUB_TOKEN: marker })).toEqual([
      { kind: "sandbox:environment", path: "[environment]", count: 2 },
    ]);
  },
  30_000,
);
