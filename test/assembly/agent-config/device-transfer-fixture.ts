import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pullFromDevice } from "../../../src/assembly/agent-config/device-pull.ts";
import { writeDeviceTrust } from "../../../src/assembly/agent-config/trust-store.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { ForgeError } from "../../../src/generated/types.ts";

export const RULE = "instructions/shared/behavior.md";
export const FAKE_SECRET = `ghp_${"a1B2".repeat(9)}`;
export const manifest = (
  profile = "personal",
) => `schemaVersion: forge.agent-config/1
profile:
  name: ${profile}
  dataRule: discount
  harnesses: [claude]
  instructions: [${RULE}]
`;
export type Exchange = Parameters<typeof pullFromDevice>[0]["exchange"];
export type Pulled =
  { before: string | null; after: string; changed: boolean } | ForgeError;

export function world() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-device-transfer-")),
  );
  const saved = { ...process.env };
  const temporary = join(work, "tmp");
  const home = join(work, "home");
  mkdirSync(temporary);
  mkdirSync(home);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = temporary;
  for (const name of ["HOME", "USERPROFILE"]) process.env[name] = home;

  function device(name: string) {
    const root = join(work, name, "config");
    const deviceRoot = join(work, name, "device");
    mkdirSync(root, { recursive: true });
    mkdirSync(deviceRoot, { mode: 0o700 });
    const git = (args: readonly string[], stdin?: string) => {
      const result = spawnSync("git", args, {
        cwd: root,
        env: {
          PATH: saved.PATH,
          SystemRoot: saved.SystemRoot,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        windowsHide: true,
        encoding: "utf8",
        ...(stdin === undefined ? {} : { input: stdin }),
      });
      if (result.status !== 0)
        throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    };
    const write = (path: string, text: string) => {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    };
    const self = {
      root,
      deviceRoot,
      git,
      write,
      init: () => {
        git(["init", "-q", "-b", "main"]);
        for (const [key, value] of [
          ["user.name", name],
          ["user.email", `${name}@example.test`],
          ["commit.gpgsign", "false"],
          ["core.autocrlf", "false"],
        ])
          git(["config", key!, value!]);
      },
      commit: (text: string, path = RULE) => {
        write(path, text);
        git(["add", "-A"]);
        git(["commit", "-q", "--no-verify", "-m", "edit"]);
        return self.head();
      },
      head: () => git(["rev-parse", "HEAD"]),
      rule: () => readFileSync(join(root, RULE), "utf8"),
      refs: () => git(["for-each-ref", "--format=%(refname)", "refs/forge"]),
      bind: (profile = "personal") =>
        writeDeviceTrust(deviceRoot, {
          schemaVersion: "forge.agent-config-trust/1",
          profile,
          revision: 0,
          updatedAt: "2026-12-01T00:00:00.000Z",
        }),
      pull: (
        exchange: Exchange,
        options: { signal?: AbortSignal; timeoutMs?: number } = {},
      ): Promise<Pulled> =>
        pullFromDevice(
          {
            root,
            deviceRoot,
            device: "desk",
            exchange,
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          },
          options.signal ?? new AbortController().signal,
        ).then(
          (value) => value as Pulled,
          (error: unknown) => {
            if (error instanceof ForgeFailure) return error.error;
            throw error;
          },
        ),
    };
    self.bind();
    return self;
  }

  const desk = device("desk");
  desk.init();
  desk.write("agent-config.yaml", manifest());
  const seed = desk.commit("Be direct.\n");
  const laptop = device("laptop");
  laptop.init();

  return {
    work,
    home,
    desk,
    laptop,
    seed,
    device,
    follow: () => {
      laptop.git(["fetch", "-q", desk.root, "main"]);
      laptop.git(["reset", "-q", "--hard", "FETCH_HEAD"]);
    },
    leftovers: () => readdirSync(temporary),
    marker: () => {
      const mark = join(work, "mark");
      const script = join(work, "leave-mark");
      writeFileSync(script, `#!/bin/sh\necho "$0 $*" >> '${mark}'\n`);
      chmodSync(script, 0o755);
      return {
        script,
        ran: () => readdirSync(work).includes("mark"),
      };
    },
    [Symbol.dispose]: () => {
      for (const name of Object.keys(process.env))
        if (!(name in saved)) Reflect.deleteProperty(process.env, name);
      Object.assign(process.env, saved);
      rmSync(work, { recursive: true, force: true });
    },
  };
}
export type World = ReturnType<typeof world>;
