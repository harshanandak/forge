import { expect, test } from "bun:test";
import {
  localLogin,
  chosen,
  choose,
  forget,
} from "../../../src/blocks/device/folder.ts";

test("login checks supplement Forge caller isolation and allow local desktop terminals", () => {
  const parent = (pid: number) => ({ name: "terminal", parent: pid - 1 });
  expect(localLogin({}, 3, parent)).toBe(true);
  for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])
    expect(localLogin({ [key]: "" }, 3, parent)).toBe(false);
  for (const name of [
    "sshd",
    "sshd-session",
    "dropbear",
    "mosh-server",
    "telnetd",
    "tmux: server",
    "SCREEN",
    "xrdp",
    "Xvnc",
    "code-server",
    "wetty",
  ])
    expect(
      localLogin({}, 3, (pid) =>
        pid === 2 ? { name, parent: 1 } : parent(pid),
      ),
    ).toBe(false);
  expect(localLogin({}, 3, () => undefined)).toBe(false);
  expect(localLogin({}, 3, () => ({ name: "loop", parent: 3 }))).toBe(false);
}, 5000);

test("only the current private folder grant allows its device until expiry or removal", () => {
  let data: string | undefined;
  const files = {
    read: () => data,
    write: (_: string, value: string) => {
      data = value;
    },
    remove: () => {
      data = undefined;
    },
  };
  const identity = {
    person: "owner",
    device: "local",
    project: "example",
    blockDigest: "a".repeat(64),
  };
  expect(chosen(files, identity, "list", 1)).toBeUndefined();
  choose(files, identity, "/home/example/docs", 1);
  for (const op of ["list", "read"] as const) {
    expect(chosen(files, identity, op, 2)?.path).toBe("/home/example/docs");
    expect(
      chosen(files, { ...identity, device: "other" }, op, 2),
    ).toBeUndefined();
    expect(chosen(files, identity, op, 86400001)).toBeUndefined();
  }
  const saved = data;
  data = "{";
  expect(chosen(files, identity, "read", 2)).toBeUndefined();
  data = saved;
  const previous = chosen(files, identity, "read", 2);
  choose(files, identity, "/home/example/docs", 3);
  expect(chosen(files, identity, "read", 4)?.folderId).not.toBe(
    previous?.folderId,
  );
  forget(files);
  expect(chosen(files, identity, "read", 4)).toBeUndefined();
}, 5000);
