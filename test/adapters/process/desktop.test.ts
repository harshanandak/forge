import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { ProcessHandoffPort } from "../../../src/ports/process-handoff.ts";
import { createProcessHandoff } from "../../../src/adapters/process/handoff.ts";
import { createDesktopLauncher } from "../../../src/adapters/process/index.ts";

for (const [name, event] of [
  ["handoff_uses_detached_ignored_stdio_without_ipc", "spawn"],
  ["desktop handoff: error", "error"],
  ["desktop handoff: cancel", "cancel"],
] as const) {
  test(`${name}`, async () => {
    const child = new EventEmitter();
    let unref = 0,
      launches = 0;
    Object.assign(child, { unref: () => unref++ });
    const start = ((file, args, options) => {
      launches++;
      expect([file, args]).toEqual([
        "/opener",
        ["https://forge.example/device?code=BCDF-GHJK"],
      ]);
      expect(options).toEqual({
        cwd: ".",
        env: {},
        detached: true,
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      });
      queueMicrotask(() => child.emit(event, new Error("Unavailable")));
      return child;
    }) as typeof spawn;
    const signal = new AbortController();
    if (event === "cancel") signal.abort();
    const result = createDesktopLauncher(start).launch(
      { kind: "resolved", path: "/opener" },
      ["https://forge.example/device?code=BCDF-GHJK"],
      { cwd: ".", env: {}, signal: signal.signal },
    );
    expect(unref).toBe(0);
    if (event === "spawn") await result;
    else await expect(result).rejects.toBeInstanceOf(Error);
    expect([launches, unref]).toEqual(
      event === "spawn" ? [1, 1] : event === "error" ? [1, 0] : [0, 0],
    );
  }, 30_000);
}

test.each(["real", "fake"] as const)(
  "handoff_port_contract_preserves_desktop_api: %s",
  async (kind) => {
    const refused = new Error("Handoff rejected");
    const calls: unknown[] = [];
    const delegate: ProcessHandoffPort["start"] = (
      { path },
      argv,
      { cwd, env },
    ) => {
      calls.push([path, argv, cwd, env]);
      return calls.length === 2 ? Promise.reject(refused) : Promise.resolve();
    };
    const handoff =
      kind === "fake"
        ? { start: delegate }
        : createProcessHandoff((path, argv, options) => {
            const child = new EventEmitter();
            const result = delegate({ kind: "resolved", path }, argv, options);
            void result.then(
              () => child.emit("spawn"),
              (error: unknown) => child.emit("error", error),
            );
            return Object.assign(child, { unref() {} });
          });
    const desktop = createDesktopLauncher(undefined, handoff);
    const env = Object.freeze({ PATH: "" });
    const path = resolve(process.execPath);
    const executable = desktop.resolve(path, env);
    expect(executable).toEqual({ kind: "resolved", path });
    expect(desktop.resolve("forge-no-handoff-fixture", env).kind).toBe(
      "unavailable",
    );
    if (executable.kind !== "resolved")
      throw new Error("Missing fixture executable");
    Object.freeze(executable);
    const argv = Object.freeze(["--version"]);
    const options = Object.freeze({ cwd: process.cwd(), env });
    expect(await desktop.launch(executable, argv, options)).toBeUndefined();
    await expect(desktop.launch(executable, argv, options)).rejects.toBe(
      refused,
    );
    const request = [executable.path, argv, options.cwd, env];
    expect(calls).toEqual([request, request]);
  },
  10_000,
);
