import { subscribe } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";

subscribe("child_process", ({ process: child }) => {
  child.once("spawn", () => {
    if (
      !/^workerd(?:\.exe)?$/.test(basename(child.spawnfile)) ||
      child.spawnargs[1] !== "serve"
    )
      return;
    child.once("exit", (code, signal) => {
      if (child.killed) return;
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      appendFileSync(
        process.env.WORKERD_EXIT_FILE,
        `workerd exited with ${reason}\n`,
      );
    });
  });
});
