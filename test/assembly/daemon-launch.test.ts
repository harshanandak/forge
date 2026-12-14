import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { launchDaemon } from "../../src/assembly/daemon-launch.ts";
import {
  daemonDeviceRoot,
  daemonEndpoint,
} from "../../src/assembly/daemon-protocol.ts";

test("a relative device root reaches the daemon resolved against the caller's folder", async () => {
  const launched: { cwd: unknown; root: string | undefined }[] = [];
  const started = await launchDaemon(
    { FORGE_DEVICE_ROOT: join("relative", "device") },
    {
      start(_executable, _argv, options) {
        launched.push({
          cwd: options.cwd,
          root: options.env?.FORGE_DEVICE_ROOT,
        });
        return Promise.resolve();
      },
    },
  );
  expect(started).toBe(true);
  const root = resolve("relative", "device");
  expect(launched).toEqual([{ cwd: homedir(), root }]);
  expect(isAbsolute(root)).toBe(true);
  expect(
    daemonEndpoint(daemonDeviceRoot({ FORGE_DEVICE_ROOT: root }), "b"),
  ).toEqual(
    daemonEndpoint(
      daemonDeviceRoot({ FORGE_DEVICE_ROOT: join("relative", "device") }),
      "b",
    ),
  );
}, 30_000);
