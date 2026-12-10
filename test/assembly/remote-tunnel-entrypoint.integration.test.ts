import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  pickFreePort,
  readTunnelState,
  REMOTE_TUNNEL_ENV,
} from "../../src/assembly/remote-connect.ts";
import { sandbox } from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

test("the built remote-tunnel entrypoint runs under real node and writes its supervisor state", async () => {
  const bin = resolve(import.meta.dirname, "../../dist/bin/remote-tunnel.js");
  expect(existsSync(bin)).toBe(true);
  const sb = sandbox();
  const child = spawn(process.execPath, [bin], {
    cwd: sb.root,
    env: {
      ...process.env,
      [REMOTE_TUNNEL_ENV]: JSON.stringify({
        schema: 1,
        transport: "ssh",
        destination: "user@127.0.0.1",
        sshPort: 1,
        localPort: await pickFreePort(),
        servePort: 8787,
        home: sb.home,
        cwd: sb.root,
      }),
    },
    stdio: "ignore",
  });
  const exited = new Promise<number | null>((done) => {
    child.once("exit", (code) => done(code));
  });
  try {
    const deadline = Date.now() + 10_000;
    let state = readTunnelState(sb.home);
    while (
      (state === undefined || state.pid !== child.pid) &&
      child.exitCode === null &&
      Date.now() < deadline
    ) {
      await new Promise((done) => setTimeout(done, 50));
      state = readTunnelState(sb.home);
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
    sb.close();
  }
}, 20_000);
