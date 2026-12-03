import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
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
import { pathToFileURL } from "node:url";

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
  function forge(args: string[], preload: string[] = []) {
    const result = spawnSync("node", [...preload, bin, ...args], {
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
    });
    expect(result.error).toBeUndefined();
    expect(/fbt_[A-Za-z0-9_-]{43}/.test(result.stdout + result.stderr)).toBe(
      false,
    );
    return result;
  }
  const cli = (...args: string[]) => forge(["board", "token", ...args]);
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
  return { cli, create, root, selectProject, project, forge, device };
}

test(
  "Board token create help documents the required output path",
  () =>
    fixture(({ cli }) => {
      const help = cli("create", "--help");
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("forge board token create");
      expect(help.stdout).toContain("--out <string> (required)");
      expect(help.stdout).toContain(
        "Board serve accepts issued tokens starting in Board 3b.",
      );
      expect(help.stdout).toContain(
        "bootstrap bearer setting, where revocation does not apply",
      );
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
      const {
        result: { durability, ...info },
      } = JSON.parse(first.stdout) as {
        result: { id: string; durability: string };
      };
      expect(durability).toBe("confirmed");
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

test.skipIf(process.platform !== "linux")(
  "Board rejects pasted bearer names before creating a token or echoing them",
  () =>
    fixture(({ cli, root }) => {
      const bare = "a".repeat(43);
      const token = `fbt_${bare}`;
      for (const name of [
        bare,
        token,
        `${token}-copy`,
        `copy-${token}`,
        `a${token}z`,
        `copy.${token}.copy`,
      ]) {
        const response = cli(
          "create",
          "--name",
          name,
          "--kind",
          "agent",
          "--out",
          "token",
        );
        const output = response.stdout + response.stderr;
        expect(output.includes(name) || output.includes(bare)).toBe(false);
        expect(JSON.parse(response.stdout)).toMatchObject({
          ok: false,
          error: { code: "INPUT_INVALID" },
        });
        expect(existsSync(join(root, "token"))).toBe(false);
      }
      expect(JSON.parse(cli("list").stdout)).toMatchObject({
        result: { tokens: [] },
      });
    }),
  timeout,
);

test.skipIf(process.platform !== "linux")(
  "Catalog call cannot substitute project context or echo malformed Board context",
  () =>
    fixture(({ create, cli, forge }) => {
      const response = create("token");
      expect(response.status).toBe(0);
      const {
        result: { id },
      } = JSON.parse(response.stdout) as { result: { id: string } };
      const call = (op: string, context: object, input: object) =>
        forge([
          "catalog",
          "call",
          "--input",
          JSON.stringify({ op, context, input }),
        ]);
      const actor = { kind: "human", id: "local-cli" };
      const project = { id: randomUUID() };
      const revoked = call("board.token-revoke", { actor, project }, { id });
      expect(JSON.parse(revoked.stdout)).toMatchObject({ ok: false });
      expect(JSON.parse(cli("list").stdout)).toMatchObject({
        result: { tokens: [{ id, revoked: false }] },
      });
      const malformed = call(
        "board.token-create",
        { actor: { ...actor, id: { leaked: `fbt_${"a".repeat(43)}` } } },
        {},
      );
      expect(JSON.parse(malformed.stdout)).toMatchObject({ ok: false });
    }),
  timeout,
);

test.skipIf(process.platform !== "linux")(
  "Board reports a committed token with a warning if closing device state fails",
  () =>
    fixture(({ forge, cli, root }) => {
      const hook = join(root, "close.mjs");
      const stateModule = pathToFileURL(resolve("dist/src/assembly/state.js"));
      writeFileSync(
        hook,
        `import { LocalState } from ${JSON.stringify(stateModule.href)};
const acquire = LocalState.prototype.acquire;
LocalState.prototype.acquire = async function (write, ...args) {
  const lease = await acquire.call(this, write, ...args);
  return write ? {
    ...lease,
    async close() {
      await lease.close();
      throw new Error("Injected device close failure");
    },
  } : lease;
};`,
      );
      const response = forge(
        [
          "board",
          "token",
          "create",
          "--name",
          "worker",
          "--kind",
          "agent",
          "--out",
          "token",
        ],
        ["--import", hook],
      );
      expect(JSON.parse(response.stdout)).toMatchObject({
        ok: true,
        warnings: [{ code: "BOARD_STATE_CLOSE_FAILED" }],
      });
      expect(existsSync(join(root, "token"))).toBe(true);
      expect(JSON.parse(cli("list").stdout)).toMatchObject({
        result: { tokens: [{ name: "worker" }] },
      });
    }),
  timeout,
);

test.skipIf(process.platform !== "linux")(
  "Board token list never repairs device database permissions",
  () =>
    fixture(({ create, cli, device }) => {
      expect(create("token").status).toBe(0);
      const database = join(device, "records.sqlite");
      chmodSync(database, 0o640);
      cli("list");
      expect(statSync(database).mode & 0o7777).toBe(0o640);
    }),
  timeout,
);

test.skipIf(process.platform !== "linux")(
  "Board reports unconfirmed directory-entry durability without exposing the token",
  () =>
    fixture(({ forge, root }) => {
      const hook = join(root, "durability.mjs");
      writeFileSync(
        hook,
        `import { registerHooks } from "node:module";
registerHooks({load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith("/adapters/fs/durable-io.js")) return loaded;
  const source = String(loaded.source);
  const expected = 'durability: parent ? "confirmed" : "unconfirmed"';
  if (!source.includes(expected)) throw new Error("Private creation fixture did not match");
  return { ...loaded, source: source.replace(expected, 'durability: "unconfirmed"') };
}});`,
      );
      const response = forge(
        [
          "board",
          "token",
          "create",
          "--name",
          "worker",
          "--kind",
          "agent",
          "--out",
          "token",
        ],
        ["--import", hook],
      );
      expect(response.status).toBe(0);
      expect(JSON.parse(response.stdout)).toMatchObject({
        ok: true,
        result: { durability: "unconfirmed" },
      });
      expect(response.stderr).toContain(
        "directory-entry durability is unconfirmed",
      );
    }),
  timeout,
);

test.skipIf(process.platform !== "linux")(
  "A cloud binding gained during writable state open refuses Board token creation",
  () =>
    fixture(({ forge, cli, root, project, device }) => {
      const hook = join(root, "bind.mjs");
      const binding = join(root, ".forge", "cloud.json");
      const stateModule = pathToFileURL(resolve("dist/src/assembly/state.js"));
      writeFileSync(
        hook,
        `import { LocalState } from ${JSON.stringify(stateModule.href)};
import { writeFileSync } from "node:fs";
const acquire = LocalState.prototype.acquire;
LocalState.prototype.acquire = async function (write, ...args) {
  const held = await acquire.call(this, write, ...args);
  if (write) writeFileSync(${JSON.stringify(binding)}, ${JSON.stringify(
    JSON.stringify({
      schema: 1,
      identity: project,
      origin: "https://forge.example.test",
      project: "board-fixture",
    }),
  )});
  return held;
};`,
      );
      const response = forge(
        [
          "board",
          "token",
          "create",
          "--name",
          "worker",
          "--kind",
          "agent",
          "--out",
          "token",
        ],
        ["--import", hook],
      );
      expect(JSON.parse(response.stdout)).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });
      expect(existsSync(join(root, "token"))).toBe(false);
      expect(existsSync(join(device, "records.sqlite"))).toBe(true);
      rmSync(binding);
      expect(JSON.parse(cli("list").stdout)).toMatchObject({
        ok: true,
        result: { tokens: [] },
      });
    }),
  timeout,
);

test.skipIf(process.platform !== "linux")(
  "A committed Board token keeps its receipt when private-file release fails",
  () =>
    fixture(({ forge, cli, root }) => {
      const hook = join(root, "release.mjs");
      writeFileSync(
        hook,
        `import { registerHooks } from "node:module";
registerHooks({load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith("/adapters/fs/durable-io.js")) return loaded;
  const source = String(loaded.source);
  if (!source.includes("release,")) throw new Error("Release fixture did not match");
  return { ...loaded, source: source.replace("release,", 'release() { release(); throw new Error("Injected release failure"); },') };
}});`,
      );
      const response = forge(
        [
          "board",
          "token",
          "create",
          "--name",
          "worker",
          "--kind",
          "agent",
          "--out",
          "token",
        ],
        ["--import", hook],
      );
      expect(response.status).toBe(0);
      const result = JSON.parse(response.stdout) as { result: { id: string } };
      expect(result).toMatchObject({
        ok: true,
        result: { durability: "confirmed" },
      });
      expect(response.stderr).toContain(
        "Could not close Board token file handles.",
      );
      expect(existsSync(join(root, "token"))).toBe(true);
      expect(JSON.parse(cli("list").stdout)).toMatchObject({
        result: { tokens: [{ id: result.result.id, revoked: false }] },
      });
    }),
  timeout,
);
