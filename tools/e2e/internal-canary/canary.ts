import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { parseArgs, promisify } from "node:util";

type Status = "PASS" | "FAIL" | "NOT_EXECUTED";
type Result = { id: string; status: Status; sentence: string; ms: number };
export type Report = {
  schemaVersion: "forge.canary-check/1";
  machine: string;
  commit: string;
  tarballSha256: string;
  installedSha256: string | null;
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
async function start(cwd: string, name: string, args: string[], who = "") {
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
  const options = { cwd, env, windowsHide: true, timeout: 300_000 };
  return promisify(execFile)(file, [...before, ...args], options).then(
    ({ stdout }) => ({ ok: true, reply: parse(stdout) }),
    (error) => ({ ok: false, reply: parse(String(field(error, "stdout"))) }),
  );
}
async function builtFrom(cwd: string, launcher: string) {
  const { reply } = await start(cwd, launcher, ["--version", "--json"]);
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
  const block = join(cwd, "hello");
  fs.cpSync(join(folder, "examples/hello-block"), block, { recursive: true });
  const manifest = join(block, "forge.block.json");
  const text = fs.readFileSync(manifest, "utf8");
  fs.writeFileSync(manifest, text.replace("example.org", "canary.example"));
  const say = (want: string) => forge(bin, "hello say", { name: "you" }, want);
  const added = await forge(bin, "block add", { path: "./hello" });
  const outside = field(added.result, "blockId") === "canary.example/hello";
  must(outside, "The block did not keep its own publisher name.");
  await say("ADMISSION_REQUIRED");
  const input = { digest: field(added.result, "digest") };
  await forge(bin, "block admit", input, "APPROVAL_REQUIRED");
  await say("ADMISSION_REQUIRED");
  const { result } = await forge(bin, "config show", {});
  const patch = [{ op: "remove", path: "/blocks/hello" }];
  const removal = { patch, expectRevision: field(result, "revision") };
  await forge(bin, "config apply", removal);
  await say("UNKNOWN_COMMAND");
  return skip("Refusing and removing it work; approving needs a person.");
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

const later = (): Promise<string> => skip("Not in this build yet.");
export const proofs: readonly Proof<Context>[] = [
  ["approved-digest", "The approved tarball installs.", approvedDigest],
  ["update-identity", "The live Forge is the approved build.", updateIdentity],
  ["lease-contention", "Only one session can hold a claim.", leaseContention],
  ["external-block", "Outside blocks need a person's approval.", externalBlock],
  ["rollback", "Going back a build loses no records.", rollback],
  ["device-status", "A device reports its status.", later],
  ["artifact-round-trip", "A file survives a trip between devices.", later],
  ["revocation", "A removed device loses access.", later],
];
export async function runProofs<C>(list: readonly Proof<C>[], context: C) {
  const results: Result[] = [];
  for (const [id, , check] of list) {
    const started = performance.now();
    let status: Status = "PASS";
    const sentence = await Promise.resolve(context)
      .then(check)
      .catch((error: unknown) => {
        const { cause, message } = Object(error) as Error;
        status = cause === "NOT_EXECUTED" ? cause : "FAIL";
        return cause === status ? message : "It stopped unexpectedly.";
      });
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
export function compareReports(reports: readonly Report[]) {
  const machines = new Set(reports.map(({ machine }) => machine));
  must(machines.size === reports.length, "Two results have the same label.");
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
  const builds = reports.map((r) =>
    [r.commit, r.tarballSha256, r.installedSha256 ?? "unknown"].join(),
  );
  const same = new Set(builds).size === 1 && !builds[0]!.includes("unknown");
  const enough = reports.length > 1 ? "PASS" : "NOT_EXECUTED";
  const status = verdict([same ? "PASS" : "FAIL", enough, ...statuses]);
  return { status, same, rows };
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
  try {
    fs.mkdirSync(join(root, "home"));
    fs.copyFileSync(tarball, join(root, "approved.tgz"));
    const digest = sha256(fs.readFileSync(join(root, "approved.tgz")));
    const context: Context = { root, digest, options };
    const results = await runProofs(proofs, context);
    const installedSha256 = context.current?.digest ?? null;
    const build = { commit, tarballSha256: digest, installedSha256 };
    const report = { schemaVersion, machine, ...build, proofs: results };
    fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    for (const { id, status, sentence, ms } of results)
      console.log(`${status} ${id} (${ms} ms): ${sentence}`);
    return verdict(results.map(({ status }) => status));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
function compare(files: string[]) {
  const reports = files.map((file) => parse(fs.readFileSync(file, "utf8")));
  for (const report of [files[0] && reports[0], ...reports])
    must(field(report, "schemaVersion") === schemaVersion, "Not a result.");
  const { status, same, rows } = compareReports(reports as Report[]);
  console.table(rows);
  console.log(same ? "Same build everywhere." : "The builds differ.");
  return status;
}
const NAMES = ["forge", "tarball", "expect-sha256", "commit", "machine"];
NAMES.push("previous-tarball", "work-dir", "out");
if (import.meta.main)
  try {
    const text = { type: "string" } as const;
    const options = Object.fromEntries(NAMES.map((name) => [name, text]));
    const args = parseArgs({ allowPositionals: true, options });
    const [command = "", ...files] = args.positionals;
    must(/^(?:run|compare)$/.test(command), "Use run or compare.");
    const status = command === "run" ? await run(args.values) : compare(files);
    console.log(status);
    process.exitCode = EXIT[status];
  } catch (error) {
    const { cause, message } = Object(error) as Error;
    const code = field(error, "code");
    const reason = typeof code === "string" ? code : "unknown error";
    console.error(cause === "FAIL" ? message : `Could not finish: ${reason}.`);
    process.exitCode = 2;
  }
