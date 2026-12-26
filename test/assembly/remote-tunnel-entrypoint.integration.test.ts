import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  checkoutTunnelFiles,
  pickFreePort,
  readTunnelState,
  REMOTE_TUNNEL_ENV,
} from "../../src/assembly/remote-connect.ts";
import { sandbox } from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const STATE_FILE = checkoutTunnelFiles(import.meta.dirname)[0];

function outsideDirectory(root: string, candidate: string): boolean {
  const relation = relative(root, candidate);
  return (
    relation !== "" &&
    (relation === ".." ||
      relation.startsWith(`..${sep}`) ||
      isAbsolute(relation))
  );
}

test("the built remote-tunnel entrypoint runs under real node and writes its supervisor state", async () => {
  const bin = resolve(import.meta.dirname, "../../dist/bin/remote-tunnel.js");
  expect(existsSync(bin)).toBe(true);
  const sb = sandbox();
  const childCwd = resolve(import.meta.dirname);
  expect(outsideDirectory(sb.dir, childCwd)).toBe(true);
  const child = spawn(process.execPath, [bin], {
    cwd: childCwd,
    env: {
      ...process.env,
      FORGE_DEVICE_ROOT: sb.deviceRoot,
      [REMOTE_TUNNEL_ENV]: JSON.stringify({
        schema: 1,
        transport: "ssh",
        destination: "user@127.0.0.1",
        sshPort: 1,
        localPort: await pickFreePort(),
        servePort: 8787,
        home: sb.home,
        cwd: childCwd,
        stateFile: STATE_FILE,
      }),
    },
    stdio: "ignore",
  });
  const exited = new Promise<number | null>((done) => {
    child.once("exit", (code) => done(code));
  });
  try {
    const deadline = Date.now() + 10_000;
    let state = readTunnelState({ deviceRoot: sb.deviceRoot }, STATE_FILE);
    while (
      (state === undefined || state.pid !== child.pid) &&
      child.exitCode === null &&
      Date.now() < deadline
    ) {
      await new Promise((done) => setTimeout(done, 50));
      state = readTunnelState({ deviceRoot: sb.deviceRoot }, STATE_FILE);
    }
    expect(child.exitCode).toBeNull();
    expect(state?.pid).toBe(child.pid);
    expect(state?.transport).toBe("ssh");
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    const code = await Promise.race([
      exited,
      new Promise<null>((done) => setTimeout(() => done(null), 5_000)),
    ]);
    if (code === null && child.exitCode === null) child.kill("SIGKILL");
    if (child.exitCode === null) await exited;
    sb.close();
  }
}, 20_000);

test.skipIf(process.platform === "win32")(
  "the built remote-tunnel entrypoint spawns its ssh command and reaches ready when the forwarded health check answers",
  async () => {
    const bin = resolve(import.meta.dirname, "../../dist/bin/remote-tunnel.js");
    expect(existsSync(bin)).toBe(true);
    const sb = sandbox();
    const childCwd = resolve(import.meta.dirname);
    expect(outsideDirectory(sb.dir, childCwd)).toBe(true);
    const fakeBin = join(sb.dir, "fake-bin");
    mkdirSync(fakeBin);
    const fakeScript = join(fakeBin, "fake-ssh.mjs");
    writeFileSync(
      fakeScript,
      [
        'import { createServer } from "node:http";',
        'const at = process.argv.indexOf("-L");',
        'const port = Number(String(process.argv[at + 1]).split(":")[1]);',
        "createServer((_req, res) => {",
        '  res.setHeader("content-type", "application/json");',
        "  res.end(JSON.stringify({ ok: true }));",
        '}).listen(port, "127.0.0.1");',
        "",
      ].join("\n"),
    );
    const fakeSsh = join(fakeBin, "ssh");
    writeFileSync(
      fakeSsh,
      ["#!/bin/sh", `exec '${process.execPath}' '${fakeScript}' "$@"`, ""].join(
        "\n",
      ),
    );
    chmodSync(fakeSsh, 0o755);
    const child = spawn(process.execPath, [bin], {
      cwd: childCwd,
      env: {
        ...process.env,
        FORGE_DEVICE_ROOT: sb.deviceRoot,
        PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
        [REMOTE_TUNNEL_ENV]: JSON.stringify({
          schema: 1,
          transport: "ssh",
          destination: "user@127.0.0.1",
          sshPort: 22,
          localPort: await pickFreePort(),
          servePort: 8787,
          home: sb.home,
          cwd: childCwd,
          stateFile: STATE_FILE,
        }),
      },
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((done) => {
      child.once("exit", (code) => done(code));
    });
    try {
      const deadline = Date.now() + 15_000;
      let state = readTunnelState({ deviceRoot: sb.deviceRoot }, STATE_FILE);
      while (
        (state === undefined ||
          state.pid !== child.pid ||
          state.state !== "ready") &&
        child.exitCode === null &&
        Date.now() < deadline
      ) {
        await new Promise((done) => setTimeout(done, 50));
        state = readTunnelState({ deviceRoot: sb.deviceRoot }, STATE_FILE);
      }
      expect(child.exitCode).toBeNull();
      expect(state?.pid).toBe(child.pid);
      expect(state?.transport).toBe("ssh");
      expect(state?.state).toBe("ready");
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      const code = await Promise.race([
        exited,
        new Promise<null>((done) => setTimeout(() => done(null), 5_000)),
      ]);
      if (code === null && child.exitCode === null) child.kill("SIGKILL");
      sb.close();
    }
  },
  30_000,
);
