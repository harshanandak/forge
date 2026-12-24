import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnCapture } from "../spawn-capture.ts";
import { processStartTime } from "../tools/owned-process.ts";
import { OTHER_PROJECT_ID, PROJECT_ID } from "./cloud-fixture.ts";
import {
  closeHosts,
  HOST_PREFIX,
  openHost,
  until,
  withHost,
} from "./remote-ssh-host.fixture.ts";

const notLinux = process.platform !== "linux";

afterEach(closeHosts);

test.skipIf(notLinux)(
  "two checkouts share issues over real ssh, one disconnects alone, and a dropped connection comes back",
  () =>
    withHost(async (host) => {
      const home = "laptop";
      const one = host.client("one", { home, identity: PROJECT_ID });
      const two = host.client("two", { home, identity: OTHER_PROJECT_ID });

      const first = await one.connect();
      expect(first["transport"]).toBe("ssh");
      const written = await one.write("Written through the first tunnel");
      const second = await two.connect();
      expect(second["supervisorPid"]).not.toBe(first["supervisorPid"]);
      expect(second["origin"]).not.toBe(first["origin"]);
      expect(await two.read(written)).toBe("Written through the first tunnel");
      expect(host.connections()).toHaveLength(2);

      expect(await one.disconnect()).toMatchObject({
        status: "disconnected",
        tunnelStopped: true,
      });
      expect(await one.status()).toMatchObject({ status: "not-connected" });
      const running = {
        status: "connected",
        transport: "ssh",
        tunnelState: "ready",
        supervisorPid: second["supervisorPid"],
      };
      expect(await two.status()).toMatchObject(running);
      const alone = await two.write("Written after the first left");
      expect(await two.read(alone)).toBe("Written after the first left");

      await until("one connection", () => host.connections().length === 1);
      const dropped = host.connections()[0]!;
      process.kill(dropped, "SIGTERM");
      await until("a new connection", () => {
        const now = host.connections();
        return now.length === 1 && now[0] !== dropped;
      });
      await until(
        "the tunnel to be ready again",
        async () => (await two.status())["tunnelState"] === "ready",
      );
      expect(await two.status()).toMatchObject(running);
      const after = await two.write("Written after the drop");
      expect(await two.read(after)).toBe("Written after the drop");

      expect(await two.disconnect()).toMatchObject({ tunnelStopped: true });
    }),
  90_000,
);

test.skipIf(notLinux)(
  "an unknown host key and an unauthorised key are refused and save no remote or credential",
  () =>
    withHost(async (host) => {
      const unknownHost = host.client("unknown-host", { trustsHost: false });
      const unknownKey = host.client("unknown-key", { authorised: false });
      const refusals = [
        [unknownHost, "Host key verification failed", await unknownHost.mint()],
        [unknownKey, "Permission denied (publickey)", await unknownKey.mint()],
      ] as const;
      await Promise.all(
        refusals.map(async ([client, reason, minted]) => {
          const { reply, token } = await client.attempt(minted);
          expect(reply).toMatchObject({
            ok: false,
            error: { code: "UNAVAILABLE" },
          });
          expect(client.sshLog().includes(reason), reason).toBe(true);
          expect(existsSync(client.binding)).toBe(false);
          expect(existsSync(client.credentials)).toBe(false);
          expect(client.filesHolding(token)).toEqual([]);
          expect(await client.status()).toMatchObject({
            status: "not-connected",
          });
        }),
      );
    }),
  90_000,
);

test.skipIf(notLinux)(
  "a run cut off by its time limit leaves no process or key behind",
  async () => {
    const outer = openHost("forge-cut-off-");
    const fixture = "./test/assembly/remote-ssh-cut-off.fixture.ts";
    const run = await spawnCapture(
      process.execPath,
      ["test", "--timeout", "30000", fixture],
      {
        cwd: resolve(import.meta.dirname, "../.."),
        env: { ...process.env, TMPDIR: outer.dir },
        timeout: 70_000,
      },
    );
    const output = outer.scrub(`${run.stdout}${run.stderr}`);
    expect(run.status, output).toBe(1);
    expect(output).toContain("timed out after 20000ms");
    const reached = JSON.parse(
      readFileSync(join(outer.dir, "reached.json"), "utf8"),
    ) as [number, string][];
    expect(reached.length).toBeGreaterThan(3);
    for (const [pid, started] of reached) {
      expect(pid).toBeGreaterThan(1);
      expect(started).toStartWith("linux-starttime-v1:");
      outer.own(pid, started);
    }
    expect(outer.left()).toEqual([]);
    expect(
      readdirSync(outer.dir).filter((name) => name.startsWith(HOST_PREFIX)),
    ).toEqual([]);
  },
  90_000,
);

test.skipIf(notLinux)(
  "a live process with a recorded id but another start time is neither reported nor killed",
  async () => {
    const host = openHost(HOST_PREFIX);
    const stranger = spawn("sleep", ["60"], { stdio: "ignore" });
    const exit = once(stranger, "exit");
    const pid = Number(stranger.pid);
    let reported: number[];
    try {
      host.own(pid, processStartTime(pid));
      expect(host.left()).toEqual([pid]);
      host.own(pid, "linux-starttime-v1:1");
      reported = host.left();
      await host.close();
    } finally {
      stranger.kill("SIGTERM");
    }
    await exit;
    expect(reported).toEqual([]);
    expect(stranger.signalCode).toBe("SIGTERM");
  },
  30_000,
);

test.skipIf(notLinux)(
  "a process whose start time could not be read fails the cleanup by id",
  async () => {
    const host = openHost(HOST_PREFIX);
    host.own(4_242, undefined);
    await expect(host.close()).rejects.toThrow(
      "No start time was read for: 4242",
    );
    expect(existsSync(host.dir)).toBe(false);
  },
  30_000,
);
