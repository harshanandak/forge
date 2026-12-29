import { expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { linuxTunnelLauncher } from "../../../src/adapters/process/report-sender-launch.ts";
import { packedConsumer } from "../../integration/packed-consumer.ts";

test("the installed CLI ships the Linux tunnel launcher outside its bundle", () => {
  const src = join(packedConsumer(), "node_modules/@southbrick/forge/dist/src");
  const cli = join(src, "assembly/cli-index.js");
  expect(lstatSync(cli).isFile()).toBe(true);
  const launcher = linuxTunnelLauncher(pathToFileURL(cli));
  expect(launcher).toBe(join(src, "adapters/process/linux-tunnel.js"));
  expect(lstatSync(launcher).isFile()).toBe(true);
}, 5000);
