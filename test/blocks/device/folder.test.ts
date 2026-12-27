import { expect, test } from "bun:test";
import {
  choose,
  chosen,
  forget,
  localLogin,
  type FolderDevice,
} from "../../../src/blocks/device/folder.ts";

const DAY = 86_400_000;
const path = "/home/example/docs";
const identity = {
  person: "1000",
  device: "local",
  project: "example",
  block: "folder-notes",
  blockDigest: "sha256:" + "a".repeat(64),
};

function setup() {
  const state = {
    data: undefined as string | undefined,
    directory: "1:20",
    now: 1_000_000,
    uptimeMs: 5_000,
    present: true,
    filesystem: "local",
    opened: 0,
    closed: 0,
    locks: 0,
  };
  const device: FolderDevice = {
    home: "/home/example",
    protectedRoots: ["/home/example/.forge", "/home/example/state"],
    atDevice: () => state.present,
    clock: () => ({ now: state.now, uptimeMs: state.uptimeMs }),
    files: {
      read: () => state.data,
      write: (_name, value) => {
        expect(state.locks).toBe(1);
        state.data = value;
      },
      remove: () => {
        expect(state.locks).toBe(1);
        state.data = undefined;
      },
      lock: () => {
        state.locks++;
        return { release: () => void state.locks-- };
      },
    },
    reader: {
      supported: true,
      openChosenFolder(chosenPath, eligible) {
        if (
          !eligible({
            resolvedPath: chosenPath,
            filesystem: state.filesystem,
            identity: state.directory,
          })
        )
          return Promise.resolve({ ok: false, reason: "denied" });
        state.opened++;
        return Promise.resolve({
          ok: true,
          folder: {
            list: () => Promise.resolve({ ok: false, reason: "denied" }),
            read: () => Promise.resolve({ ok: false, reason: "denied" }),
            close: () => {
              state.closed++;
              return Promise.resolve();
            },
          },
        });
      },
    },
  };
  const current = async (who = identity) => {
    const found = await chosen(device, who);
    await found?.folder.close();
    return found;
  };
  return { state, device, current };
}

test("login checks refuse remote ancestry and allow local desktop terminals", () => {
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

test("a choice belongs to one person, device, project, block name and digest", async () => {
  const { state, device, current } = setup();
  expect(await current()).toBeUndefined();
  const made = await choose(device, identity, path);
  expect(made).toBeString();
  expect(await current()).toMatchObject({ path, folderId: made });
  for (const other of [
    { person: "1001" },
    { device: "other" },
    { project: "other" },
    { block: "renamed" },
    { blockDigest: "sha256:" + "b".repeat(64) },
  ])
    expect(await current({ ...identity, ...other })).toBeUndefined();
  expect(await current()).toBeDefined();
  expect(state.closed).toBe(state.opened);
}, 5000);

test("a choice that ends while its folder is being opened is not used", async () => {
  const { state, device, current } = setup();
  const reader = device.reader;
  if (!reader.supported) throw new Error("expected a supported reader");
  const changes: (() => void)[] = [
    () => (state.data = undefined),
    () =>
      (state.data = JSON.stringify({
        ...(JSON.parse(state.data!) as object),
        folderId: "newer",
      })),
    () => (state.now += DAY),
  ];
  for (const change of changes) {
    await choose(device, identity, path);
    expect(await current()).toBeDefined();
    const raced: FolderDevice = {
      ...device,
      reader: {
        supported: true,
        openChosenFolder: async (chosenPath, eligible) => {
          const opened = await reader.openChosenFolder(chosenPath, eligible);
          change();
          return opened;
        },
      },
    };
    expect(await chosen(raced, identity)).toBeUndefined();
    expect(state.closed).toBe(state.opened);
  }
}, 5000);

test("another directory at the same path is not the chosen one", async () => {
  const { state, device, current } = setup();
  await choose(device, identity, path);
  for (const directory of ["1:21", "2:20"]) {
    state.directory = directory;
    expect(await current()).toBeUndefined();
  }
  state.directory = "1:20";
  expect(await current()).toBeDefined();
  expect(state.closed).toBe(state.opened);
}, 5000);

test("a folder that fails a check stores nothing and keeps the earlier choice", async () => {
  const { state, device, current } = setup();
  await choose(device, identity, path);
  const before = state.data;
  for (const bad of [
    "/home/example",
    "/home/other/docs",
    "/home/example/.config",
    "/home/example/state",
    "/home/example/state/deep",
    "docs",
  ])
    expect(await choose(device, identity, bad)).toBeUndefined();
  expect(
    await choose(
      { ...device, home: "/home/.hidden" },
      identity,
      "/home/.hidden/docs",
    ),
  ).toBeUndefined();
  state.filesystem = "network";
  expect(await choose(device, identity, path)).toBeUndefined();
  state.filesystem = "local";
  state.present = false;
  const opened = state.opened;
  expect(await choose(device, identity, path)).toBeUndefined();
  expect(state.opened).toBe(opened);
  state.present = true;
  expect(state.data).toBe(before);
  expect(await current()).toBeDefined();
  expect(state.closed).toBe(state.opened);
}, 5000);

test("a choice ends at exactly 24 hours and choosing again gives a new folder id", async () => {
  const { state, device, current } = setup();
  const first = await choose(device, identity, path);
  state.now += DAY - 1;
  expect(await current()).toBeDefined();
  state.now += 1;
  expect(await current()).toBeUndefined();
  const second = await choose(device, identity, path);
  expect(second).toBeString();
  expect(second).not.toBe(first);
  expect((await current())?.folderId).toBe(second);
}, 5000);

test("a clock that went backwards never extends a choice", async () => {
  const { state, device, current } = setup();
  await choose(device, identity, path);
  const { now, uptimeMs } = state;
  state.now = now - 1;
  expect(await current()).toBeUndefined();
  state.now = now + 1;
  state.uptimeMs = uptimeMs + DAY - 1;
  expect(await current()).toBeDefined();
  state.uptimeMs = uptimeMs + DAY;
  expect(await current()).toBeUndefined();
  state.uptimeMs = 1;
  expect(await current()).toBeDefined();
}, 5000);

test("forget reports whether a record existed and accepts a damaged one", async () => {
  const { state, device, current } = setup();
  expect(forget(device)).toBe(false);
  await choose(device, identity, path);
  expect(forget(device)).toBe(true);
  expect(await current()).toBeUndefined();
  for (const damaged of ["", "{", "null", "[]", "7", '{"path":7}']) {
    state.data = damaged;
    expect(await current()).toBeUndefined();
    expect(forget(device)).toBe(true);
    expect(state.data).toBeUndefined();
  }
  await choose(device, identity, path);
  const whole = JSON.parse(state.data!) as Record<string, unknown>;
  for (const field of Object.keys(whole)) {
    state.data = JSON.stringify({ ...whole, [field]: null });
    expect(await current()).toBeUndefined();
  }
}, 5000);

test("an unreadable record is no choice and can still be forgotten", async () => {
  const { device, current } = setup();
  await choose(device, identity, path);
  device.files.read = () => {
    throw new Error("refused");
  };
  expect(await current()).toBeUndefined();
  expect(forget(device)).toBe(true);
}, 5000);

test("an unsupported system is refused before anything is checked, opened or stored", async () => {
  const touched = () => {
    throw new Error("must not be reached");
  };
  const device: FolderDevice = {
    ...setup().device,
    reader: { supported: false, reason: "unsupported_system" },
    files: { read: touched, write: touched, remove: touched, lock: touched },
    atDevice: touched,
    clock: touched,
  };
  expect(await choose(device, identity, path)).toBeUndefined();
  expect(forget(device)).toBe(false);
  expect(await chosen(device, identity)).toBeUndefined();
}, 5000);
