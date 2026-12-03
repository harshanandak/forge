import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";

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
    const result = spawnSync("git", args, {
      cwd,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      encoding: "utf8",
    });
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

function recordProbe(bin: string, extra = "") {
  const invocation = join(bin, "invoked");
  writeFileSync(
    join(bin, "forge"),
    `#!/bin/sh\n: > "${invocation}"\n${extra}\nprintf '%s\\n' '{"ok":false,"error":{"code":"ACCOUNT_UNBOUND"}}'\nexit 1\n`,
  );
  return invocation;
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
    expect(findings.map(({ kind }) => kind)).toContain("forge:account-include");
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

linux("seal ignores a fake getent on the caller PATH", () => {
  const { bin, dir, seal } = fixture(false);
  const laneHome = join(dir, "lane-home");
  const forge = join(laneHome, ".forge");
  mkdirSync(forge, { recursive: true });
  writeFileSync(
    join(bin, "getent"),
    `#!/bin/sh\nprintf '%s\\n' 'nobody:x:65534:65534::${laneHome}:/bin/false'\n`,
    { mode: 0o755 },
  );
  expect(seal({ PATH: bin + ":" + process.env.PATH }).status).toBe(0);
});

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
      "[home]/.config",
      "[gh config]/hosts.yml",
      "[home]/.git-credentials",
      "[xdg config]/git",
      ...tokenNames,
    ])
      expect(paths).toContain(path);
  },
);

linux("seal accepts a fresh clone without creating Forge files", () => {
  const { repo, home, seal } = fixture();
  const before = snapshot(repo);
  expect(seal()).toEqual({ status: 0, output: { ok: true, sealed: true } });
  expect(snapshot(repo)).toEqual(before);
  expect(readdirSync(home)).toEqual([]);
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
linux("seal checks home allowlists and the actual passwd home", () => {
  const { home, manifest, manifestPath, seal } = fixture(false);
  writeFileSync(join(home, ".profile"), "");
  for (const entry of [".netrc", ".gitconfig", ".config"])
    mkdirSync(join(home, entry));
  const user = userInfo();
  const entry = mkdtempSync(join(user.homedir, "forge-seal-passwd-"));
  fixtures.push(entry);
  manifest.user = user.username;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const paths = refused(seal()).map((finding) => finding.path);
  for (const name of [".netrc", ".gitconfig", ".config"])
    expect(paths).toContain("[home]/" + name);
  expect(paths).toContain("[manifest home]/" + basename(entry));
  expect(paths).not.toContain("[home]/.profile");
});

linux("seal resolves relocated config and device roots lexically", () => {
  const { dir, seal } = fixture(false);
  mkdirSync(join(dir, "xdg", "gh"), { recursive: true });
  mkdirSync(join(dir, "device"));
  writeFileSync(join(dir, "xdg", "gh", "hosts.yml"), marker);
  const paths = refused(
    seal({
      XDG_CONFIG_HOME: dir + "/missing/../xdg",
      FORGE_DEVICE_ROOT: dir + "/missing/../device",
    }),
  ).map((finding) => finding.path);
  expect(paths).toContain("[xdg config]/gh");
  expect(paths).toContain("[device root]");
});

linux(
  "seal refuses persisted approval and device identity while ignoring empty values",
  () => {
    const { dir, manifest, seal } = fixture(false);
    expect(seal({ FORGE_DEVICE_ID: "", GH_TOKEN: "" }).status).toBe(0);
    const override = join(dir, "handoff.json");
    writeFileSync(override, marker);
    writeFileSync(manifest.account.approvalFile, marker);
    const paths = refused(
      seal({
        FORGE_SANDBOX_APPROVAL_FILE: override,
        FORGE_DEVICE_ID: marker,
        GIT_AUTHOR_EMAIL: marker,
      }),
    ).map((finding) => finding.path);
    for (const path of [
      "[approval file]",
      "[approval override]",
      "FORGE_DEVICE_ID",
      "GIT_AUTHOR_EMAIL",
    ])
      expect(paths).toContain(path);
  },
);

linux("seal refuses an invalid UTF-8 manifest", () => {
  const { manifest, manifestPath, seal } = fixture(false);
  writeFileSync(
    manifestPath,
    Buffer.from(JSON.stringify(manifest).replace("seal-test", "seal-~")).map(
      (byte) => (byte === 126 ? 255 : byte),
    ),
  );
  expect(seal().status).toBe(40);
});

linux("seal refuses unsafe Git settings before invoking the launcher", () => {
  for (const [key, value] of [
    ["http.proxy", "https://" + marker + "@github.com"],
    ["credential.helper", "store --file custom-location"],
    ["author.email", "fixture@example.test"],
    ["include.path", "other-config"],
    [
      "remote.origin.url",
      "https://" + marker + "@github.com/harshanandak/forge.git",
    ],
  ] as const) {
    const { bin, git, repo, seal } = fixture();
    const invoked = recordProbe(bin);
    git(repo, "config", key, value);
    expect(refused(seal()).map(({ path }) => path)).toContain(
      "[git common dir]/config",
    );
    expect(existsSync(invoked)).toBe(false);
  }
});

linux(
  "seal checks sibling worktree config before invoking the launcher",
  () => {
    const { bin, common, dir, git, repo, seal } = fixture();
    const invoked = recordProbe(bin);
    git(repo, "worktree", "add", "--detach", join(dir, "sibling"));
    expect(seal().status).toBe(0);
    rmSync(invoked);
    git(repo, "config", "extensions.worktreeConfig", "true");
    writeFileSync(
      join(common, "worktrees", "sibling", "config.worktree"),
      "[http]\n extraheader = Authorization: fixture\n",
    );
    expect(refused(seal()).map(({ path }) => path)).toContain(
      "[git common dir]/worktrees/sibling/config.worktree",
    );
    expect(existsSync(invoked)).toBe(false);
  },
);

linux("seal refuses an unbound probe that changes the checkout", () => {
  const { bin, seal } = fixture();
  const invoked = recordProbe(bin, ": > unexpected-file");
  expect(refused(seal()).map(({ kind }) => kind)).toContain(
    "guard:CHECKOUT_CHANGED",
  );
  expect(existsSync(invoked)).toBe(true);
});

linux("seal rejects an invalid UTF-8 Git pointer", () => {
  const { repo, seal } = fixture(false);
  mkdirSync(repo);
  writeFileSync(
    join(repo, ".git"),
    Buffer.concat([Buffer.from("gitdir: /"), Buffer.from([255])]),
  );
  expect(seal().status).toBe(40);
});

linux("seal accepts a clean separate Git directory confirmed by Git", () => {
  const { common, dir, seal } = fixture();
  const separate = join(dir, "metadata");
  renameSync(common, separate);
  writeFileSync(common, "gitdir: " + separate + "\n");
  expect(seal()).toEqual({ status: 0, output: { ok: true, sealed: true } });
});

linux(
  "seal refuses a checkout pointing to another checkout's Git directory",
  () => {
    const { common } = fixture();
    const { bin, repo, seal } = fixture(false);
    const invoked = recordProbe(bin);
    mkdirSync(repo);
    writeFileSync(join(repo, ".git"), "gitdir: " + common + "\n");
    expect(refused(seal())).toEqual([
      { kind: "git:UNINSPECTABLE", path: "[checkout]" },
    ]);
    expect(existsSync(invoked)).toBe(false);
  },
);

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

test.skipIf(process.platform !== "linux" || process.getuid?.() !== 0)(
  "a root builder can seal a clean checkout owned by the manifest user",
  () => {
    const { bin, dir, repo, seal } = fixture();
    chmodSync(dir, 0o755);
    chmodSync(bin, 0o755);
    chmodSync(join(bin, "forge"), 0o755);
    for (const entry of readdirSync(repo, {
      recursive: true,
      withFileTypes: true,
    }))
      chownSync(join(entry.parentPath, entry.name), 65534, 65534);
    chownSync(repo, 65534, 65534);
    expect(seal()).toEqual({ status: 0, output: { ok: true, sealed: true } });
  },
);
