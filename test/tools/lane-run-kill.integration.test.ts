import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";

import { laneRunFixtures } from "./lane-run-fixture.ts";

setDefaultTimeout(30_000);
const { own, killFixture, cleanupEach, cleanupAll } = laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);

for (const recorded of ["older", "current"] as const)
  test(`cleanup aimed at a live id with its ${recorded} start time ${recorded === "older" ? "spares" : "ends"} the process`, async () => {
    const child = spawn(
      process.execPath,
      ["-e", "process.stdin.pipe(process.stdout)"],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    const exited = once(child, "exit").then(() => "exited");
    child.stdin.on("error", () => {});
    const answer = () => {
      const reply = once(child.stdout, "data").then(String);
      child.stdin.write("alive");
      return Promise.race([reply, exited]);
    };
    try {
      expect(await answer()).toBe("alive");
      if (recorded === "older") own(child.pid!, "older start time");
      else own(child.pid!);
      killFixture(child.pid!);
      expect(await answer()).toBe(recorded === "older" ? "alive" : "exited");
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  });
