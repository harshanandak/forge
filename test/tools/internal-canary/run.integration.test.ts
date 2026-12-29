import { afterAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import {
  owned,
  type Report,
} from "../../../tools/e2e/internal-canary/canary.ts";
import { powerShellArgs } from "../../powershell.ts";

const TIMEOUT = 30_000;
const script = join(
  import.meta.dirname,
  "../../../tools/e2e/internal-canary/canary.ts",
);
const folder = mkdtempSync(join(tmpdir(), "canary-test-"));
const home = join(folder, "someone");
const device = join(home, ".forge");
mkdirSync(device, { recursive: true });
const tarball = join(folder, "build.tgz");
writeFileSync(tarball, "not the approved build");
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function start(out: string, workDir: string, build = tarball) {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH");
  const options = {
    forge: "forge",
    tarball: build,
    "expect-sha256": "0".repeat(64),
    commit: "a".repeat(40),
    machine: "test machine",
    "work-dir": workDir,
    out,
  };
  return spawnSync(
    node,
    [
      script,
      "run",
      "--with-person",
      ...Object.entries(options).flatMap(([name, value]) => [
        `--${name}`,
        value,
      ]),
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: TIMEOUT,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
}

test(
  "a wrong SHA-256 fails before anything is installed and the result names nobody",
  () => {
    const out = join(folder, "wrong.json");
    const work = join(folder, "work");
    mkdirSync(work);
    const result = start(out, work);
    expect(result.status).toBe(1);
    const text = readFileSync(out, "utf8");
    const report = JSON.parse(text) as Report;
    expect(report.proofs[0]).toMatchObject({
      id: "approved-digest",
      status: "FAIL",
      sentence: "The tarball's SHA-256 is not the approved one.",
    });
    expect(
      report.proofs.slice(1).every(({ status }) => status === "NOT_EXECUTED"),
    ).toBe(true);
    expect(report.installedSha256).toBeNull();
    for (const personal of [
      home,
      folder,
      homedir(),
      "someone",
      userInfo().username,
      hostname(),
    ])
      expect(text).not.toContain(JSON.stringify(personal).slice(1, -1));
    expect(readdirSync(work)).toEqual([]);
  },
  TIMEOUT,
);

test(
  "a work folder inside the real device folder is refused untouched",
  () => {
    const out = join(folder, "refused.json");
    const result = start(out, device);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("real Forge device folder");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(device)).toEqual([]);
  },
  TIMEOUT,
);

test(
  "a run that cannot start or save its result names no folder",
  () => {
    const work = join(folder, "work-errors");
    mkdirSync(work);
    const missing = join(folder, "missing");
    for (const [result, reason] of [
      [start(join(folder, "a.json"), work, missing), "tarball does not exist"],
      [start(join(folder, "b.json"), missing), "ENOENT"],
      [start(join(missing, "c.json"), work), "ENOENT"],
    ] as const) {
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(reason);
      expect(result.stderr).not.toContain("canary-test-");
      expect(result.stderr).not.toContain("forge-canary-");
    }
    expect(readdirSync(work)).toEqual([]);
  },
  TIMEOUT,
);

const PAIR_TIMEOUT = 180_000;
const node = Bun.which("node")!;

test.if(process.platform === "win32")(
  "cancelling a canary wrapper stops its child even with independent streams",
  async () => {
    const wrapper = spawn(
      node,
      [
        "-e",
        `
      const child = require("node:child_process").spawn(
        process.execPath, ["-e", "setTimeout(() => {}, 20000)"],
        { stdio: "ignore", windowsHide: true },
      );
      console.log(child.pid);
    `,
      ],
      { windowsHide: true },
    );
    const stop = new AbortController();
    const ended = owned(wrapper, once(wrapper, "exit"), stop);
    try {
      const pid = Number((await once(wrapper.stdout, "data"))[0]);
      expect(pid).toBeGreaterThan(1);
      stop.abort();
      await ended;
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      stop.abort();
      await ended;
    }
  },
  TIMEOUT,
);
const commit = "a".repeat(40);
const sandbox = mkdtempSync(join(tmpdir(), "canary-pair-"));
const pairRoot = join(sandbox, "private launcher 493", "nested install");
mkdirSync(pairRoot, { recursive: true });
const fake = join(pairRoot, "fake-forge.mjs");
copyFileSync(join(import.meta.dirname, "fake-forge.mjs"), fake);
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

test(
  "helper exit before interruption leaves the second copy staged through its deadline",
  () => {
    const root = mkdtempSync(join(sandbox, "helper-first-"));
    const desk = join(root, "desk");
    const laptop = join(root, "laptop");
    const store = join(laptop, "artifact-store-1");
    mkdirSync(store, { recursive: true });
    mkdirSync(join(desk, "artifact-store-1"), { recursive: true });
    copyFileSync(fake, join(root, "fake-forge.mjs"));
    const row = { id: "large", digest: "offered", name: "large.bin" };
    writeFileSync(join(desk, "rows.json"), JSON.stringify([row]));
    mkdirSync(join(desk, "offers"));
    writeFileSync(join(desk, "offers", row.id), "");
    writeFileSync(
      join(desk, "artifact-store-1", row.id),
      Buffer.alloc(16 << 20),
    );
    writeFileSync(join(laptop, "helpers"), "1\n");
    const simulate = `
      const { EventEmitter } = require("node:events");
      let exited = false;
      require("node:child_process").spawn = () => {
        const helper = Object.assign(new EventEmitter(), { pid: 2 });
        queueMicrotask(() => {
          exited = true;
          helper.emit("exit", 0);
        });
        return helper;
      };
      require("node:timers/promises").setTimeout = async (ms) => {
        await Promise.resolve();
        if (exited && ms > 0 && Number.isFinite(ms)) process.stderr.write("deadline");
      };
      require("node:module").syncBuiltinESMExports();
      import("./fake-forge.mjs");
    `;
    const result = spawnSync(
      node,
      ["-e", simulate, "fake", "artifact", "fetch"],
      {
        cwd: root,
        env: {
          ...process.env,
          FORGE_DEVICE_ROOT: laptop,
          FAKE_FAULT: "leaves-bytes",
        },
        input: JSON.stringify(row),
        encoding: "utf8",
        timeout: TIMEOUT,
        windowsHide: true,
      },
    );
    expect(result.status, result.stderr).toBe(6);
    expect(result.stderr).toContain("deadline");
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "INTERRUPTION_TIMEOUT" },
    });
    expect(existsSync(join(laptop, "rows.json"))).toBe(false);
    const files = readdirSync(store);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\.stage-/);
    expect(readFileSync(join(store, files[0]!))).toHaveLength(8 << 20);
  },
  TIMEOUT,
);

function command(
  action: string,
  device: string,
  fault = "",
  args = {},
  base = pairRoot,
) {
  const root = join(base, device);
  const project = join(root, "someone-project");
  mkdirSync(project, { recursive: true });
  const options = {
    forge: join(base, "fake-forge.mjs"),
    project,
    machine: `${action} box`,
    commit,
  };
  const all = Object.entries({ ...options, ...args });
  const env = { ...process.env, FORGE_DEVICE_ROOT: root, FAKE_FAULT: fault };
  const clock =
    "const timeout = AbortSignal.timeout; AbortSignal.timeout = ms => timeout(ms === 300000 ? 800 : ms)";
  const preload =
    device === "timeout"
      ? ["--import", `data:text/javascript,${encodeURIComponent(clock)}`]
      : [];
  const child = spawn(
    node,
    [
      ...preload,
      script,
      action,
      ...all.flatMap(([name, value]) => [`--${name}`, value]),
    ],
    { env, windowsHide: true },
  );
  const seen = { text: "" };
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data: Buffer) => (seen.text += data.toString()));
  const state = { closed: false, inputError: undefined as Error | undefined };
  child.stdin.on("error", (error) => {
    state.inputError = error;
  });
  const ended = once(child, "close").then(([code]) => {
    state.closed = true;
    return code as number | null;
  });
  const left = () => [
    ...readdirSync(project),
    ...readdirSync(root).flatMap((name) =>
      name.startsWith("artifact-store-") ? readdirSync(join(root, name)) : [],
    ),
  ];
  return { child, seen, ended, left, root, state };
}
async function until(deadline: number, phase: string, holds: () => boolean) {
  while (performance.now() < deadline) {
    if (holds()) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${phase}`);
}
const asking = (device: string, fault = "", code = "0123456789ab") => {
  const out = join(pairRoot, `${device}.json`);
  const given = { peer: "desk", "peer-machine": "offer box", code, out };
  const started = command("pair", device, fault, given);
  const result = () => JSON.parse(readFileSync(out, "utf8")) as Report;
  return { ...started, out, result };
};

function commandLine(pid: number, timeout = TIMEOUT) {
  const windows = process.platform === "win32";
  const query = `$ErrorActionPreference = "Stop"; (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
  const shown = windows
    ? spawnSync("powershell.exe", powerShellArgs(query), {
        encoding: "utf8",
        windowsHide: true,
        timeout,
      })
    : spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
        encoding: "utf8",
        timeout,
      });
  const gone = !windows && shown.status === 1 && !shown.stderr;
  if (shown.error || (shown.status !== 0 && !gone))
    throw new Error(
      `Process ${pid} could not be read: exit=${shown.status}, signal=${shown.signal}, spawn=${(shown.error as NodeJS.ErrnoException | undefined)?.code ?? shown.error?.name ?? "none"}`,
    );
  return shown.stdout;
}
function helperRunning(
  pid: number,
  mark: string,
  timeout = TIMEOUT,
  probe = (id: number) => process.kill(id, 0),
) {
  try {
    probe(pid);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code !== "EPERM") throw error;
  }
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (stat[stat.lastIndexOf(")") + 2] === "Z") return false;
    }
    return commandLine(pid, timeout).includes(mark);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH" || code === "ENOENT") return false;
    throw error;
  }
}

const recorded = (root: string) =>
  readFileSync(join(root, "helpers"), "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const [pid, mark] = line.split(" ");
      expect(mark).toMatch(/^[0-9a-f-]{36}$/);
      return { pid: Number(pid), mark: mark! };
    });

test(
  "a helper left running is found, and another process with its number is not mistaken for it",
  async () => {
    const mark = randomUUID();
    const helper = spawn(node, ["-e", "setTimeout(() => {}, 60000)", mark], {
      stdio: "ignore",
      windowsHide: true,
    });
    const exited = once(helper, "exit");
    try {
      await once(helper, "spawn");
      expect(helperRunning(helper.pid!, mark)).toBe(true);
      expect(helperRunning(helper.pid!, randomUUID())).toBe(false);
      const denied = () => {
        throw Object.assign(new Error("Permission denied"), { code: "EPERM" });
      };
      expect(helperRunning(helper.pid!, mark, TIMEOUT, denied)).toBe(true);
      expect(helperRunning(helper.pid!, randomUUID(), TIMEOUT, denied)).toBe(
        false,
      );
      if (process.platform === "win32")
        expect(helperRunning(4, mark)).toBe(false);
    } finally {
      helper.kill("SIGKILL");
      await exited;
    }
    expect(helperRunning(helper.pid!, mark)).toBe(false);
  },
  2 * TIMEOUT,
);

test.if(process.platform === "linux")(
  "a helper awaiting reaping has exited while its parent is still running",
  async () => {
    const hold = `
      const child = require("node:child_process").spawn(process.execPath, ["-e", ""]);
      require("node:fs").writeSync(1, String(child.pid));
      require("node:fs").readSync(0, Buffer.alloc(1));
    `;
    const parent = spawn(node, ["-e", hold]);
    const closed = once(parent, "close");
    try {
      const message: unknown = (await once(parent.stdout, "data"))[0];
      const pid = Number(message);
      await until(performance.now() + TIMEOUT / 2, "zombie", () =>
        readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z "),
      );
      expect(helperRunning(parent.pid!, "readSync")).toBe(true);
      expect(helperRunning(pid, "")).toBe(false);
    } finally {
      parent.stdin.end();
      await closed;
    }
  },
  TIMEOUT,
);

type Running = ReturnType<typeof command>;
const exited = ({ child }: Running) =>
  child.exitCode !== null || child.signalCode !== null;

function remaining(deadline: number) {
  const ms = Math.floor(deadline - performance.now());
  if (ms <= 0) throw new Error("Helper check deadline expired");
  return Math.min(ms, TIMEOUT);
}

function startOffer(fault = "", base = pairRoot, device = "desk") {
  const start = performance.now();
  const finish = start + PAIR_TIMEOUT - 5000;
  const offer = command("offer", device, fault, { to: "laptop" }, base);
  return { ...offer, ready: start + 60_000, pairs: finish - 15_000, finish };
}
type Offer = ReturnType<typeof startOffer>;

async function pairingCode(offer: Offer, deadline = offer.ready) {
  await until(
    deadline,
    "offer prompt",
    () => exited(offer) || offer.seen.text.includes("press Enter"),
  );
  if (exited(offer)) {
    await until(
      Math.min(offer.pairs, performance.now() + 2000),
      "offer output",
      () => offer.state.closed,
    );
    throw new Error(
      `Offer exited before prompt (${await offer.ended}): ${offer.seen.text}`,
    );
  }
  const code = /--code ([0-9a-f]{12}) /.exec(offer.seen.text)?.[1];
  if (!code) throw new Error("Malformed offer pairing code");
  return code;
}

async function shutdown(offer: Offer, pending: Running[]) {
  const end = Math.min(offer.finish, performance.now() + 15_000);
  for (const pair of pending) if (!exited(pair)) pair.child.kill("SIGKILL");
  const prompted = offer.seen.text.includes("press Enter");
  if (!prompted) writeFileSync(join(offer.root, "cancel"), "");
  if (!exited(offer)) offer.child.stdin.end("\n");
  const closed = () =>
    offer.state.closed && pending.every((p) => p.state.closed);
  while (!closed() && performance.now() < end - 2000) await Bun.sleep(50);
  if (existsSync(join(offer.root, "put-ready"))) {
    for (const { pid, mark } of recorded(offer.root))
      if (helperRunning(pid, mark, remaining(end)))
        throw new Error("Stalled put still running");
  }
  const forced = !exited(offer);
  if (forced) offer.child.kill("SIGKILL");
  await until(end, "canary shutdown", closed);
  if (forced) throw new Error("Offer required forced shutdown");
  if (prompted && offer.state.inputError) throw offer.state.inputError;
}

async function withOffer(
  offer: Offer,
  run: (pending: Running[]) => Promise<void>,
) {
  const pending: Running[] = [];
  try {
    await run(pending);
  } catch (error) {
    try {
      await shutdown(offer, pending);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], String(error), {
        cause: cleanup,
      });
    }
    throw error;
  }
  await shutdown(offer, pending);
}

for (const fault of ["stall-put", "exit-put"]) {
  test(
    `offer cleans up after ${fault} before the prompt`,
    async () => {
      const mark = randomUUID();
      const base = join(sandbox, mark);
      mkdirSync(base);
      copyFileSync(fake, join(base, "fake-forge.mjs"));
      const offer = startOffer(fault, base);
      const stalled = fault === "stall-put";
      const failure = await withOffer(offer, async () => {
        if (stalled) {
          await until(offer.ready, "put marker", () =>
            existsSync(join(offer.root, "put-ready")),
          );
          const [put] = recorded(offer.root);
          expect(put!.mark).toBe(mark);
          expect(helperRunning(put!.pid, mark, remaining(offer.ready))).toBe(
            true,
          );
          expect(
            offer.left().some((name) => name.startsWith("forge-canary-")),
          ).toBe(true);
          await pairingCode(
            offer,
            Math.min(offer.ready, performance.now() + 100),
          );
        } else await pairingCode(offer);
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(AggregateError);
      expect((failure as Error).message).toContain(
        stalled
          ? "Timed out waiting for offer prompt"
          : "Offer exited before prompt (2)",
      );
      expect(offer.state.closed).toBe(true);
      expect(await offer.ended).toBe(2);
      expect(offer.seen.text).toContain(
        stalled ? "PUT_CANCELLED" : "PUT_FAILED",
      );
      if (stalled) {
        const helpers = recorded(offer.root);
        expect(helpers).toHaveLength(1);
        expect(helpers[0]!.mark).toBe(mark);
        expect(
          helperRunning(helpers[0]!.pid, mark, remaining(offer.finish)),
        ).toBe(false);
      }
      expect(offer.left()).toEqual([]);
    },
    PAIR_TIMEOUT,
  );
}

test(
  "a pair passes only when every copy, refusal and cleanup holds, and leaves nothing on either device",
  async () => {
    const offer = startOffer();
    await withOffer(offer, async (pending) => {
      const code = await pairingCode(offer);
      expect(offer.seen.text).toContain(
        '--peer desk --peer-machine "offer box"',
      );

      const launch = (device: string, fault = "") => {
        const pair = asking(device, fault, code);
        pending.push(pair);
        return pair;
      };
      const good = launch("laptop");
      const slow = launch("laptop-slow", "slow-start");
      const timed = launch("timeout", "waiting");
      const stopped =
        process.platform === "win32"
          ? undefined
          : launch("interrupt", "waiting");
      const expected = {
        offline: ["trust-removal", "TRANSPORT_UNREACHABLE"],
        "still-allowed": ["trust-removal", "answered OK, not AUTH_FORBIDDEN"],
        "changed-bytes": ["artifact-round-trip", "small.txt arrived changed"],
        "never-offered": ["revocation", "answered OK, not NOT_OFFERED"],
        withdrawn: ["revocation", "not first sent, then refused"],
        "leaves-bytes": ["revocation", "large.bin"],
        "other-build": ["device-status", "different build"],
        "changed-build": ["device-status", "different build"],
        cloud: ["no-cloud", "connected to a Forge server"],
      } as const;
      const bad = Object.entries(expected).map(([fault, [id, sentence]]) => ({
        fault,
        id,
        sentence,
        pair: launch(`laptop-${fault}`, fault),
      }));
      if (stopped) {
        await until(
          offer.pairs,
          "mesh untrust",
          () => stopped.seen.text.includes("mesh untrust") || exited(stopped),
        );
        stopped.child.kill("SIGINT");
      }
      await until(offer.pairs, "pair completion", () =>
        pending.every((pair) => pair.state.closed),
      );
      expect(await good.ended, good.seen.text).toBe(0);
      expect(good.seen.text).toContain("FORGE_LAUNCHER mesh untrust laptop");
      expect(good.seen.text).toContain(
        "FORGE_LAUNCHER mesh trust laptop --key KEY",
      );
      expect(await timed.ended, timed.seen.text).toBe(2);
      expect(timed.result().proofs.at(-1)).toMatchObject({
        id: "trust-removal",
        status: "NOT_EXECUTED",
      });
      if (stopped) {
        expect(await stopped.ended).toBe(2);
        expect(stopped.left()).toEqual([]);
        expect(existsSync(stopped.out)).toBe(false);
      }
      const { proofs: passed, ...report } = good.result();
      expect<unknown>(report).toEqual({
        schemaVersion: "forge.canary-check/1",
        machine: "pair box",
        peer: "offer box",
        commit,
      });
      expect(passed.map(({ id, status }) => [id, status])).toEqual([
        ["no-cloud", "PASS"],
        ["device-status", "PASS"],
        ["artifact-round-trip", "PASS"],
        ["revocation", "PASS"],
        ["trust-removal", "PASS"],
      ]);
      expect(good.left()).toEqual([]);
      const helpers = recorded(good.root);
      expect(helpers).toHaveLength(3);
      for (const { pid, mark } of helpers)
        expect(
          helperRunning(pid, mark, remaining(offer.pairs)),
          `good helper PID ${pid}`,
        ).toBe(false);

      for (const { fault, id, sentence, pair } of bad) {
        const { ended, result, seen } = pair;
        expect(await ended, `${fault}: ${seen.text}`).toBe(1);
        const failed = result().proofs.find((proof) => proof.id === id);
        expect(failed, fault).toMatchObject({
          status: "FAIL",
          sentence: expect.stringContaining(sentence) as string,
        });
        expect(JSON.stringify(result()), fault).not.toMatch(
          /someone|desk|laptop/,
        );
      }
      const exit = await slow.ended;
      expect(exit, `slow-start: ${slow.seen.text}`).toBe(2);
      expect(
        slow.result().proofs.find(({ id }) => id === "revocation"),
      ).toMatchObject({
        status: "NOT_EXECUTED",
      });
      const attempts = recorded(slow.root);
      expect(attempts).toHaveLength(2);
      for (const { pid, mark } of attempts)
        expect(
          helperRunning(pid, mark, remaining(offer.pairs)),
          `slow-start helper PID ${pid}`,
        ).toBe(false);
      expect(slow.left()).toEqual([]);
    });
    expect(await offer.ended, offer.seen.text).toBe(0);
    expect(offer.left()).toEqual([]);
    expect(readdirSync(join(offer.root, "offers"))).toEqual([]);
    expect(offer.seen.text).not.toMatch(
      /private launcher 493|nested install|fake-forge/,
    );
    expect(offer.seen.text).toContain("FORGE_LAUNCHER mesh listen");
    expect(offer.seen.text).toContain("pair --forge FORGE_LAUNCHER --project");
  },
  PAIR_TIMEOUT,
);

test(
  "a device that is not set up stops with the commands a person types and saves nothing",
  async () => {
    const cases = {
      "no-project": [
        "project init",
        "block add ./artifacts",
        "mesh key --name",
      ],
      admission_required: [
        "block admit sha256:block",
        "config grant --input -",
      ],
      grants_required: ['"effects":["files:read"]', "config grant --input -"],
      INPUT_INVALID: ["mesh key", "mesh trust laptop --key KEY", "--ssh"],
      AUTH_FORBIDDEN: [
        "mesh trust laptop --key KEY",
        "Keep mesh listen running",
      ],
      TRANSPORT_UNREACHABLE: ["mesh listen --port 4820", "mesh status desk"],
    };
    for (const [fault, words] of Object.entries(cases)) {
      const { ended, seen, out, left } = asking(`unready-${fault}`, fault);
      expect(await ended).toBe(2);
      for (const word of words) expect(seen.text).toContain(word);
      expect(seen.text).not.toMatch(
        /private launcher 493|nested install|fake-forge/,
      );
      expect(seen.text).toContain("FORGE_LAUNCHER ");
      expect(existsSync(out)).toBe(false);
      expect(left()).toEqual([]);
    }
  },
  PAIR_TIMEOUT,
);

test.if(process.platform !== "win32")(
  "stopping an offer with a signal removes its files and offers",
  async () => {
    const offer = startOffer("", pairRoot, "stopped/desk");
    await withOffer(offer, async () => {
      await until(offer.ready, "first artifact", () =>
        offer.left().some((name) => name.startsWith("art-")),
      );
      offer.child.kill("SIGINT");
      await until(offer.pairs, "interrupted offer", () => offer.state.closed);
    });
    expect(await offer.ended).toBe(2);
    expect(offer.left()).toEqual([]);
  },
  PAIR_TIMEOUT,
);

async function example(fault: string, terminal: boolean, person = true) {
  const root = mkdtempSync(join(folder, "example-"));
  mkdirSync(join(root, "home"));
  const current = {
    bin: fake,
    folder: resolve(import.meta.dirname, "../../.."),
    digest: "",
  };
  const context = {
    root,
    current,
    options: person ? { "with-person": "yes" } : {},
  };
  const out = join(root, "result.json");
  const source = `
    import { proofs, runProofs } from ${JSON.stringify(pathToFileURL(script).href)};
    import { writeFileSync } from "node:fs";
    const proof = proofs.find(([id]) => id === "external-block");
    const [answer] = await runProofs([proof], ${JSON.stringify(context)});
    writeFileSync(${JSON.stringify(out)}, JSON.stringify(answer));
  `;
  const child = Bun.spawn([node, "--input-type=module", "-e", source], {
    env: { ...process.env, FAKE_FAULT: fault },
    ...(terminal && { terminal: { data() {} } }),
  });
  expect(await child.exited).toBe(0);
  child.terminal?.close();
  return JSON.parse(readFileSync(out, "utf8")) as Report["proofs"][number];
}

test(
  "--with-person needs an actual terminal",
  async () => {
    expect((await example("", false)).status).toBe("NOT_EXECUTED");
  },
  TIMEOUT,
);

test.if(process.platform !== "win32")(
  "a declined question is not executed, and any other refusal fails",
  async () => {
    const answers = ["declined", "grant-declined", "admit-fails"].map((fault) =>
      example(fault, true),
    );
    const statuses = (await Promise.all(answers)).map(({ status }) => status);
    expect(statuses).toEqual(["NOT_EXECUTED", "NOT_EXECUTED", "FAIL"]);
  },
  TIMEOUT,
);

test.if(process.platform !== "win32")(
  "the external example needs both admissions, correct answers and removal",
  async () => {
    expect((await example("", true, false)).status).toBe("NOT_EXECUTED");
    expect(await example("", true)).toMatchObject({ status: "PASS" });
    expect(await example("still-callable", true)).toMatchObject({
      status: "FAIL",
      sentence: expect.stringContaining(
        "answered OK, not ADMISSION_REQUIRED",
      ) as string,
    });
    expect(await example("wrong", true)).toMatchObject({
      status: "FAIL",
      sentence: expect.stringContaining("wrong greeting") as string,
    });
  },
  TIMEOUT,
);

test(
  "trust removal tolerates only one unavailable status and never retries a fetch",
  () => {
    const preload = `
    import timers from "node:timers/promises";
    import { syncBuiltinESMExports } from "node:module";
    const delay = timers.setTimeout;
    timers.setTimeout = (ms, ...args) => delay(ms === 5000 ? 5 : ms, ...args);
    syncBuiltinESMExports();
  `;
    const source = `
    import assert from "node:assert/strict";
    import { pairProofs, runProofs } from ${JSON.stringify(pathToFileURL(script).href)};
    const proof = pairProofs.find(([id]) => id === "trust-removal");
    const denied = "AUTH_FORBIDDEN", down = "UNAVAILABLE";
    async function check(replies, status, sentence, fetches, abort = false) {
      const stop = new AbortController();
      const calls = [];
      const ask = async op => {
        calls.push(op);
        if (abort) setImmediate(() => stop.abort());
        return { code: replies[calls.length - 1] };
      };
      const context = { ask, stop, copiedLarge: true, code: "0123456789ab", label: file => file };
      const [result] = await runProofs([proof], context);
      assert.equal(result.status, status);
      assert.match(result.sentence, sentence);
      assert.deepEqual(calls, replies.map((_, i) => i < replies.length - fetches ? "mesh status" : "artifact fetch"));
    }
    await check([down, denied, denied], "PASS", /UNAVAILABLE/, 1);
    await check([down, down], "FAIL", /status answered UNAVAILABLE/, 0);
    await check([down, "OK", down], "FAIL", /status answered UNAVAILABLE/, 0);
    await check([denied, down], "FAIL", /fetch answered UNAVAILABLE/, 1);
    await check([down], "NOT_EXECUTED", /five minutes/, 0, true);
  `;
    const result = spawnSync(
      node,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        "--input-type=module",
        "-e",
        source,
      ],
      { encoding: "utf8", timeout: TIMEOUT },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.match(/restore trust/g)).toHaveLength(5);
  },
  TIMEOUT,
);

for (const mode of ["terminal Ctrl-C", "parent SIGINT"]) {
  test.if(process.platform !== "win32")(
    `${mode} stops at the prompt and cleans up before exit`,
    async () => {
      const base = mkdtempSync(join(folder, "stop-"));
      const work = join(base, "work");
      mkdirSync(work);
      const out = join(base, "report.json");
      const ready = join(base, "prompt");
      const later = join(base, "rollback");
      const launcher = `
      const fs = require("node:fs");
      if (process.argv[3] === "admit" && process.argv[4]?.startsWith("sha256:")) {
        if (process.env.HOLD_TERM) process.on("SIGTERM", () => {});
        setTimeout(() => process.exit(1), 20000);
        fs.writeFileSync(process.env.READY, String(process.pid));
      } else import(${JSON.stringify(pathToFileURL(fake).href)});
    `;
      const npm = `#!/usr/bin/env node
      const fs = require("node:fs");
      const root = "node_modules/@southbrick/forge";
      fs.mkdirSync(root + "/dist/bin", { recursive: true });
      fs.mkdirSync(root + "/examples/external-hello", { recursive: true });
      fs.writeFileSync(root + "/examples/external-hello/server.mjs", process.cwd());
      fs.writeFileSync(root + "/dist/bin/forge.js", ${JSON.stringify(launcher)});
    `;
      writeFileSync(join(base, "npm"), npm, { mode: 0o755 });
      writeFileSync(join(base, "git"), "#!/usr/bin/env node\n", {
        mode: 0o755,
      });
      const preload = `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const mkdir = fs.mkdirSync;
        fs.mkdirSync = (path, ...args) => {
          if (path.endsWith("/rollback")) fs.writeFileSync(process.env.LATER, "");
          return mkdir(path, ...args);
        };
        syncBuiltinESMExports();
      `;
      const args = {
        forge: fake,
        tarball,
        "previous-tarball": tarball,
        "expect-sha256": hash("sha256", readFileSync(tarball)),
        commit,
        machine: "test",
        "work-dir": work,
        out,
      };
      const flags = Object.entries(args).flatMap(([key, value]) => [
        "--" + key,
        value,
      ]);
      let output = "";
      const child = Bun.spawn(
        [
          node,
          "--import",
          `data:text/javascript,${encodeURIComponent(preload)}`,
          script,
          "run",
          "--with-person",
          ...flags,
        ],
        {
          env: {
            ...process.env,
            PATH: base + ":" + process.env.PATH,
            READY: ready,
            LATER: later,
            HOLD_TERM: mode === "parent SIGINT" ? "1" : "",
          },
          terminal: {
            data(_, bytes) {
              output += Buffer.from(bytes).toString();
            },
          },
        },
      );
      const deadline = performance.now() + 25000;
      let pid = 0;
      try {
        await until(
          deadline,
          "held prompt",
          () =>
            child.exitCode !== null ||
            (existsSync(ready) && !!readFileSync(ready, "utf8")),
        );
        expect(child.exitCode, output).toBeNull();
        pid = Number(readFileSync(ready, "utf8"));
        expect(pid).toBeGreaterThan(1);
        if (mode === "terminal Ctrl-C") child.terminal!.write("\x03");
        else process.kill(child.pid, "SIGINT");
        await until(
          deadline,
          "stopped canary",
          () => child.exitCode !== null || child.signalCode !== null,
        );
        expect(child.exitCode, output).toBe(2);
        expect(output).toContain("Stopped. No result was saved.");
        expect(() => process.kill(pid, 0)).toThrow();
        pid = 0;
        expect(existsSync(later)).toBe(false);
        expect(existsSync(out)).toBe(false);
        expect(readdirSync(work)).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        if (pid > 1) {
          try {
            process.kill(pid, "SIGKILL");
          } catch (error) {
            expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
          }
        }
        child.terminal?.close();
      }
    },
    TIMEOUT,
  );
}
