import { afterEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOST_KEY_PREFIX, TOKEN_PREFIX } from "../../src/contract/ids.ts";
import { protectionFixture } from "../core/protect-fixture.ts";
import { adminFixture, create, output, refusal } from "./admin-fixtures.ts";

setDefaultTimeout(30_000);
const { temp, cleanup } = protectionFixture();
afterEach(cleanup);
const commands = [
  ["token", "mcp", "tok_fixture", "revokeToken"],
  ["host", "hooks", "hst_fixture", "revokeHostKey"],
] as const;
const kinds = ["token", "host"];

test.each(commands)(
  "%s disables creation and permits revocation",
  async (kind, block, id, revoke) => {
    const f = await adminFixture(temp());
    f.config[block] = { enabled: false };
    const revokeId = mock((_id: string) => false);
    revokeId.mockReturnValueOnce(true);
    f.core[revoke] = revokeId;
    const path = f.path("credential");
    expect(await f.run(create(kind, path))).toEqual(
      refusal("BLOCK_DISABLED: " + block),
    );
    expect(existsSync(path)).toBe(false);
    expect(f.protectPath).not.toHaveBeenCalled();
    expect(f.register).not.toHaveBeenCalled();
    expect(await f.run([kind, "revoke", id])).toEqual(output(0, "revoked\n"));
    expect(await f.run([kind, "revoke", id])).toEqual(output(1, "not found\n"));
    expect((await f.run([kind, "revoke", "per_a"])).status).toBe(2);
    expect(revokeId.mock.calls).toEqual([[id], [id]]);
  },
);

test.each(kinds)("%s refuses credential-shaped paths", async (kind) => {
  const f = await adminFixture(temp());
  for (const prefix of [TOKEN_PREFIX, HOST_KEY_PREFIX]) {
    const path = f.path("export-" + prefix + "x".repeat(43));
    for (const target of [path, join(path, "credential")])
      expect(await f.run(create(kind, target))).toEqual(
        refusal("OUTPUT_UNSAFE"),
      );
    expect(existsSync(path)).toBe(false);
  }
  expect(f.protectPath).not.toHaveBeenCalled();
  expect(f.register).not.toHaveBeenCalled();
});

test.each(kinds)("%s reports credential rollback outcomes", async (kind) => {
  const f = await adminFixture(temp());
  const path = f.path("credential");
  f.state.failAt = "write";
  expect(await f.run(create(kind, path))).toEqual(
    refusal("CREDENTIAL_UNAVAILABLE"),
  );
  expect(existsSync(path)).toBe(false);
  expect(f.register).not.toHaveBeenCalled();
  f.state.failAt = "register";
  expect(await f.run(create(kind, path))).toEqual(
    refusal("CREDENTIAL_UNAVAILABLE"),
  );
  expect(existsSync(path)).toBe(false);
  f.state.failAt = "";
  const denied = Object.assign(new Error(path), { code: "EPERM" });
  f.removeFile.mockRejectedValueOnce(denied);
  expect(await f.run(create(kind, path))).toEqual(
    refusal("CREDENTIAL_ROLLBACK_FAILED"),
  );
  expect(existsSync(path)).toBe(true);
  expect(f.sizes).toEqual([0, 0, 0]);
  expect(f.registeredFds).toEqual([-1, -1]);
});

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

test("refuses unsafe and malformed create requests", async () => {
  const f = await adminFixture(temp());
  const path = f.path("credential");
  f.state.failAt = "parent";
  expect((await f.run(create("token", path))).stderr).toBe(
    "OUTPUT_PARENT_UNSAFE\n",
  );
  f.state.failAt = "file";
  expect((await f.run(create("host", path))).stderr).toBe("OUTPUT_UNSAFE\n");
  expect(f.sizes).toEqual([]);
  expect(existsSync(path)).toBe(false);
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
