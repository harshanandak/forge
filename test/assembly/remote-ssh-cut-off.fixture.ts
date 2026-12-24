import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { closeHosts, withHost } from "./remote-ssh-host.fixture.ts";

afterEach(closeHosts);

test(
  "a host that is still busy at its time limit",
  () =>
    withHost(async (host) => {
      const steady = host.client("steady");
      const busy = host.client("busy");
      const { supervisorPid } = await steady.connect();
      host.connections();
      expect(existsSync(join(host.dir, "known-key"))).toBe(true);
      writeFileSync(
        join(dirname(host.dir), "reached.json"),
        JSON.stringify({
          sshd: host.sshd?.pid,
          serve: host.serve?.pid,
          tunnel: supervisorPid,
          sessions: [...host.sessions],
        }),
      );
      const reconnect = async (): Promise<never> => {
        for (;;) await busy.attempt().catch(() => Bun.sleep(10));
      };
      void reconnect();
      await new Promise<never>(() => undefined);
    }),
  20_000,
);
