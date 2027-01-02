import { expect, test, setDefaultTimeout } from "bun:test";
import { classifyChange } from "../../tools/ci/change-scope.ts";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { gitExecutable } from "../../tools/git-executable.ts";
import { prPolicy } from "../../tools/ci/pr-policy.ts";

setDefaultTimeout(30000);
function withPolicyRepo(
  run: (repo: {
    cwd: string;
    base: string;
    write: (path: string, data: string | Buffer) => void;
    next: () => ReturnType<typeof prPolicy>;
  }) => void,
) {
  const cwd = mkdtempSync(join(tmpdir(), "pr-policy-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
  const write = (path: string, data: string | Buffer) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write(".forge/a", "a");
    write("tools/remove.ts", "process.platform === 'win32'");
    write("test/structure/block-imports.json", '{"a":{"b":2}}');
    const base = commit();
    let previous = base;
    const next = () => {
      const head = commit();
      const result = prPolicy(previous, head, cwd);
      previous = head;
      return result;
    };
    run({ cwd, base, write, next });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("PR policy and the pull request classifier agree for each path", () => {
  withPolicyRepo(({ base, write, next }) => {
    const event = {
      EVENT: "pull_request",
      BASE_SHA: base,
      HEAD_SHA: base,
      COMMENT_GUARD_PATHS: "src/core",
    };
    for (const path of [
      "src/assembly/mesh-pair.ts",
      "src/ports/device-identity.ts",
      "src/assembly/mesh-identity.ts",
      "cloud/src/merge-policy.ts",
      "cloud/src/lane-approval.ts",
      "cloud/src/serve-approvals.ts",
      "src/serve/wal.ts",
      "bin/install-native.ts",
      "src/assembly/install-native.ts",
      "tools/bundle-cli.ts",
      "src/core/plain.ts",
      "docs/plain.md",
      "src/version.ts",
    ]) {
      write(path, "a");
      const policy = next().class;
      const clean = path.includes("plain.") || path === "src/version.ts";
      expect(policy).toBe(clean ? "clean" : "flagged");
      const selected = classifyChange({ ...event, DEV_POLICY: policy }, () => [
        path,
      ]);
      const original = classifyChange(event, () => [path]);
      expect(selected).toEqual({
        ...original,
        diff_scope: original.scope,
        scope: clean ? original.scope : "full",
        windows: false,
        native: false,
        packed: false,
      });
    }
  });
});

test("PR policy reads both trees, counts thresholds and fails on missing history", () => {
  withPolicyRepo(({ cwd, base, write, next }) => {
    write("tools/a.ts", "a\n".repeat(299));
    write("src/core/b.ts", "b");
    expect(next()).toMatchObject({
      class: "clean",
      nonTestLines: 300,
      subsystems: ["src/core", "tools"],
    });
    write("tools/c.ts", "c\n".repeat(301));
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["lines"],
      notes: [],
      files: {},
      nonTestLines: 301,
    });
    for (const path of ["tools/d.ts", "src/core/d.ts", "src/ports/d.ts"])
      write(path, "d");
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["breadth"],
      notes: [],
      files: {},
    });
    write("src/assembly/cloud-credential.ts", "a");
    expect(next()).toMatchObject({
      class: "owner",
      reasons: ["privileged"],
      notes: ["packed"],
      files: { privileged: ["src/assembly/cloud-credential.ts"] },
    });
    write("bun.lock", "lock");
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["dependencies", "security"],
      notes: ["packed"],
      files: {
        dependencies: ["bun.lock"],
        security: ["bun.lock"],
      },
      nonTestLines: 0,
    });
    write("src/blocks/unrecognized/entry.ts", "a");
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["unknown"],
      notes: [],
      files: { unknown: ["src/blocks/unrecognized/entry.ts"] },
    });
    rmSync(join(cwd, "tools/remove.ts"));
    expect(next()).toMatchObject({
      class: "clean",
      reasons: [],
      notes: ["platform"],
      nonTestLines: 1,
    });
    renameSync(join(cwd, ".forge/a"), join(cwd, "tools/a"));
    expect(next()).toMatchObject({
      class: "owner",
      reasons: ["protected"],
      notes: [],
      files: { protected: [".forge/a"] },
    });
    write("tools/blob", Buffer.from([0, 1]));
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["binary"],
      notes: [],
      files: { binary: ["tools/blob"] },
    });
    write("test/structure/block-imports.json", '{"a":{"b":1}}');
    expect(next()).toMatchObject({ class: "clean", reasons: [], notes: [] });
    write("test/structure/block-imports.json", '{"a":{"b":2}}');
    expect(next()).toMatchObject({
      class: "owner",
      reasons: ["structure"],
      notes: [],
      files: { structure: ["test/structure/block-imports.json"] },
    });
    expect(() => prPolicy("0".repeat(40), base, cwd)).toThrow();
  });
});

test("PR policy keeps platform and packed as notes without deciding the class", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pr-policy-notes-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write("docs/keep.md", "keep");
    const base = commit();
    let previous = base;
    const next = () => {
      const head = commit();
      const result = prPolicy(previous, head, cwd);
      previous = head;
      return result;
    };
    write("tools/platform.ts", 'process.platform === "win32"');
    const platformOnly = next();
    expect(platformOnly).toMatchObject({
      class: "clean",
      reasons: [],
      notes: ["platform"],
    });
    expect(platformOnly).not.toHaveProperty("files");
    write("README.md", "readme");
    const packedOnly = next();
    expect(packedOnly).toMatchObject({
      class: "clean",
      reasons: [],
      notes: ["packed"],
    });
    expect(packedOnly).not.toHaveProperty("files");
    write("src/core/secret.ts", 'process.platform === "win32"');
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["security"],
      notes: ["platform"],
      files: { security: ["src/core/secret.ts"] },
    });
    write("Cargo.toml", 'name = "fixture"');
    write("tools/platform2.ts", 'process.platform === "win32"');
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["dependencies"],
      notes: ["platform"],
      files: { dependencies: ["Cargo.toml"] },
    });
    write("templates/big.txt", "line\n".repeat(301));
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["lines"],
      notes: ["packed"],
      files: {},
    });
    write("tools/a.ts", 'process.platform === "win32"');
    write("src/core/a.ts", "a");
    write("src/ports/a.ts", "a");
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["breadth"],
      notes: ["platform"],
      files: {},
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("PR policy flags unknown root and src files and counts every area", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pr-policy-areas-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write("docs/keep.md", "keep");
    const base = commit();
    let previous = base;
    const next = () => {
      const head = commit();
      const result = prPolicy(previous, head, cwd);
      previous = head;
      return result;
    };
    write("custom-runtime.ts", "a");
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["unknown"],
      files: { unknown: ["custom-runtime.ts"] },
    });
    write("src/custom.ts", "a");
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["unknown"],
      files: { unknown: ["src/custom.ts"] },
    });
    write("package.json", '{"name":"fixture"}');
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["dependencies", "security"],
      notes: ["packed"],
      files: {
        dependencies: ["package.json"],
        security: ["package.json"],
      },
    });
    write("src/version.ts", "export const version = '1';");
    expect(next()).toMatchObject({
      class: "clean",
      reasons: [],
      subsystems: [],
    });
    write("tsconfig.json", "{}");
    expect(next()).toMatchObject({
      class: "clean",
      reasons: [],
      subsystems: [],
    });
    write("bin/forge.ts", "a");
    write("templates/a.txt", "a");
    write("tools/a.ts", "a");
    expect(next()).toMatchObject({
      class: "flagged",
      reasons: ["breadth"],
      files: {},
      subsystems: ["bin", "templates", "tools"],
    });
    write("bin/forge.ts", "b");
    write("templates/a.txt", "b");
    expect(next()).toMatchObject({
      class: "clean",
      reasons: [],
      subsystems: ["bin", "templates"],
    });
    write("bin/a.test.ts", "a");
    write("templates/README.md", "readme");
    expect(next()).toMatchObject({
      class: "clean",
      reasons: [],
      subsystems: [],
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("PR policy flags token, store and migration paths", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pr-policy-storage-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write("docs/keep.md", "keep");
    const base = commit();
    let previous = base;
    const next = () => {
      const head = commit();
      const result = prPolicy(previous, head, cwd);
      previous = head;
      return result;
    };
    for (const path of [
      "src/assembly/private-token.ts",
      "cloud/src/token-session.ts",
      "cloud/src/store.ts",
      "src/assembly/remote-migrate.ts",
      "cloud/src/v3-store.ts",
      "src/assembly/command-outbox.ts",
      "src/assembly/stream-outbox.ts",
      "src/adapters/fs/durable-io.ts",
      "src/ports/private-files.ts",
      "cloud/src/tokens.ts",
      "cloud/src/v3-tokens.ts",
      "cloud/src/adapters/aws-kms/index.ts",
      "cloud/src/customer-key-wrap.ts",
      "cloud/src/v3-seal.ts",
      "cloud/src/v3-reseal.ts",
      "cloud/src/stream-backup.ts",
      "src/assembly/serve/backup.ts",
      "cloud/src/v3-restore.ts",
      "cloud/src/v3-export.ts",
      "cloud/src/v3-import.ts",
      "cloud/src/v3-publisher.ts",
      "src/blocks/check/entry.cts",
      "src/registration.ts",
      "src/assembly/doctor-redactor.ts",
      "cloud/src/web/invite.ts",
      "cloud/src/command-write.ts",
    ]) {
      write(path, "export const value = 1;\n");
      const result = next();
      expect(result.class).not.toBe("clean");
      expect(result.reasons).toContain("security");
      expect(result.files?.security).toContain(path);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("PR policy ignores git path and rename settings from a subfolder", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pr-policy-git-config-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write("sub/keep.txt", "keep");
    write("src/core/keep.ts", "export const value = 1;\n");
    write("src/core/old.ts", "export const old = 1;\n");
    const base = commit();
    write("src/core/keep.ts", "export const value = 2;\n");
    write("src/core/\u00e9.ts", "export const value = 3;\n");
    git("mv", "src/core/old.ts", "src/core/new.ts");
    const head = commit();
    git("config", "diff.relative", "true");
    git("config", "diff.noprefix", "true");
    git("config", "core.quotePath", "true");
    git("config", "diff.renames", "true");
    expect(prPolicy(base, head, join(cwd, "sub"))).toMatchObject({
      class: "clean",
      reasons: [],
      nonTestLines: 5,
      subsystems: ["src/core"],
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("PR policy treats guard inputs as owner", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pr-policy-guards-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write("docs/keep.md", "keep");
    const base = commit();
    let previous = base;
    const next = () => {
      const head = commit();
      const result = prPolicy(previous, head, cwd);
      previous = head;
      return result;
    };
    for (const path of [
      ".github/workflows/ci.yml",
      ".forge/config.yaml",
      "bunfig.toml",
      "tools/bun-builtin.ts",
      "tools/bun-lint-version.json",
      "tools/check-admit.ts",
      "tools/checks/no-comments.ts",
      "tools/git-executable.ts",
      "tools/lint/no-comments.ts",
      "tools/gen/types.ts",
      "test/structure/no-comments.integration.test.ts",
      "test/structure/fixtures/no-comments-break.patch",
      "test/support/project-temp.ts",
    ]) {
      write(path, "guard\n");
      const result = next();
      expect(result.class).toBe("owner");
      expect(result.reasons).toContain("protected");
      expect(result.files?.protected).toContain(path);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("PR policy flags unknown hidden root folders and unrecognised paths", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pr-policy-hidden-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write("docs/keep.md", "keep");
    const base = commit();
    let previous = base;
    const next = () => {
      const head = commit();
      const result = prPolicy(previous, head, cwd);
      previous = head;
      return result;
    };
    for (const path of [
      ".custom/runtime.ts",
      ".custom-root",
      "unknown/runtime.ts",
      "src/unknown.ts",
      "src/components/runtime.ts",
    ]) {
      write(path, "a");
      expect(next()).toMatchObject({
        class: "flagged",
        reasons: ["unknown"],
        files: { unknown: [path] },
      });
    }
    write(".forge/a", "a");
    write(".github/workflows/ci.yml", "a");
    expect(next()).toMatchObject({
      class: "owner",
      reasons: ["protected"],
      files: {
        protected: [".forge/a", ".github/workflows/ci.yml"],
      },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
