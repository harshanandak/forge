import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  attempt,
  createPrivateRunDirectory,
  errorCode,
  inspect,
  readPrivateText,
  replaceDurable,
  removePrivateTreeNow,
  removePrivateTextIf,
  writePrivateTextAtomic,
} from "../../adapters/fs/durable-io.ts";
import {
  createProcessHandoff,
  currentJobLimits,
  processIsGone,
  processStartTime,
} from "../../adapters/process/index.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Warning } from "../../generated/types.ts";
import { buildIdentity } from "../../version.ts";

const killOnCloseReady = "ready:killOnClose";
const log = "serve.log";
const launch = process.env.FORGE_SERVE_LAUNCH;
export const child: boolean = !!launch && /^run-[a-zA-Z0-9]{6}$/.test(launch);
const channel = (name = "reply") => join(tmpdir(), launch!, name);
const readHome = (dir: string, name: string) =>
  readPrivateText(
    dir,
    join(dir, name),
    65536,
    undefined,
    undefined,
    false,
    false,
    "allow-setgid-sticky",
  );
const read = (dir: string, name: string) =>
  attempt(() => readPrivateText(dir, join(dir, name), 65536));
const retry = (noun: string) => `Run forge ${noun} status and retry.`;
export function startupFailure(message: string): void {
  if (child) attempt(() => writePrivateTextAtomic(channel(), message));
}

export async function serveUntilStopped(
  dir: string,
  address: string,
  projects: string[],
  ready: string | undefined,
  wait: (signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const started = processStartTime(process.pid);
  if (!started)
    refuse(
      "UNAVAILABLE",
      "Cannot verify process identity. Check process permissions and retry.",
    );
  const id = randomUUID();
  const record = JSON.stringify({
    pid: process.pid,
    started,
    id,
    address,
    projects,
    since: new Date().toISOString(),
    build: buildIdentity,
    message: ready?.trim() ?? "Forge ready at " + address,
  });
  if (Buffer.byteLength(record) > 65536)
    refuse(
      "UNAVAILABLE",
      "Too many projects for serve.log. Use a smaller home.",
    );
  writePrivateTextAtomic(join(dir, log), record);
  process.once("exit", () => {
    attempt(() => removePrivateTextIf(join(dir, log), record));
    attempt(() => removePrivateTextIf(join(dir, "serve.stop"), id));
  });
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (attempt(() => readHome(dir, "serve.stop")) === id) controller.abort();
  }, 250);
  try {
    if (child) {
      const killOnClose =
        process.platform === "win32" &&
        attempt(currentJobLimits)?.killOnClose !== false;
      writePrivateTextAtomic(
        channel(),
        killOnClose ? killOnCloseReady : "ready",
      );
      for (
        let i = 0;
        read(join(tmpdir(), launch!), "accepted") !== "accepted";
        i++
      ) {
        if (i === 100) return;
        await delay(50);
      }
      replaceDurable(channel("accepted"), channel("confirmed"));
    }
    await wait(
      signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    );
  } finally {
    clearInterval(timer);
  }
}

function current(dir: string, stop = false, noun = "serve") {
  let raw: string;
  try {
    raw = readHome(dir, log);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    refuse(
      "UNAVAILABLE",
      "Cannot read serve.log. Check Home and file permissions.",
    );
  }
  const info = attempt((): unknown => JSON.parse(raw)) as
    | {
        pid: number;
        started: string;
        id: string;
        address: string;
        projects: string[];
        since: string;
        build: typeof buildIdentity;
      }
    | undefined;
  if (
    !info ||
    !Number.isSafeInteger(info.pid) ||
    info.pid < 2 ||
    typeof info.started !== "string" ||
    typeof info.id !== "string"
  )
    refuse("UNAVAILABLE", "Invalid serve.log. Check the Home record.");
  const actual = processStartTime(info.pid);
  if (actual === info.started) return info;
  if (stop && (actual || !processIsGone(info.pid, info.started)))
    refuse(
      "UNAVAILABLE",
      `Server identity changed. Check forge ${noun} status before retrying.`,
    );
}

export async function control(
  dir: string,
  stop: boolean,
  noun = "serve",
): Promise<object> {
  const info = current(dir, stop, noun);
  if (!info) return { running: false, message: "Home is not running." };
  const { pid, started, id, address, projects, since, build } = info;
  if (!stop) return { running: true, address, projects, since, build };
  writePrivateTextAtomic(join(dir, "serve.stop"), id);
  for (let i = 0; i < 300; i++) {
    if (processIsGone(pid, started))
      return { running: false, message: "Home stopped." };
    await delay(100);
  }
  refuse("UNAVAILABLE", "Still waiting for shutdown. " + retry(noun));
}

export async function background(
  dir: string,
  input: Record<string, unknown>,
  words: readonly [string, ...string[]],
  warnings: Warning[],
): Promise<object> {
  const [noun] = words;
  if (current(dir))
    refuse(
      "UNAVAILABLE",
      `Home is already running. Run forge ${noun} stop first.`,
    );
  const folder = createPrivateRunDirectory(tmpdir());
  try {
    let pid = 0;
    await createProcessHandoff().start(
      { kind: "resolved", path: process.execPath },
      [process.argv[1]!, ...words, "--input", JSON.stringify(input)],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          FORGE_SERVE_LAUNCH: folder.slice(-10),
        },
        onStarted: (value) => {
          pid = value;
        },
      },
    );
    const started = processStartTime(pid);
    for (let i = 0; i < 450; i++) {
      const reply = read(folder, "reply");
      if (reply === "ready" || reply === killOnCloseReady) {
        const info = current(dir);
        if (info?.pid === pid && info.started === started) {
          const accepted = join(folder, "accepted");
          const confirmed = join(folder, "confirmed");
          writePrivateTextAtomic(accepted, "accepted");
          for (let n = 0; !attempt(() => inspect(confirmed)); n++) {
            if (n === 100) {
              try {
                replaceDurable(accepted, join(folder, "cancelled"));
              } catch (error) {
                if (errorCode(error) !== "ENOENT") throw error;
                if (inspect(confirmed)) break;
              }
              refuse(
                "UNAVAILABLE",
                "Startup confirmation failed. " + retry(noun),
              );
            }
            await delay(50);
          }
          if (reply === killOnCloseReady)
            warnings.push({
              code: "UNAVAILABLE",
              message:
                "This Home may stop when this session ends. Start it from a local Windows terminal to keep it running after SSH logout.",
            });
          return {
            address: info.address,
            log,
            stop: `forge ${noun} stop --data-dir <same folder>`,
          };
        }
        break;
      }
      if (reply) refuse("UNAVAILABLE", reply);
      if (started && processIsGone(pid, started)) break;
      await delay(100);
    }
    refuse("UNAVAILABLE", "Home did not start. " + retry(noun));
  } finally {
    removePrivateTreeNow(folder);
  }
}
