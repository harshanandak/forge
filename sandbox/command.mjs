import { spawnSync } from "node:child_process";

const limit = 1024 * 1024;
export const systemEnvironment = Object.freeze({
  PATH: "/usr/local/bin:/usr/bin:/bin",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_TERMINAL_PROMPT: "0",
});
export function command(executable, args, options = {}, inherited = []) {
  return spawnSync(executable, args, {
    encoding: "utf8",
    env: systemEnvironment,
    ...options,
    maxBuffer: limit,
    timeout: 30_000,
    stdio: [
      options.input === undefined ? "ignore" : "pipe",
      "pipe",
      "pipe",
      ...inherited,
    ],
  });
}
