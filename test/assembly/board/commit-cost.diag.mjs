import { execFile } from "node:child_process";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const rounds = 40;
const page = Buffer.alloc(4096, 1);
const round = (value) => Math.round(value * 10) / 10;

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
  return {
    mean: round(
      samples.reduce((sum, value) => sum + value, 0) / samples.length,
    ),
    median: round(at(0.5)),
    p90: round(at(0.9)),
    min: round(sorted[0]),
    max: round(sorted.at(-1)),
  };
}

function sqliteCommit(directory, synchronous) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, "loop.sqlite"));
  try {
    db.exec(
      `PRAGMA journal_mode=DELETE; PRAGMA synchronous=${synchronous}; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)`,
    );
    const insert = db.prepare("INSERT INTO t(v) VALUES (?)");
    const samples = [];
    for (let index = 0; index <= rounds; index++) {
      db.exec("BEGIN IMMEDIATE");
      insert.run("x".repeat(200));
      const started = performance.now();
      db.exec("COMMIT");
      if (index > 0) samples.push(performance.now() - started);
    }
    return summarize(samples);
  } finally {
    db.close();
  }
}

function rawFsync(directory) {
  mkdirSync(directory, { recursive: true });
  const descriptor = openSync(join(directory, "raw.dat"), "w");
  try {
    const samples = [];
    for (let index = 0; index < rounds; index++) {
      writeSync(descriptor, page, 0, page.length, index * page.length);
      const started = performance.now();
      fsyncSync(descriptor);
      samples.push(performance.now() - started);
    }
    return summarize(samples);
  } finally {
    closeSync(descriptor);
  }
}

function rawJournalCycle(directory) {
  mkdirSync(directory, { recursive: true });
  const main = openSync(join(directory, "cycle.dat"), "w");
  try {
    const samples = [];
    for (let index = 0; index < rounds; index++) {
      const journalPath = join(directory, "cycle.dat-journal");
      const started = performance.now();
      const journal = openSync(journalPath, "w");
      writeSync(journal, page, 0, 512, 0);
      fsyncSync(journal);
      closeSync(journal);
      writeSync(main, page, 0, page.length, index * page.length);
      fsyncSync(main);
      unlinkSync(journalPath);
      samples.push(performance.now() - started);
    }
    return summarize(samples);
  } finally {
    closeSync(main);
  }
}

function rawCreateDelete(directory) {
  mkdirSync(directory, { recursive: true });
  const samples = [];
  for (let index = 0; index < rounds; index++) {
    const path = join(directory, "createdelete.dat");
    const started = performance.now();
    const descriptor = openSync(path, "w");
    writeSync(descriptor, page, 0, 512, 0);
    closeSync(descriptor);
    unlinkSync(path);
    samples.push(performance.now() - started);
  }
  return summarize(samples);
}

function configurations(directory) {
  return {
    "sqlite DELETE FULL commit": sqliteCommit(join(directory, "a"), "FULL"),
    "sqlite DELETE OFF commit": sqliteCommit(join(directory, "b"), "OFF"),
    "raw fsync of one file": rawFsync(join(directory, "c")),
    "raw journal cycle (create, fsync, main fsync, unlink)": rawJournalCycle(
      join(directory, "d"),
    ),
    "raw create, write, close, unlink (no fsync)": rawCreateDelete(
      join(directory, "e"),
    ),
  };
}

async function powershell(command) {
  try {
    const { stdout } = await promisify(execFile)(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true, timeout: 60_000 },
    );
    return stdout.trim();
  } catch (error) {
    return `failed: ${String(error.message).split("\n")[0]}`;
  }
}

const print = (label, value) =>
  console.log(`COMMIT_DIAG ${label} ${JSON.stringify(value)}`);

const stamp = `forge-commit-cost-${process.pid}`;
const locations = { "C temp": join(tmpdir(), stamp) };
if (process.env.RUNNER_TEMP)
  locations.RUNNER_TEMP = join(process.env.RUNNER_TEMP, stamp);
print("locations", locations);
const realtime = await powershell(
  "(Get-MpComputerStatus).RealTimeProtectionEnabled",
);
print("defender real-time protection", realtime);
try {
  for (const [name, directory] of Object.entries(locations))
    print(`${name} ms per operation`, configurations(directory));
  if (realtime.toLowerCase() === "true") {
    for (const [name, directory] of Object.entries(locations)) {
      const excluded = join(directory, "excluded");
      mkdirSync(excluded, { recursive: true });
      print(
        `${name} exclusion added`,
        await powershell(
          `Add-MpPreference -ExclusionPath '${excluded}'; (Get-MpPreference).ExclusionPath -contains '${excluded}'`,
        ),
      );
      print(`${name} excluded ms per operation`, configurations(excluded));
      await powershell(`Remove-MpPreference -ExclusionPath '${excluded}'`);
    }
  }
} finally {
  for (const directory of Object.values(locations))
    rmSync(directory, { recursive: true, force: true });
}
