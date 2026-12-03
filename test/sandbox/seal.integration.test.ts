import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const cli = join(root, "sandbox", "forge-sandbox.mjs");
const launcher = join(root, "dist", "bin", "forge.js");
const linux = test.skipIf(process.platform !== "linux");
const fixtures: string[] = [];
const include = [
  "# forge accounts owned include",
  "[include]",
  '\tpath = "forge/accounts.gitconfig"',
  "# end forge accounts owned include",
  "",
].join("\n");
const marker = "synthetic-seal-test-marker";

setDefaultTimeout(30_000);

type SealResult = {
  status: number | null;
  output: {
    ok: boolean;
    code?: string;
    sealed?: boolean;
    findings?: { kind: string; path?: string }[];
  };
};

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true });
});

function fixture(clone = true) {
  const executable = Bun.which("node");
  if (!executable) throw new Error("Node is required for the sandbox fixture");
  const node: string = executable;
  const dir = mkdtempSync(join(tmpdir(), "forge-seal-"));
  fixtures.push(dir);
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const source = join(dir, "source");
  const bin = join(dir, "bin");
  const manifestPath = join(dir, "manifest.json");
  const url = "https://github.com/harshanandak/forge.git";
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const manifest = {
    schemaVersion: "forge.sandbox/1",
    id: "seal-test",
    user: "nobody",
    forge: { version: "0.0.12", integrity: "sha512-dGVzdA==" },
    launcher: {
      prefix: join(dir, "forge"),
      bin,
      names: ["forge", "forge-next"],
    },
    repo: { url, dir: repo, cloneAt: "boot" },
    account: {
      login: "harshanandak",
      approvalFile: join(home, "approval.json"),
    },
  };
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(
    join(bin, "forge"),
    `#!/bin/sh\nexec "${node}" "${launcher}" "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o644 });

  function git(cwd: string, ...args: string[]) {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  }

  if (clone) {
    git(dir, "init", source);
    mkdirSync(join(source, ".forge"));
    writeFileSync(
      join(source, ".forge", "config.yaml"),
      "schemaVersion: forge.config/1\nblocks:\n  accounts:\n    source:\n      builtin: forge/accounts\n",
    );
    git(source, "add", ".forge/config.yaml");
    git(
      source,
      "-c",
      "user.name=Sandbox Test",
      "-c",
      "user.email=sandbox@example.test",
      "commit",
      "-m",
      "Enable the Forge accounts block",
    );
    git(dir, "clone", "--quiet", "--no-local", source, repo);
    git(repo, "remote", "set-url", "origin", url);
  }

  function seal(extraEnv: Record<string, string> = {}): SealResult {
    const result = spawnSync(node, [cli, "seal", "--manifest", manifestPath], {
      cwd: dir,
      env: { ...env, ...extraEnv },
      encoding: "utf8",
    });
    expect(result.stdout + result.stderr).not.toContain(marker);
    expect(result.stdout + result.stderr).not.toContain(dir);
    expect(result.stderr).toBe("");
    return {
      status: result.status,
      output: JSON.parse(result.stdout) as SealResult["output"],
    };
  }

  const common = join(repo, ".git");
  return {
    bin,
    common,
    dir,
    env,
    git,
    home,
    manifest,
    manifestPath,
    repo,
    seal,
  };
}

function snapshot(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isFile() ? readFileSync(path, "base64") : null];
    })
    .sort(([left], [right]) => String(left).localeCompare(String(right)));
}

function refused(result: SealResult) {
  expect(result.status).toBe(20);
  expect(result.output).toMatchObject({
    ok: false,
    code: "SANDBOX_STATE_PRESENT",
  });
  return result.output.findings ?? [];
}

linux(
  "seal refuses an orphaned Forge include and preserves the Git dir byte for byte",
  () => {
    const { common, home, seal } = fixture();
    const config = join(common, "config");
    appendFileSync(config, include);
    const before = snapshot(common);

    const findings = refused(seal());
    expect(findings.map(({ path }) => path)).toContain(
      "[git common dir]/config",
    );
    expect(findings.map(({ kind }) => kind)).toContain(
      "guard:ACCOUNT_INTEGRITY",
    );
    expect(snapshot(common)).toEqual(before);
    expect(readdirSync(home)).toEqual([]);
  },
);

linux(
  "seal finds a split capture inside a linked worktree's common Git dir",
  () => {
    const { common, dir, git, manifest, manifestPath, repo, seal } = fixture();
    const worktree = join(dir, "linked");
    git(repo, "worktree", "add", "--detach", worktree);
    manifest.repo.dir = worktree;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const config = join(common, "config");
    const owned = join(common, "forge", "accounts.gitconfig");
    const applied = join(common, "forge", "accounts.applied.json");
    const lock = join(common, "forge", "accounts.apply.lock");
    mkdirSync(join(common, "forge"));
    appendFileSync(config, include);
    writeFileSync(owned, "[user]\n\tuseConfigOnly = true\n");
    writeFileSync(applied, "{}");
    writeFileSync(lock, "");

    const paths = refused(seal()).map(({ path }) => path);
    for (const path of [
      "[git common dir]/config",
      "[git common dir]/forge/accounts.gitconfig",
      "[git common dir]/forge/accounts.applied.json",
      "[git common dir]/forge/accounts.apply.lock",
    ])
      expect(paths).toContain(path);
  },
);

linux(
  "seal refuses an unmarked conditional include of the Forge account path",
  () => {
    const { common, seal } = fixture();
    const config = join(common, "config");
    appendFileSync(
      config,
      '[includeIf "onbranch:unused"]\n\tpath = "./forge/accounts.gitconfig"\n',
    );
    expect(refused(seal()).map(({ path }) => path)).toContain(
      "[git common dir]/config",
    );
  },
);

linux("seal refuses Forge device state with a clean clone", () => {
  const { dir, home, seal } = fixture();
  const forge = join(home, ".forge");
  const device = join(dir, "custom-device");
  mkdirSync(join(forge, "accounts"), { recursive: true });
  mkdirSync(device);

  const paths = refused(seal({ FORGE_DEVICE_ROOT: device })).map(
    ({ path }) => path,
  );
  expect(paths).toContain("[home]/.forge");
  expect(paths).toContain("[device root]");
});

linux(
  "seal uses the real manifest user's home even when PATH offers a fake getent",
  () => {
    const { bin, dir, seal } = fixture(false);
    const laneHome = join(dir, "lane-home");
    const forge = join(laneHome, ".forge");
    mkdirSync(forge, { recursive: true });
    writeFileSync(
      join(bin, "getent"),
      `#!/bin/sh\nprintf '%s\\n' 'nobody:x:65534:65534::${laneHome}:/bin/false'\n`,
      { mode: 0o755 },
    );
    expect(seal({ PATH: bin + ":" + process.env.PATH })).toEqual({
      status: 0,
      output: { ok: true, sealed: true },
    });
  },
);

linux(
  "seal reports credential paths and token names without exposing values",
  () => {
    const { dir, home, seal } = fixture(false);
    const defaultGh = join(home, ".config", "gh");
    const overrideGh = join(dir, "override-gh");
    const xdg = join(dir, "xdg");
    mkdirSync(defaultGh, { recursive: true });
    mkdirSync(overrideGh);
    mkdirSync(join(xdg, "git"), { recursive: true });
    const defaultHosts = join(defaultGh, "hosts.yml");
    const overrideHosts = join(overrideGh, "hosts.yml");
    const credentials = join(home, ".git-credentials");
    const xdgCredentials = join(xdg, "git", "credentials");
    writeFileSync(defaultHosts, marker);
    writeFileSync(overrideHosts, marker);
    writeFileSync(xdgCredentials, marker);
    symlinkSync(join(home, "missing-credential-target"), credentials);

    const tokenNames = [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
    ];
    const env = Object.fromEntries(tokenNames.map((name) => [name, marker]));
    const findings = refused(
      seal({ ...env, GH_CONFIG_DIR: overrideGh, XDG_CONFIG_HOME: xdg }),
    );
    const paths = findings.map(({ path }) => path);
    for (const path of [
      "[home]/.config/gh/hosts.yml",
      "[gh config]/hosts.yml",
      "[home]/.git-credentials",
      "[xdg config]/git/credentials",
      ...tokenNames,
    ])
      expect(paths).toContain(path);
  },
);

linux("seal accepts a fresh clone without creating Forge files", () => {
  const { common, home, seal } = fixture();
  const before = snapshot(common);
  expect(seal()).toEqual({ status: 0, output: { ok: true, sealed: true } });
  expect(snapshot(common)).toEqual(before);
  expect(readdirSync(home)).toEqual([]);
});

linux("seal refuses saved approvals and explicit device identities", () => {
  const { dir, manifest, seal } = fixture(false);
  const override = join(dir, "handoff.json");
  writeFileSync(manifest.account.approvalFile, marker);
  writeFileSync(override, marker);
  const paths = refused(
    seal({ FORGE_SANDBOX_APPROVAL_FILE: override, FORGE_DEVICE_ID: marker }),
  ).map(({ path }) => path);
  for (const path of [
    "[approval file]",
    "[approval override]",
    "FORGE_DEVICE_ID",
  ])
    expect(paths).toContain(path);
});

linux("seal refuses persisted grants in the runtime handoff directory", () => {
  const { home, seal } = fixture(false);
  const runtime = join(home, ".forge-sandbox");
  mkdirSync(runtime);
  writeFileSync(join(runtime, "standing-grant.json"), marker);
  expect(refused(seal()).map(({ path }) => path)).toContain(
    "[home]/.forge-sandbox",
  );
});

linux("seal refuses GitHub CLI state under XDG_CONFIG_HOME", () => {
  const { dir, seal } = fixture(false);
  const xdg = join(dir, "xdg");
  mkdirSync(join(xdg, "gh"), { recursive: true });
  writeFileSync(join(xdg, "gh", "hosts.yml"), marker);
  expect(
    refused(seal({ XDG_CONFIG_HOME: xdg })).map(({ path }) => path),
  ).toContain("[xdg config]/gh/hosts.yml");
});

linux(
  "seal refuses an environment file that can persist a device override",
  () => {
    const { repo, seal } = fixture();
    writeFileSync(join(repo, "device.cfg"), "FORGE_DEVICE_ID=" + marker);
    symlinkSync("device.cfg", join(repo, ".env"));
    expect(refused(seal()).map(({ path }) => path)).toContain(
      "[checkout]/.env",
    );
  },
);

linux(
  "seal refuses remote credentials and Git config it cannot safely inspect",
  () => {
    for (const [file, settings, kind] of [
      [
        "config",
        `[remote "mirror"]\n\tpushurl = https://${marker}@github.com/harshanandak/forge.git\n`,
        "credential:git-url",
      ],
      [
        "config",
        `[url "https://${marker}@github.com/"]\n\tpushInsteadOf = https://github.com/\n`,
        "credential:git-url",
      ],
      [
        "config",
        `[http "https://github.com/"]\n\textraheader = Authorization: Basic ${marker}\n`,
        "credential:git-header",
      ],
      ["config", "[include]\n\tpath = external.config\n", "git:UNINSPECTABLE"],
      [
        "config.worktree",
        "[http]\n\textraheader = Authorization: Basic fixture\n",
        "git:UNINSPECTABLE",
      ],
    ] as const) {
      const { common, git, repo, seal } = fixture();
      if (file === "config.worktree")
        git(repo, "config", "extensions.worktreeConfig", "true");
      appendFileSync(join(common, file), settings);
      expect(refused(seal()).map((finding) => finding.kind)).toContain(kind);
    }
  },
);

linux("seal ignores config behind an unrelated Git pointer", () => {
  const { common } = fixture();
  appendFileSync(join(common, "config"), include);
  const { repo, seal } = fixture(false);
  mkdirSync(repo);
  writeFileSync(join(repo, ".git"), "gitdir: " + common + "\n");
  expect(refused(seal())).toEqual([
    { kind: "git:UNINSPECTABLE", path: "[checkout]" },
  ]);
});

linux("seal resolves a symlink before the checkout's parent component", () => {
  const { dir, repo, manifest, manifestPath, seal } = fixture();
  const actual = join(dir, "actual");
  mkdirSync(join(actual, "child"), { recursive: true });
  renameSync(repo, join(actual, "repo"));
  symlinkSync(join(actual, "child"), join(dir, "alias"));
  mkdirSync(join(actual, "repo", ".git", "forge"));
  writeFileSync(
    join(actual, "repo", ".git", "forge", "accounts.apply.lock"),
    "",
  );
  manifest.repo.dir = dir + "/alias/../repo";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  expect(refused(seal()).map(({ path }) => path)).toContain(
    "[git common dir]/forge/accounts.apply.lock",
  );
});

linux("seal refuses when the launcher cannot establish ACCOUNT_UNBOUND", () => {
  const { bin, seal } = fixture();
  writeFileSync(
    join(bin, "forge"),
    `#!/bin/sh\nprintf '%s\\n' '${marker}' >&2\nprintf '%s\\n' '{"ok":true}'\n`,
  );
  expect(refused(seal()).some(({ kind }) => kind.startsWith("guard:"))).toBe(
    true,
  );
});

linux("seal maps unknown launcher error codes to a fixed diagnostic", () => {
  const { bin, seal } = fixture();
  writeFileSync(
    join(bin, "forge"),
    '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":false,"error":{"code":"PRIVATE_FIXTURE_CODE"}}\'\nexit 1\n',
  );
  expect(refused(seal())).toEqual([
    { kind: "guard:UNEXPECTED_RESULT", path: "[checkout]" },
  ]);
});

linux("seal accepts a clean boot-only image without a clone", () => {
  const { seal } = fixture(false);
  expect(seal()).toEqual({ status: 0, output: { ok: true, sealed: true } });
});

linux("seal exits 40 for writable manifests and invalid values", () => {
  const { manifest, manifestPath, seal } = fixture(false);
  chmodSync(manifestPath, 0o664);
  expect(seal().status).toBe(40);
  chmodSync(manifestPath, 0o646);
  expect(seal().status).toBe(40);
  chmodSync(manifestPath, 0o644);
  for (const invalid of [
    {
      ...manifest,
      repo: { ...manifest.repo, url: "https://github.com.evil.test/forge" },
    },
    { ...manifest, repo: { ...manifest.repo, dir: "relative" } },
    { ...manifest, repo: { ...manifest.repo, cloneAt: "later" } },
    { ...manifest, forge: { ...manifest.forge, integrity: "sha256-dGVzdA==" } },
  ]) {
    writeFileSync(manifestPath, JSON.stringify(invalid));
    expect(seal().status).toBe(40);
  }
});
