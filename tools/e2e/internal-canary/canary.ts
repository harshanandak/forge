import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, hash, randomBytes } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { text as readAll } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";

type Status = "PASS" | "FAIL" | "NOT_EXECUTED";
type Result = { id: string; status: Status; sentence: string; ms: number };
export type Report = {
  schemaVersion: "forge.canary-check/1";
  machine: string;
  peer?: string;
  commit: string;
  tarballSha256?: string;
  installedSha256?: string | null;
  proofs: Result[];
};
type Proof<C> = readonly [string, string, (context: C) => Promise<string>];
type Build = { folder: string; bin: string; digest: string };
type Options = Record<string, string | undefined>;
type Context = {
  root: string;
  digest: string;
  options: Options;
  current?: Build;
  previous?: Build | undefined;
};

function must(holds: boolean, sentence: string): asserts holds {
  if (!holds) throw new Error(sentence, { cause: "FAIL" });
}
function skip(sentence: string): never {
  throw new Error(sentence, { cause: "NOT_EXECUTED" });
}
const sha256 = (data: string | Buffer) => hash("sha256", data);
const field = (value: unknown, key: string) =>
  (Object(value) as Record<string, unknown>)[key];
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
const REPLACED = /^(?:GIT_|FORGE_(?!AGENT$|HARNESS$|SESSION$))/i;
async function killTree(pid: number, stillCopying: () => boolean) {
  const run = promisify(execFile);
  try {
    if (process.platform === "win32")
      await run("taskkill", ["/pid", String(pid), "/t", "/f"]);
    else {
      const children = await run("pgrep", ["-P", String(pid)]).catch(
        (error: unknown) => {
          if (field(error, "code") === 1) return { stdout: "" };
          throw error;
        },
      );
      const ids = children.stdout.match(/^[1-9]\d*$/gm) ?? [];
      if (!stillCopying()) return false;
      process.kill(pid, "SIGKILL");
      for (const id of ids) process.kill(Number(id), "SIGKILL");
    }
    return true;
  } catch {
    return false;
  }
}
type Own = {
  env: NodeJS.ProcessEnv;
  input?: string;
  interrupt?: (pid: number) => boolean;
  signal?: AbortSignal;
};
type Start = [
  cwd: string,
  name: string,
  args: string[],
  who?: string | Own,
  terminal?: boolean,
];
const activeRun = new AsyncLocalStorage<AbortController>();
export async function owned<T>(
  child: ChildProcess,
  result: Promise<T>,
  stop?: AbortController,
) {
  if (!stop) return result;
  const live = () => child.exitCode === null && child.signalCode === null;
  const finish = async () => {
    if (live() && child.pid) {
      const exited = once(child, "exit").catch(() => undefined);
      const killed =
        process.platform === "win32" && (await killTree(child.pid, live));
      if (!killed && live()) child.kill();
      await Promise.race([exited, delay(1000, undefined, { ref: false })]);
      if (live()) {
        child.kill("SIGKILL");
        await Promise.race([exited, delay(1000, undefined, { ref: false })]);
      }
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  let pending: Promise<void> | undefined;
  const cancel = () => {
    pending = finish();
  };
  stop.signal.addEventListener("abort", cancel, { once: true });
  if (stop.signal.aborted) cancel();
  try {
    return await result;
  } finally {
    stop.signal.removeEventListener("abort", cancel);
    await pending;
  }
}
async function start(...[cwd, name, args, who = "", terminal]: Start) {
  const stop = activeRun.getStore();
  stop?.signal.throwIfAborted();
  const script = /\.[cm]?js$/i.test(name);
  const shim = process.platform === "win32" && !script && name !== "git";
  must(!shim || !/[&|<>^%"!]/.test(name), "cmd.exe can't take that path.");
  const file = script ? process.execPath : shim ? "cmd.exe" : name;
  const before = script ? [name] : shim ? ["/d", "/c", name] : [];
  const HOME = join(cwd, "../home");
  const own = { HOME, USERPROFILE: HOME, FORGE_DAEMON: "0" };
  const npm_config_cache = join(cwd, "../npm-cache");
  const FORGE_DEVICE_ROOT = `${cwd}-device`;
  const kept = Object.entries(process.env).filter(([k]) => !REPLACED.test(k));
  const env = { ...Object.fromEntries(kept), ...own, npm_config_cache };
  Object.assign(env, { FORGE_DEVICE_ROOT }, who && { FORGE_SESSION: who });
  if (args[0] === "greeter") Object.assign(env, { GREETER_REGION: "eu" });
  if (terminal) {
    const child = spawn(file, [...before, ...args], {
      cwd,
      env,
      stdio: ["inherit", "pipe", "inherit"],
    });
    const [stdout] = await owned(
      child,
      Promise.all([
        readAll(child.stdout),
        once(child, "exit").then(([code, signal]) => {
          if (signal === "SIGINT" || code === 130) stop?.abort();
        }),
      ]),
      stop,
    );
    const ok = child.exitCode === 0;
    return { ok, reply: parse(stdout), interrupted: false };
  }
  const options = {
    cwd,
    env,
    windowsHide: true,
    timeout: 300_000,
    signal: typeof who === "string" ? undefined : who.signal,
  };
  const real = typeof who === "string" ? undefined : who;
  if (real) options.env = real.env as typeof env;
  const running = promisify(execFile)(file, [...before, ...args], options);
  const { child } = running;
  child.stdin?.on("error", () => undefined).end(real?.input);
  const interrupt = real?.interrupt;
  let killed: Promise<boolean> | undefined;
  const { pid } = child;
  const copying = () =>
    child.exitCode === null &&
    child.signalCode === null &&
    !!pid &&
    !!interrupt?.(pid);
  const watch =
    interrupt &&
    setInterval(() => {
      if (!pid || !copying()) return;
      clearInterval(watch);
      killed = killTree(pid, copying);
    }, 25);
  const result = await owned(child, running, stop).then(
    ({ stdout }) => ({ ok: true, reply: parse(stdout) }),
    (error) => ({ ok: false, reply: parse(String(field(error, "stdout"))) }),
  );
  clearInterval(watch);
  const stopped =
    process.platform === "win32" || child.signalCode === "SIGKILL";
  return { ...result, interrupted: !!(await killed) && stopped };
}
async function builtFrom(cwd: string, launcher: string, own?: Own) {
  const { reply } = await start(cwd, launcher, ["--version", "--json"], own);
  const commit = field(reply, "commit");
  if (typeof commit !== "string") return undefined;
  return field(reply, "dirty") === false ? commit : `${commit} with changes`;
}
async function install(cwd: string, tarball: string): Promise<Build> {
  fs.mkdirSync(cwd);
  fs.writeFileSync(join(cwd, "package.json"), '{"private":true}');
  fs.copyFileSync(tarball, join(cwd, "forge.tgz"));
  const flags = ["--ignore-scripts", "--no-audit", "--no-fund"];
  const npm = await start(cwd, "npm", ["install", "./forge.tgz", ...flags]);
  must(npm.ok, "npm could not install the tarball.");
  const folder = join(cwd, "node_modules/@southbrick/forge");
  const lines = fs
    .readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((path) => fs.statSync(join(folder, path)).isFile())
    .map((path) => path.split(sep).join("/"))
    .sort((a, b) => (a < b ? -1 : 1))
    .map((path) => `${path}\0${sha256(fs.readFileSync(join(folder, path)))}\n`);
  const bin = join(folder, "dist/bin/forge.js");
  return { folder, bin, digest: sha256(lines.join("")) };
}
const installed = (context: Context) =>
  context.current ?? skip("The approved build could not be installed.");
const RECORD = "Written by the canary";
function workspace(root: string, name: string) {
  const cwd = join(root, name);
  fs.mkdirSync(cwd);
  type Call = [string, string, object, string?, string?];
  const forge = async (...[bin, op, input, want = "OK", who]: Call) => {
    const args = [...op.split(" "), "--input", JSON.stringify(input)];
    const { ok, reply } = await start(cwd, bin, args, who);
    const error = String(field(field(reply, "error"), "code"));
    const refusal = /^[A-Z_]{1,60}$/.test(error) ? error : "NO_CLEAR_ANSWER";
    const code = ok && field(reply, "ok") === true ? "OK" : refusal;
    const wanted = want === "ANY" || code === want;
    must(wanted, `forge ${op} answered ${code}, not ${want}.`);
    return { code, result: field(reply, "result") };
  };
  const tracker = async (bin: string) => {
    const manifest = '{"name":"canary","scripts":{"test":"node --version"}}';
    fs.writeFileSync(join(cwd, "package.json"), manifest);
    fs.writeFileSync(join(cwd, "package-lock.json"), '{"lockfileVersion":3}');
    await start(cwd, "git", ["init", "-q"]);
    await forge(bin, "template import", { template: "delivery" });
    const issue = await forge(bin, "issue create", { title: RECORD });
    return { id: field(issue.result, "id") };
  };
  return { cwd, forge, tracker };
}

async function approvedDigest(context: Context) {
  const { root, digest, options } = context;
  const previousTarball = options["previous-tarball"];
  const approved = digest === options["expect-sha256"]?.toLowerCase();
  must(approved, "The tarball's SHA-256 is not the approved one.");
  const [current, previous] = await Promise.allSettled([
    install(join(root, "current"), join(root, "approved.tgz")),
    previousTarball ? install(join(root, "previous"), previousTarball) : null,
  ]);
  if (current.status === "rejected") throw current.reason;
  const commit = await builtFrom(join(root, "current"), current.value.bin);
  must(commit === options.commit, "The tarball is not from that commit.");
  context.current = current.value;
  context.previous = field(previous, "value") as Build | undefined;
  return "The approved tarball, built from the given commit, installs.";
}

async function updateIdentity(context: Context) {
  installed(context);
  const { root, options } = context;
  const commit = await builtFrom(join(root, "home"), options.forge!);
  if (commit === undefined)
    skip("The live launcher does not say which commit it was built from.");
  must(commit === options.commit, "The live launcher is a different build.");
  return "The live launcher reports the approved commit.";
}

async function leaseContention(context: Context) {
  const { bin } = installed(context);
  const { forge, tracker } = workspace(context.root, "lease");
  const issue = await tracker(bin);
  const as = (session: string, op: string, want = "OK") =>
    forge(bin, op, issue, want, session);
  for (const round of [1, 2, 3]) {
    const sessions = [1, 2, 3, 4, 5, 6].map((n) => `canary-${round}-${n}`);
    const claims = await Promise.all(
      sessions.map((session) => as(session, "issue claim", "ANY")),
    );
    const codes = claims.map(({ code }) => code);
    const got = codes.toSorted().join();
    const fair = got === `${"LEASE_HELD,".repeat(5)}OK`;
    must(fair, `Round ${round}: the six sessions got ${got}.`);
    const winner = sessions[codes.indexOf("OK")]!;
    const loser = sessions[codes.indexOf("LEASE_HELD")]!;
    await as(winner, "issue release");
    await as(loser, "issue claim");
    await as(loser, "issue release");
  }
  return "In 3 rounds one of 6 sessions won, 5 were refused, and another claimed after release.";
}

async function externalBlock(context: Context) {
  const { bin, folder } = installed(context);
  const { cwd, forge } = workspace(context.root, "block");
  const path = "./external-hello";
  const block = join(cwd, path);
  fs.cpSync(join(folder, "examples/external-hello"), block, {
    recursive: true,
  });
  const greet = (want: string) =>
    forge(bin, "greeter hello", { name: "Ada" }, want);
  const added = await forge(bin, "block add", { path });
  must(
    field(added.result, "blockId") === "org.example/greeter",
    "The example has the wrong publisher.",
  );
  const remove = async () => {
    await forge(bin, "block remove", { name: "greeter" });
    await greet("UNKNOWN_COMMAND");
  };
  await greet("ADMISSION_REQUIRED");
  const first = field(added.result, "digest");
  await forge(bin, "block admit", { digest: first }, "APPROVAL_REQUIRED");
  await greet("ADMISSION_REQUIRED");
  if (
    !context.options["with-person"] ||
    !process.stdin.isTTY ||
    !process.stderr.isTTY
  ) {
    await remove();
    skip("Run with --with-person in a terminal to approve the example.");
  }
  const confirm = async (args: string[]) => {
    const { ok, reply } = await start(cwd, bin, args, "", true);
    if (field(field(reply, "error"), "code") === "APPROVAL_REQUIRED") {
      await remove();
      skip("Forge did not get a person's approval for the example.");
    }
    must(ok, "Forge did not confirm the change.");
  };
  const check = async (digest: unknown) => {
    must(
      typeof digest === "string" && /^sha256:[a-f0-9]{64}$/.test(digest),
      "The example has no valid digest.",
    );
    await confirm(["block", "admit", digest]);
    await confirm([
      "config",
      "grant",
      digest,
      "--effects",
      '["external:process","environment:read"]',
    ]);
    const { result } = await greet("OK");
    const correct =
      field(result, "message") === "Hello, Ada!" &&
      field(result, "region") === "eu";
    must(correct, "The example gave the wrong greeting or region.");
  };
  console.log(
    "Review the packaged greeter. Answer Forge's prompts to admit it and grant its effects.",
  );
  await check(first);
  fs.appendFileSync(join(block, "server.mjs"), "\n");
  await greet("ADMISSION_REQUIRED");
  const changed = await forge(bin, "block check", { path });
  const next = field(changed.result, "digest");
  must(next !== first, "The changed example kept its old digest.");
  console.log(
    "I added a newline to server.mjs. Review the new digest and answer Forge's prompts again.",
  );
  await check(next);
  await remove();
  return "The example answered correctly, needed fresh approval after a change and disappeared after removal.";
}

async function rollback(context: Context) {
  const { bin, digest } = installed(context);
  const { options, previous: old } = context;
  if (!options["previous-tarball"]) skip("No previous build was given.");
  must(old !== undefined, "The previous build could not be installed.");
  if (old.digest === digest) skip("Both builds given are the same.");
  const { cwd, forge, tracker } = workspace(context.root, "rollback");
  const issue = await tracker(old.bin);
  await forge(old.bin, "issue claim", issue, "OK", "canary");
  const comment = { ...issue, body: RECORD };
  await forge(old.bin, "issue comment", comment, "OK", "canary");
  await forge(old.bin, "memory add", { text: RECORD, level: "project" });
  const read = async (reader: string) => {
    for (const op of ["issue show", "issue comments", "memory list"]) {
      const input = op.startsWith("issue") ? issue : {};
      const { result } = await forge(reader, op, input);
      const found = JSON.stringify(result).includes(RECORD);
      must(found, `forge ${op} lost a record.`);
    }
  };
  const stores = [join(cwd, ".forge"), `${cwd}-device`].flatMap((folder) =>
    fs.globSync("*.sqlite", { cwd: folder }).map((name) => join(folder, name)),
  );
  const backup = (at: number) => join(context.root, `backup-${at}`);
  stores.forEach((store, at) => fs.copyFileSync(store, backup(at)));
  await read(bin);
  await forge(bin, "issue create", { title: "Written by the new build" });
  const alone = read(old.bin).then(() => "can");
  const direct = await alone.catch(() => "can't");
  stores.forEach((store, at) => {
    for (const end of ["", "-journal", "-wal", "-shm"])
      fs.rmSync(store + end, { force: true });
    fs.copyFileSync(backup(at), store);
  });
  await read(old.bin);
  return `The previous build read every record from the backup. Without the backup it ${direct} read the store.`;
}

export const proofs: readonly Proof<Context>[] = [
  ["approved-digest", "The approved tarball installs.", approvedDigest],
  ["update-identity", "The live Forge is the approved build.", updateIdentity],
  ["lease-contention", "Only one session can hold a claim.", leaseContention],
  ["external-block", "Outside blocks need a person's approval.", externalBlock],
  ["rollback", "Going back a build loses no records.", rollback],
];
const TURN_MS = 10_000;
const LABEL = /^[\w. -]{1,40}$/;
const SIZES = { "binary.bin": 100_000, "large.bin": 2 ** 24 };
const FILES = ["small.txt", "binary.bin", "large.bin"];
const turn = (signal: AbortSignal) =>
  delay(TURN_MS, undefined, { signal }).catch(() => undefined);
function content(code: string, file: string) {
  const outputLength = field(SIZES, file) as number | undefined;
  const text = `Forge canary test ${file} ${code}\n`;
  if (!outputLength) return Buffer.from(text);
  return createHash("shake256", { outputLength }).update(text).digest();
}
async function openDevice(options: Options, code: string) {
  const {
    commit = "",
    project = ".",
    machine = "",
    forge: launcher = "",
  } = options;
  must(LABEL.test(machine), "Give a short --machine label.");
  must(!!launcher && fs.existsSync(project), "Give --forge and --project.");
  const name = /[\\/]/.test(launcher) ? resolve(launcher) : launcher;
  const forge = "FORGE_LAUNCHER";
  const cwd = fs.realpathSync.native(project);
  const env = { ...process.env, FORGE_DAEMON: "0", FORGE_CWD: "" };
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => stop.abort());
  const label = (file: string) => `forge-canary-${code}-${file}`;
  const ask = async (
    op: string,
    input: object,
    want = "OK",
    signal?: AbortSignal,
  ) => {
    const go = !stop.signal.aborted || /list|delete/.test(op);
    must(go, "Stopped before it finished.");
    const args = [...op.split(" "), "--input", "-"];
    const own = {
      env,
      input: JSON.stringify(input),
      ...(signal && { signal }),
    };
    const { ok, reply } = await start(cwd, name, args, own);
    const error = field(reply, "error");
    const [known] = /^[A-Z_]{1,60}$/.exec(String(field(error, "code"))) ?? [];
    const closed = /does not offer this/.test(String(field(error, "message")));
    const refusal = closed ? "NOT_OFFERED" : (known ?? "NO_CLEAR_ANSWER");
    const code = ok ? "OK" : refusal;
    const wanted = want === "ANY" || code === want;
    must(wanted, `forge ${op} answered ${code}, not ${want}.`);
    return { code, result: field(reply, "result") };
  };
  const kept = async () => {
    const { result } = await ask("artifact list", { limit: 1000 });
    const all = field(result, "artifacts") as { id: string; name: string }[];
    return all.filter((artifact) => artifact.name.startsWith(label("")));
  };
  const clear = async () => {
    for (const file of fs.readdirSync(cwd))
      if (file.startsWith(label(""))) fs.rmSync(join(cwd, file));
    for (const { id } of await kept()) await ask("artifact delete", { id });
  };
  const built = await builtFrom(cwd, name, { env });
  must(built === commit, "The Forge given is not the approved --commit.");
  const { result: status } = await ask("project status", {});
  const { result: found } = await ask("block reconcile", {}, "ANY");
  const { code: named, result: key } = await ask("mesh key", {}, "ANY");
  const blocks = (field(found, "blocks") ?? []) as Record<string, unknown>[];
  const block = blocks.find((each) => each.blockId === "southbrick/artifacts");
  const { digest, missingEffects: effects, status: state } = block ?? {};
  const trust = String(field(key, "trustCommand")).replace(/^forge/, forge);
  const grant = `echo '${JSON.stringify({ digest, effects })}' | ${forge} config grant --input -`;
  const steps: Record<string, string> = {
    setup: `Something is missing here. Both devices need the same project, the artifacts block and a name. Copy blocks/artifacts of the approved commit into the project, then type what you have not done yet:\n  ${forge} project init\n  ${forge} block add ./artifacts\n  ${forge} mesh key --name NAME\nRun project init on one device only and copy its .forge/project.json to the other.`,
    admission_required: `A person must approve the artifacts block here. Type:\n  ${forge} block admit ${String(digest)}\n  ${grant}`,
    grants_required: `A person must allow what the artifacts block does here. Type:\n  ${grant}`,
    INPUT_INVALID: `This device does not trust the other one. On the other device, type:\n  ${forge} mesh key\n  ${trust}\nThen type here the trustCommand it prints. The device that asks adds the way to reach the other, such as:\n  --ssh USER@HOST --port 4820`,
    AUTH_FORBIDDEN: `The other device does not trust this one. On the other device, type:\n  ${trust}\nKeep mesh listen running.`,
    TRANSPORT_UNREACHABLE: `The other device can't be reached. On the other device, type, with the port saved here:\n  ${forge} mesh listen --port 4820\nIf it already listens, see why here:\n  ${forge} mesh status ${options.peer}`,
  };
  const manifest = field(field(status, "initialized"), "manifest");
  const ready = !!block && manifest === true && named === "OK";
  must(ready, steps.setup!);
  must(state === "ready", steps[String(state)] ?? "The block is not ready.");
  const self = String(field(key, "name"));
  const own = { code, commit, cwd, env, forge, name, machine, self, stop };
  return { ...own, label, ask, kept, clear, steps, trust };
}
type Device = Awaited<ReturnType<typeof openDevice>>;
async function cloudOff({ ask }: Device) {
  const storage = field((await ask("project status", {})).result, "storage");
  const local = field(storage, "mode") !== "cloud" && !field(storage, "remote");
  must(local, "This project is connected to a Forge server.");
  return "This project has no Forge server and no saved login. Network traffic and other projects were not looked at.";
}
async function offer(options: Options) {
  must(!!options.to, "Give --to, the other device's name.");
  const device = await openDevice(options, randomBytes(6).toString("hex"));
  const { ask, clear, code, cwd, forge, label, self, steps, stop } = device;
  const { signal } = stop;
  await cloudOff(device);
  const share = async (id: unknown, repeating = false) => {
    const input = { id, to: [options.to], from: self };
    const { code: got } = await ask("artifact offer", input, "ANY");
    if (repeating && got === "INPUT_INVALID") return;
    must(got === "OK", steps[got] ?? `forge artifact offer answered ${got}.`);
  };
  try {
    let id: unknown;
    for (const file of ["never-offered.txt", ...FILES, "withdrawn.txt"]) {
      fs.writeFileSync(join(cwd, label(file)), content(code, file));
      const { result } = await ask("artifact put", { path: label(file) });
      fs.rmSync(join(cwd, label(file)));
      id = field(field(result, "artifact"), "id");
      if (file !== "never-offered.txt") await share(id);
    }
    const text = `Replace FORGE_LAUNCHER with the Forge command on each device. Keep this running here in another terminal:\n  ${forge} mesh listen --port 4820\nOn the other device, in its project folder, type this with your own LABEL and RESULT.json:\n  node canary.ts pair --forge ${forge} --project . --peer ${self} --peer-machine "${device.machine}" --commit ${device.commit} --code ${code} --machine LABEL --out RESULT.json\nWhen it is done, press Enter here to remove the test files.`;
    console.log(text);
    process.stdin.once("data", () => stop.abort());
    setTimeout(() => stop.abort(), 360 * TURN_MS).unref();
    for (let on = false; await turn(signal), !signal.aborted; on = !on)
      await (on ? share(id, true) : ask("artifact withdraw", { id }));
  } finally {
    process.stdin.destroy();
    await clear();
  }
  console.log("The test files and offers are gone.");
}
type Asking = Device & { peer: string; copiedLarge?: boolean };
const wish = ({ code, label, peer }: Asking, file: string) => ({
  digest: `sha256:${sha256(content(code, file))}`,
  device: encodeURIComponent(peer).replaceAll("%", "+"),
  name: label(file),
});
const deviceRoot = () =>
  process.env.FORGE_DEVICE_ROOT || join(homedir(), ".forge");
function watchCopy(bytes: Buffer) {
  const cwd = deviceRoot();
  const stages = (pid: string) =>
    fs.globSync(`artifact-store-*/.stage-${pid}-*`, { cwd });
  const previous = new Set(stages("*"));
  return (pid: number) => {
    try {
      return stages(String(pid)).some((path) => {
        if (previous.has(path)) return false;
        const file = join(cwd, path);
        const info = fs.lstatSync(file);
        if (!info.isFile() || info.size < 64 || info.size >= bytes.length)
          return false;
        const partial = fs.readFileSync(file);
        return (
          partial.length >= 64 &&
          partial.length < bytes.length &&
          partial.equals(bytes.subarray(0, partial.length))
        );
      });
    } catch {
      return false;
    }
  };
}
function stored(bytes: Buffer) {
  const root = deviceRoot();
  return fs
    .globSync("artifact-store-*/{*,.*}", { cwd: root })
    .map((path) => fs.readFileSync(join(root, path)).subarray(0, 64))
    .filter((first) => first.equals(bytes.subarray(0, 64))).length;
}
async function copy(asking: Asking, file: string) {
  const { result } = await asking.ask("artifact fetch", wish(asking, file));
  await verifyCopy(asking, file, result);
}
async function verifyCopy(asking: Asking, file: string, result: unknown) {
  const { ask, code, cwd, label } = asking;
  const bytes = content(code, file);
  must(field(result, "created") === true, "The file was here already.");
  const id = field(field(result, "artifact"), "id");
  await ask("artifact get", { id, output: label("copy") });
  const same = fs.readFileSync(join(cwd, label("copy"))).equals(bytes);
  fs.rmSync(join(cwd, label("copy")));
  must(same && stored(bytes) === 1, `${file} arrived changed or twice.`);
  await ask("artifact delete", { id });
  must(stored(bytes) === 0, `Bytes of ${file} were left behind.`);
}
async function deviceStatus({ ask, commit, peer }: Asking) {
  const { result } = await ask("mesh status", { name: peer });
  const forge = field(result, "forge");
  const same = field(forge, "commit") === commit;
  const clean = field(forge, "modified") === false;
  must(same && clean, "The other device runs a different build.");
  return "The other device answered directly and runs the approved commit.";
}
async function roundTrip(asking: Asking) {
  for (const file of FILES) await copy(asking, file);
  asking.copiedLarge = true;
  return "A small text file, a binary file and one of exactly 16777216 bytes arrived unchanged.";
}
async function revocation(asking: Asking) {
  const { ask, clear, cwd, env, kept, name } = asking;
  if (!asking.copiedLarge) skip("The 16 MiB file did not arrive before.");
  const fetch = (file: string, want: string) =>
    ask("artifact fetch", wish(asking, file), want);
  await fetch("never-offered.txt", "NOT_OFFERED");
  for (const want of ["OK", "NOT_OFFERED"])
    for (let tries = 1, got = ""; got !== want; tries++) {
      must(tries < 100, "The withdrawn file was not first sent, then refused.");
      got = (await fetch("withdrawn.txt", "ANY")).code;
      const known = got === "OK" || got === "NOT_OFFERED";
      must(known, `forge artifact fetch answered ${got}.`);
      await clear();
    }
  await copy(asking, "small.txt");
  const input = JSON.stringify(wish(asking, "large.bin"));
  const own = {
    env,
    input,
    interrupt: watchCopy(content(asking.code, "large.bin")),
  };
  const args = ["artifact", "fetch", "--input", "-"];
  const { ok, reply, interrupted } = await start(cwd, name, args, own);
  if (ok) {
    await verifyCopy(asking, "large.bin", field(reply, "result"));
    skip("Refusals work, but no partial copy was observed and stopped.");
  }
  must(!reply, "The large copy failed before it could be stopped.");
  must(!(await kept()).length, "A stopped copy is in the list.");
  await copy(asking, "large.bin");
  if (!interrupted)
    skip("The interruption of a partial copy could not be confirmed.");
  return "A file never offered and a withdrawn one were refused. A 16 MiB copy stopped during staging left nothing after the next copy.";
}
async function trustRemoval(asking: Asking) {
  const { ask, copiedLarge, forge, self, peer, stop, trust } = asking;
  if (!copiedLarge || stop.signal.aborted) skip("No completed copy to check.");
  const timeout = AbortSignal.timeout(300_000);
  const signal = AbortSignal.any([stop.signal, timeout]);
  console.log(
    `On the answering device, keep mesh listen and offer running. In another terminal, type and confirm:\n  ${forge} mesh untrust ${self}\nI will check for up to five minutes.`,
  );
  let unavailable = false;
  try {
    while (!signal.aborted) {
      const { code } = await ask("mesh status", { name: peer }, "ANY", signal);
      if (signal.aborted) break;
      if (code === "AUTH_FORBIDDEN") {
        const fetch = await ask(
          "artifact fetch",
          wish(asking, "small.txt"),
          "ANY",
          signal,
        );
        if (signal.aborted) break;
        must(
          fetch.code === "AUTH_FORBIDDEN",
          `forge artifact fetch answered ${fetch.code}, not AUTH_FORBIDDEN.`,
        );
        const note = unavailable
          ? " One UNAVAILABLE status reply was tolerated."
          : "";
        return (
          "The running listener refused status and the offered file after trust was removed." +
          note
        );
      }
      must(
        code === "OK" || (code === "UNAVAILABLE" && !unavailable),
        `forge mesh status answered ${code}. That does not prove removal.`,
      );
      if (code === "UNAVAILABLE") unavailable = true;
      await delay(5000, undefined, { signal }).catch(() => undefined);
    }
    return skip("Trust removal was not seen within five minutes.");
  } finally {
    console.log(
      `On the answering device, restore trust if removed. Type and confirm:\n  ${trust}`,
    );
  }
}
export const pairProofs: readonly Proof<Asking>[] = [
  ["no-cloud", "The project uses no Forge server.", cloudOff],
  ["device-status", "The other device runs the approved build.", deviceStatus],
  ["artifact-round-trip", "Files arrive unchanged.", roundTrip],
  ["revocation", "Only what is on offer can be copied.", revocation],
  ["trust-removal", "Removed devices are refused.", trustRemoval],
];
async function pair(options: Options) {
  const { code = "", peer = "", "peer-machine": other = "", out } = options;
  const labels = LABEL.test(other) && other !== options.machine;
  const given = /^[0-9a-f]{12}$/.test(code) && peer && out && labels;
  must(!!given, "Give --out, and the rest as offer printed it.");
  const device = await openDevice(options, code);
  const { ask, clear, commit, machine, steps } = device;
  const { code: state } = await ask("mesh status", { name: peer }, "ANY");
  must(state === "OK", steps[state] ?? `forge mesh status answered ${state}.`);
  const asking = { ...device, peer };
  const results = await runProofs(pairProofs, asking).finally(clear);
  must(!device.stop.signal.aborted, "Stopped. No result was saved.");
  const report = { machine, peer: other, commit, proofs: results };
  return save(out, { schemaVersion, ...report });
}
export async function runProofs<C>(
  list: readonly Proof<C>[],
  context: C,
  signal?: AbortSignal,
) {
  const results: Result[] = [];
  for (const [id, , check] of list) {
    must(!signal?.aborted, "Stopped. No result was saved.");
    const started = performance.now();
    let status: Status = "PASS";
    const sentence = await Promise.resolve(context)
      .then(check)
      .catch((error: unknown) => {
        const { cause, message } = Object(error) as Error;
        status = cause === "NOT_EXECUTED" ? cause : "FAIL";
        return cause === status ? message : "It stopped unexpectedly.";
      });
    must(!signal?.aborted, "Stopped. No result was saved.");
    const ms = Math.round(performance.now() - started);
    results.push({ id, status, sentence, ms });
  }
  return results;
}
const EXIT = { PASS: 0, FAIL: 1, INCOMPLETE: 2 };
function verdict(all: readonly Status[]): keyof typeof EXIT {
  if (all.includes("FAIL")) return "FAIL";
  return all.every((status) => status === "PASS") ? "PASS" : "INCOMPLETE";
}
const nameOf = ({ machine, peer }: Pick<Report, "machine" | "peer">) =>
  peer === undefined ? machine : `${machine} asks ${peer}`;
export function compareReports(all: readonly Report[]) {
  const reports = all.filter(({ peer }) => peer === undefined);
  must(reports.length > 0, "Add the result of run on each machine.");
  const names = new Set(all.map(nameOf));
  must(names.size === all.length, "Two results have the same label.");
  const both = all.flatMap(({ machine, peer = machine }) => [machine, peer]);
  const machines = [...new Set(both)];
  const known = proofs.map(([id]) => id);
  const found = reports.flatMap((report) => report.proofs.map(({ id }) => id));
  const statuses: Status[] = [];
  const rows = [...new Set([...known, ...found])].map((proof) => {
    const row: Record<string, string> = { proof };
    for (const { machine, proofs: results } of reports) {
      const result = results.find(({ id }) => id === proof);
      statuses.push(result?.status ?? "NOT_EXECUTED");
      row[machine] = statuses.at(-1)!;
    }
    return row;
  });
  const pairs = [];
  for (const machine of machines)
    for (const peer of machines.filter((each) => each !== machine)) {
      const direction = nameOf({ machine, peer });
      const row: Record<string, string> = { direction };
      const report = all.find((each) => nameOf(each) === direction);
      for (const [proof] of pairProofs) {
        const result = report?.proofs.find(({ id }) => id === proof);
        statuses.push(result?.status ?? "NOT_EXECUTED");
        row[proof] = statuses.at(-1)!;
      }
      pairs.push(row);
    }
  const builds = reports.map((r) =>
    [r.commit, r.tarballSha256, r.installedSha256 ?? "unknown"].join(),
  );
  const same =
    new Set(builds).size === 1 &&
    !builds[0]!.includes("unknown") &&
    all.every(({ commit }) => commit === all[0]!.commit);
  const every = machines.length > 1 && machines.length === reports.length;
  const enough = every ? "PASS" : "NOT_EXECUTED";
  const status = verdict([same ? "PASS" : "FAIL", enough, ...statuses]);
  return { status, same, rows, pairs };
}
function save(out: string, report: Report) {
  fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  for (const { id, status, sentence, ms } of report.proofs)
    console.log(`${status} ${id} (${ms} ms): ${sentence}`);
  return verdict(report.proofs.map(({ status }) => status));
}
const schemaVersion = "forge.canary-check/1";
async function run(options: Options) {
  const { forge = "", tarball = "", commit, machine = "", out = "" } = options;
  must(/^[\w. -]{1,40}$/.test(machine), "Give a short --machine label.");
  const given = `${commit} ${options["expect-sha256"]}`;
  const full = /^[0-9a-f]{40} [0-9a-f]{64}$/i.test(given);
  must(full, "Give the full --commit and --expect-sha256.");
  must(!!(forge && tarball && out), "Give --forge, --tarball and --out.");
  must(fs.existsSync(tarball), "The tarball does not exist.");
  if (/[\\/]/.test(forge)) options.forge = resolve(forge);
  const parent = fs.realpathSync.native(options["work-dir"] ?? tmpdir());
  const { HOME, USERPROFILE, FORGE_DEVICE_ROOT } = process.env;
  const homes = [homedir(), HOME, USERPROFILE].flatMap((home) => home || []);
  const inside = [...homes.map((home) => join(home, ".forge"))]
    .concat(FORGE_DEVICE_ROOT || [])
    .filter((device) => fs.existsSync(device))
    .map((device) => relative(fs.realpathSync.native(device), parent))
    .some((path) => !path.startsWith("..") && resolve(path) !== path);
  must(!inside, "The work folder is inside the real Forge device folder.");
  const root = fs.mkdtempSync(join(parent, "forge-canary-"));
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    fs.mkdirSync(join(root, "home"));
    fs.copyFileSync(tarball, join(root, "approved.tgz"));
    const digest = sha256(fs.readFileSync(join(root, "approved.tgz")));
    const context: Context = { root, digest, options };
    const results = await activeRun.run(stop, () =>
      runProofs(proofs, context, stop.signal),
    );
    const installedSha256 = context.current?.digest ?? null;
    const build = { commit: commit!, tarballSha256: digest, installedSha256 };
    return save(out, { schemaVersion, machine, ...build, proofs: results });
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
function compare(files: string[]) {
  const reports = files.map((file) => parse(fs.readFileSync(file, "utf8")));
  for (const report of [files[0] && reports[0], ...reports])
    must(field(report, "schemaVersion") === schemaVersion, "Not a result.");
  const { status, same, rows, pairs } = compareReports(reports as Report[]);
  console.table(rows);
  console.table(pairs);
  console.log(same ? "Same build everywhere." : "The builds differ.");
  return status;
}
const NAMES = ["forge", "tarball", "expect-sha256", "commit", "machine"];
NAMES.push("previous-tarball", "work-dir", "out", "project", "to");
NAMES.push("peer", "peer-machine", "code");
if (import.meta.main)
  try {
    const text = { type: "string" } as const;
    const options = Object.fromEntries(NAMES.map((name) => [name, text]));
    const args = parseArgs({
      allowPositionals: true,
      options: { ...options, "with-person": { type: "boolean" } },
    });
    const { "with-person": person, ...values } = args.values;
    const [command = "", ...files] = args.positionals;
    const actions = { run, offer, pair, compare: () => compare(files) };
    const known = Object.hasOwn(actions, command);
    must(known, "Use run, offer, pair or compare.");
    const status = await actions[command as keyof typeof actions]({
      ...values,
      ...(person && { "with-person": "yes" }),
    });
    if (status) console.log(status);
    process.exitCode = status ? EXIT[status] : 0;
  } catch (error) {
    const { cause, message } = Object(error) as Error;
    const code = field(error, "code");
    const reason = typeof code === "string" ? code : "unknown error";
    console.error(cause === "FAIL" ? message : `Could not finish: ${reason}.`);
    process.exitCode = 2;
  }
