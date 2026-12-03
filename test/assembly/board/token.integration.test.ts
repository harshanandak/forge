import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bin = resolve("dist/bin/forge.js");
const timeout = 15_000;
const rawToken = /^fbt_[A-Za-z0-9_-]{43}$/;

function fixture(run: (project: ReturnType<typeof projectFixture>) => void) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "forge-board-token-"));
  try {
    run(projectFixture(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function projectFixture(root: string) {
  const device = join(root, "device");
  const settings = join(root, ".forge");
  mkdirSync(settings);
  const selectProject = (id = randomUUID()) =>
    writeFileSync(
      join(settings, "project.json"),
      JSON.stringify({ schema: 1, id }),
    );
  const project = randomUUID();
  selectProject(project);
  function cli(...args: string[]) {
    const result = spawnSync(
      process.execPath,
      [bin, "board", "token", ...args],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          FORGE_DEVICE_ROOT: device,
          HOME: root,
          USERPROFILE: root,
        },
        encoding: "utf8",
        timeout,
        windowsHide: true,
      },
    );
    expect(result.error).toBeUndefined();
    expect(/fbt_[A-Za-z0-9_-]{43}/.test(result.stdout + result.stderr)).toBe(
      false,
    );
    return result;
  }
  function create(out: string, ...flags: string[]) {
    return cli(
      "create",
      "--name",
      "worker",
      "--kind",
      "agent",
      "--out",
      out,
      ...flags,
    );
  }
  return { cli, create, root, selectProject, project };
}

test(
  "Board token create help documents the required output path",
  () =>
    fixture(({ cli }) => {
      const help = cli("create", "--help");
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("forge board token create");
      expect(help.stdout).toContain("--out <string> (required)");
      expect(
        cli("create", "--name", "worker", "--kind", "agent").status,
      ).not.toBe(0);
    }),
  timeout,
);

test.skipIf(process.platform !== "linux")(
  "Board token creation is private and exclusive and list and revoke stay project-local",
  () =>
    fixture(({ cli, create, root, selectProject, project }) => {
      expect(JSON.parse(cli("list").stdout)).toMatchObject({
        ok: true,
        result: { tokens: [] },
      });
      const first = create("first");
      expect(first.status).toBe(0);
      const { result: info } = JSON.parse(first.stdout) as {
        result: { id: string };
      };
      expect(info).toMatchObject({
        name: "worker",
        kind: "agent",
        revoked: false,
      });
      const path = join(root, "first");
      const token = readFileSync(path, "utf8");
      expect(rawToken.test(token) && token.length === 47).toBe(true);
      expect(statSync(path).mode & 0o7777).toBe(0o600);
      const hash = createHash("sha256").update(token).digest("hex");
      expect(first.stdout.includes(hash) || first.stderr.includes(hash)).toBe(
        false,
      );
      expect(create("first").status).not.toBe(0);
      expect(readFileSync(path, "utf8") === token).toBe(true);
      symlinkSync("missing", join(root, "link"));
      expect(create("link").status).not.toBe(0);
      expect(existsSync(join(root, "missing"))).toBe(false);
      const listed = cli("list");
      expect((listed.stdout + listed.stderr).includes(hash)).toBe(false);
      expect(JSON.parse(listed.stdout)).toMatchObject({
        ok: true,
        result: { tokens: [info] },
      });
      selectProject();
      expect(JSON.parse(cli("revoke", "--id", info.id).stdout)).toMatchObject({
        ok: true,
        result: { revoked: false },
      });
      selectProject(project);
      expect(JSON.parse(cli("revoke", "--id", info.id).stdout)).toMatchObject({
        ok: true,
        result: { revoked: true },
      });
      expect(JSON.parse(cli("list").stdout)).toMatchObject({
        ok: true,
        result: { tokens: [{ ...info, revoked: true }] },
      });
      const second = create("second", "--text");
      expect(second.status).toBe(0);
      expect(second.stdout).toContain("worker");
    }),
  timeout,
);
