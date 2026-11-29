import { afterEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOST_KEY_PREFIX, TOKEN_PREFIX } from "../../src/contract/ids.ts";
import { protectionFixture, timeout } from "../core/protect-fixture.ts";
import { adminFixture, create, output } from "./admin-fixtures.ts";

setDefaultTimeout(timeout);
const { temp, cleanup } = protectionFixture();
afterEach(cleanup);
const commands = [
  ["token", "mcp", "tok_fixture", "revokeToken"],
  ["host", "hooks", "hst_fixture", "revokeHostKey"],
] as const;

test.each(commands)(
  "%s disables creation and permits revocation",
  async (kind, block, id, revoke) => {
    const f = await adminFixture(temp());
    f.config[block] = { enabled: false };
    const revokeId = mock<(_id: string) => boolean>(
      () => false,
    ).mockReturnValueOnce(true);
    f.core[revoke] = revokeId;
    const path = f.path("credential");
    expect(await f.run(create(kind, path))).toEqual(
      output(1, "", "BLOCK_DISABLED: " + block + "\n"),
    );
    expect(existsSync(path)).toBe(false);
    expect(f.deps.protectPath).not.toHaveBeenCalled();
    expect(f.register).not.toHaveBeenCalled();
    expect(await f.run([kind, "revoke", id])).toEqual(output(0, "revoked\n"));
    expect(await f.run([kind, "revoke", id])).toEqual(output(1, "not found\n"));
    expect((await f.run([kind, "revoke", "per_a"])).status).toBe(2);
    expect(revokeId.mock.calls).toEqual([[id], [id]]);
  },
);

test.each(["token", "host"])(
  "%s refuses credential-shaped output paths",
  async (kind) => {
    const f = await adminFixture(temp());
    for (const prefix of [TOKEN_PREFIX, HOST_KEY_PREFIX]) {
      const path = f.path("export-" + prefix + "x".repeat(43));
      expect(await f.run(create(kind, path))).toEqual(
        output(1, "", "OUTPUT_UNSAFE\n"),
      );
      expect(await f.run(create(kind, join(path, "credential")))).toEqual(
        output(1, "", "OUTPUT_UNSAFE\n"),
      );
      expect(existsSync(path)).toBe(false);
    }
    expect(f.deps.protectPath).not.toHaveBeenCalled();
    expect(f.register).not.toHaveBeenCalled();
  },
);

test.each(["token", "host"])(
  "%s rolls back failed writes and registration",
  async (kind) => {
    const f = await adminFixture(temp());
    const path = f.path("credential");
    f.state.failWrite = true;
    expect(await f.run(create(kind, path))).toEqual(
      output(1, "", "CREDENTIAL_UNAVAILABLE\n"),
    );
    expect(existsSync(path)).toBe(false);
    expect(f.register).not.toHaveBeenCalled();
    f.state.failWrite = false;
    for (const person of ["per_nobody", "per_a"]) {
      expect(await f.run(create(kind, path, person))).toEqual(
        output(1, "", "PERSON_UNKNOWN\n"),
      );
      expect(existsSync(path)).toBe(false);
    }
    expect(f.sizes).toEqual([0, 0, 0]);
    expect(f.registeredFds).toEqual([-1, -1]);
  },
);

test("refuses existing files and either git worktree marker", async () => {
  const f = await adminFixture(temp());
  const existing = f.path("existing");
  await writeFile(existing, "keep");
  expect((await f.run(create("token", existing))).status).toBe(1);
  expect(await readFile(existing, "utf8")).toBe("keep");
  for (const kind of ["file", "dir"]) {
    const repo = f.path(kind);
    await mkdir(repo);
    const git = join(repo, ".git");
    if (kind === "file") await writeFile(git, "gitdir: fixture");
    else await mkdir(git);
    const parent = join(repo, "secrets");
    expect(
      (await f.run(create("host", join(parent, "credential")))).status,
    ).toBe(1);
    expect(existsSync(parent)).toBe(false);
  }
  expect(f.register).not.toHaveBeenCalled();
});

test("refuses an unsafe parent or a refused private handle", async () => {
  const f = await adminFixture(temp());
  const path = f.path("credential");
  f.state.private = false;
  expect((await f.run(create("token", path))).stderr).toBe(
    "OUTPUT_PARENT_UNSAFE\n",
  );
  f.state.private = true;
  f.state.fileAllowed = false;
  expect((await f.run(create("host", path))).stderr).toBe("OUTPUT_UNSAFE\n");
  expect(f.sizes).toEqual([]);
  expect(existsSync(path)).toBe(false);
  expect(f.register).not.toHaveBeenCalled();
});

test("invalid commands give one fixed usage line", async () => {
  const f = await adminFixture(temp());
  const cases = [
    [],
    ["unknown"],
    ["token", "create"],
    [...create("host", f.path("x")), "extra"],
  ];
  for (const args of cases) {
    expect(await f.run(args)).toEqual(
      output(2, "", "usage: forge-hub token|host create|revoke, inbox, send\n"),
    );
  }
  expect(f.register).not.toHaveBeenCalled();
});
