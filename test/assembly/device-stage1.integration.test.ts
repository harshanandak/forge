import { expect, test } from "bun:test";
import { localSeat } from "../../src/adapters/fs/device-session.ts";
import { attendedTerminal } from "../../src/assembly/approval.ts";
test("proc stat and command lines require an active local seat and identifiable ancestry", () => {
  const read = (path: string) =>
    path.endsWith("cgroup")
      ? "0::/user.slice/user-33.slice/session-c2.scope\n"
      : path.endsWith("/c2")
        ? "ACTIVE=1\nSTATE=active\nREMOTE=0\nSEAT=seat0\nUID=33"
        : path.endsWith("/stat")
          ? path.includes("/2/")
            ? "2 (a ) b) S 1 3"
            : "1 (init) S 0 1"
          : "terminal";
  expect(localSeat({}, 2, 33, read)).toBe(true);
  expect(
    localSeat({}, 2, 33, (p) =>
      p === "/proc/2/cmdline" ? "forge\0device\0read\0screenplay.txt" : read(p),
    ),
  ).toBe(true);
  expect(localSeat({}, 2, 33, read, () => "/bin/sshd (deleted)")).toBe(false);
  expect(localSeat({}, 2, 33, read, () => "/bin/bash (deleted)")).toBe(true);
  expect(
    localSeat({}, 2, 33, (p) => read(p).replace("0::", "1:name=systemd:")),
  ).toBe(true);
  for (const prefix of ["0::/other", "1:cpu:", "0::/user.slice/user-1.slice"])
    expect(localSeat({}, 2, 33, (p) => read(p).replace("0::", prefix))).toBe(
      false,
    );
  expect(
    localSeat({}, 2, 33, (p) => read(p).replace("user-33", "user-34")),
  ).toBe(false);
  expect(
    localSeat({}, 2, 33, (p) =>
      p.endsWith("/cgroup")
        ? ""
        : p.startsWith("/run/")
          ? read("/c2")
          : read(p),
    ),
  ).toBe(false);
  expect(localSeat({}, 2, 33, read, () => "/usr/bin/sshd")).toBe(false);
  for (const suffix of ["/stat", "/cmdline"])
    expect(
      localSeat({}, 2, 33, (p) => {
        if (p.endsWith(suffix)) throw new Error();
        return read(p);
      }),
    ).toBe(false);
  for (const args of [
    "node\0--max-old-space-size\0" + "4096\0/opt/code-server/main.js",
    "node\0--env-file\0.env\0/opt/code-server/main.js",
    "bun\0run\0/opt/code-server/main.js",
    "java\0-cp\0jetbrains",
    "local\0/usr/bin/sshd",
    "node\0--no-warnings\0/opt/code-server/main.js",
    "python3\0-I\0-m\0webterm",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace("terminal", args))).toBe(
      false,
    );
  expect(
    localSeat({}, 2, 33, (p) => read(p).replace("terminal", "bash\0screen")),
  ).toBe(false);
  const exe = (path: string) => {
    if (path.includes("/1/"))
      throw Object.assign(new Error(), { code: "EACCES" });
    return "/bin/bash";
  };
  const foreign = (p: string) =>
    p.endsWith("/status") ? "Uid:\t0\t0\t0\t0" : read(p);
  expect(localSeat({}, 2, 33, foreign, exe)).toBe(true);
  expect(
    localSeat({}, 2, 33, (p) => foreign(p).replace("Uid:\t0", "Uid:\t42"), exe),
  ).toBe(false);
  expect(
    localSeat({}, 2, 33, (p) => foreign(p).replace("init", "sshd"), exe),
  ).toBe(false);
  expect(
    localSeat({}, 2, 33, (p) => foreign(p).replace("Uid:\t0", "Uid:\t33"), exe),
  ).toBe(false);
  for (const name of [
    "sshd",
    "tmux: server",
    "SCREEN",
    "Xvnc",
    "xrdp",
    "ttyd",
    "/tmp/.vscode-server",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace("a ) b", name))).toBe(
      false,
    );
  for (const key of [
    "TMUX",
    "STY",
    "SSH_CLIENT",
    "XRDP_SESSION",
    "VNCSESSION",
    "VSCODE_IPC_HOOK_CLI",
  ])
    expect(localSeat({ [key]: "1" }, 2, 33, read)).toBe(false);
  for (const item of [
    "REMOTE=0",
    "SEAT=seat0",
    "ACTIVE=1",
    "STATE=active",
    "session-c2.scope",
    "UID=33",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace(item, ""))).toBe(false);
  expect(attendedTerminal({ CODEX_THREAD_ID: "test" }, true, true)).toBe(false);
  expect(attendedTerminal({}, false, true)).toBe(false);
  expect(attendedTerminal({}, true, false)).toBe(false);
}, 5000);
