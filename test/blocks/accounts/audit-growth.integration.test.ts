import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createDeviceFiles } from "../../../src/adapters/fs/device-identity.ts";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../../src/adapters/store-sqlite/private-files.ts";
import { quoteDisplayText } from "../../../src/contract/display-text.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { ProcessResult } from "../../../src/ports/process.ts";
import { fakeProcess, result } from "../../adapters/process/fake-process.ts";

const entry = "../../../src/blocks/accounts/entry.cts";
const source = readFileSync(new URL(entry, import.meta.url), "utf8");
const transpiler = new Bun.Transpiler({ loader: "ts" });
type Operation = "check" | "plan" | "use" | "decline";
type Handler = (call: unknown) => Promise<unknown>;
const loaded = { exports: {} as Record<`accounts.${Operation}`, Handler> };
runInNewContext(transpiler.transformSync(source), {
  module: loaded,
  require: () => ({ quoteDisplayText }),
});

const LIMIT = 1048576;
const hash = "a".repeat(40);
const login = "alice";
const email = "101+alice@users.noreply.github.com";
const repo = "github.com/owner/app";
const approval = { quote: "yes", source: "test:audit-growth" };
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const pin = (path: string) => ({ path, size: 1, mtimeMs: 1 });
const reply = (stdout = "", exitCode = 0) => result({ stdout, exitCode });
const empty = reply();
const gitTip = "rev-parse --is-shallow-repository --verify --quiet";
const gitLog = `--no-replace-objects log --no-show-signature --max-count=501 --format=%H%x00%ae%x00%ce ${hash} --not --remotes`;

function hostSecurity() {
  return process.platform === "win32"
    ? privateFileGuard(windowsPrivateFiles())
    : undefined;
}

function expectIntegrity(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    expect((error as ForgeFailure).error.code).toBe("ACCOUNT_INTEGRITY");
    return;
  }
  throw new Error("Expected ACCOUNT_INTEGRITY");
}

const parseRow = (line: string) =>
  JSON.parse(line) as { id?: string; kind?: string };

function makeTempHome() {
  return mkdtempSync(join(tmpdir(), "forge-audit-growth-"));
}

function fillerAskLine(index: number, padLength: number): string {
  return JSON.stringify({
    id: `ask-${index}`,
    repo,
    kind: "ask",
    ask: `pad-${index}-${"x".repeat(padLength)}`,
  });
}

function buildOversizedAudit(
  approvalId: string,
  minBytes: number,
): {
  text: string;
  count: number;
} {
  const account = {
    login,
    userId: 101,
    commitName: "Fixture",
    commitEmails: [email],
    gh: pin("/fake/bin/gh"),
  };
  const fingerprint = digest(JSON.stringify(account));
  const first = JSON.stringify({
    id: approvalId,
    repo,
    kind: "use",
    fingerprint,
    approval,
  });
  const lines = [first];
  let size = Buffer.byteLength(first, "utf8") + 1;
  let index = 0;
  while (size < minBytes) {
    const line = fillerAskLine(index++, 16000);
    lines.push(line);
    size += Buffer.byteLength(line, "utf8") + 1;
  }
  return { text: `${lines.join("\n")}\n`, count: lines.length };
}

function setupFixture(
  home: string,
  options: { bound?: boolean; appliedFrom?: string } = {},
) {
  const bound = options.bound ?? true;
  const appliedFrom = options.appliedFrom ?? "oldest-approval";
  const device = createDeviceFiles(home, hostSecurity());
  const account = {
    login,
    userId: 101,
    commitName: "Fixture",
    commitEmails: [email],
    gh: pin("/fake/bin/gh"),
  };
  const fingerprint = digest(JSON.stringify(account));
  const binding = { login, fingerprint, appliedFrom };
  const content = `# forge accounts ${fingerprint}\n[user]\n\tname = "Fixture"\n\temail = ${JSON.stringify(email)}\n\tuseConfigOnly = true\n`;
  const applied = {
    repo,
    fingerprint,
    includeHash: digest(content),
    appliedFrom,
  };
  device.write(
    "accounts.json",
    JSON.stringify(bound ? { [login]: account } : {}),
  );
  device.write(
    "bindings.json",
    JSON.stringify(bound ? { [repo]: binding } : {}),
  );
  const cloneFiles: Record<string, string> = bound
    ? {
        "forge/accounts.gitconfig": content,
        "forge/accounts.applied.json": JSON.stringify(applied),
        config:
          '# forge accounts owned include\n[include]\n\tpath = "forge/accounts.gitconfig"\n# end forge accounts owned include\n',
      }
    : {};
  const defaultReplies: Record<string, ProcessResult> = {
    "remote get-url origin": reply("https://github.com/owner/app.git"),
    [`${gitTip} HEAD^{commit}`]: reply(`false\n${hash}`),
    [gitLog]: empty,
    "auth status --hostname github.com --json hosts": reply(
      JSON.stringify({
        hosts: {
          "github.com": [
            { login, active: true, state: "success", host: "github.com" },
          ],
        },
      }),
    ),
    "log --format=%H%x00%ae%x00%ce HEAD --not --remotes=origin": empty,
    "config -z --show-origin --get-regexp ^(user\\.email|includeif\\.)": empty,
    "log -20 --format=%ae%x00%ce": empty,
    [`auth token --hostname github.com --user ${login}`]: reply(
      "fixture-auth-value\n",
    ),
    "api user": reply(JSON.stringify({ login, id: account.userId })),
    [`api repos/owner/app`]: reply(
      JSON.stringify({ permissions: { push: true } }),
    ),
  };
  const proc = fakeProcess(["git", "gh"], ({ args }) => {
    const command = (args[0] === "-c" ? args.slice(2) : args).join(" ");
    const answer = defaultReplies[command];
    if (!answer) throw new Error(`Unexpected fixture command: ${command}`);
    return answer;
  });
  const services = {
    process: proc,
    files: {
      root: "/clone",
      read: (path: string) => cloneFiles[path],
      write: (path: string, text: string) => {
        cloneFiles[path] = text;
      },
      lock: () => ({ release: () => undefined }),
    },
    device: {
      read: (name: string) => device.read(name),
      write: (name: string, text: string) => device.write(name, text),
      remove: (name: string) => device.remove(name),
      lock: () => device.lock(),
      scanAudit: device.scanAudit?.bind(device),
      appendAudit: device.appendAudit?.bind(device),
      pin: (path: string) => pin(path),
      scratch: () => device.scratch(),
    },
    environment: {
      platform: process.platform,
      select: () => ({ PATH: "/fake/bin" }),
      inherit: () => ({}),
    },
    crypto: { sha256: digest, randomUUID },
  };
  return {
    device: {
      read: (name: string) => device.read(name),
      write: (name: string, text: string) => device.write(name, text),
      remove: (name: string) => device.remove(name),
      lock: () => device.lock(),
      scanAudit: device.scanAudit?.bind(device),
      appendAudit: device.appendAudit?.bind(device),
      pin: (path: string) => pin(path),
      scratch: () => device.scratch(),
    },
    auditPath: join(home, ".forge", "accounts", "audit.jsonl"),
    call: (op: Operation, input: Record<string, unknown> = {}) =>
      loaded.exports[`accounts.${op}`]({
        services,
        input: { ...input, approval },
      }),
  };
}

test("oversized audit log still checks, finds oldest approval, plans, and read stays capped at 1 MiB", async () => {
  const home = makeTempHome();
  try {
    const f = setupFixture(home, { bound: true, appliedFrom: "oldest-1" });
    const { text } = buildOversizedAudit("oldest-1", LIMIT + 4096);
    writeFileSync(f.auditPath, text, { mode: 0o600 });
    expectIntegrity(() => f.device.read("audit.jsonl"));
    expect(await f.call("check")).toMatchObject({ repo, login, checked: 0 });
    const unbound = setupFixture(home, { bound: false });
    const planned = (await unbound.call("plan")) as { repo: string };
    expect(planned.repo).toBe(repo);
    const after = readFileSync(f.auditPath, "utf8");
    expect(after.startsWith(text)).toBe(true);
    expect(after.length).toBeGreaterThan(text.length);
    expect(after.endsWith("\n")).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("appends across the 1 MiB boundary keep every entry in order", async () => {
  const home = makeTempHome();
  try {
    const f = setupFixture(home, { bound: false });
    const { text, count } = buildOversizedAudit("oldest-1", LIMIT - 500);
    writeFileSync(f.auditPath, text, { mode: 0o600 });
    for (let i = 0; i < 6; i++) await f.call("plan");
    const lines = readFileSync(f.auditPath, "utf8").trimEnd().split("\n");
    expect(lines.length).toBe(count + 6);
    expect(
      Buffer.byteLength(readFileSync(f.auditPath, "utf8"), "utf8"),
    ).toBeGreaterThan(LIMIT);
    expect(parseRow(lines[0]!).id).toBe("oldest-1");
    for (let i = 0; i < 6; i++) {
      expect(parseRow(lines[count + i]!).kind).toBe("ask");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("missing audit file refuses bound check and creates on plan", async () => {
  const home = makeTempHome();
  try {
    const bound = setupFixture(home, { bound: true });
    expect(existsSync(bound.auditPath)).toBe(false);
    await expect(bound.call("check")).rejects.toMatchObject({
      code: "ACCOUNT_INTEGRITY",
    });
    const unbound = setupFixture(home, { bound: false });
    await unbound.call("plan");
    const created = readFileSync(unbound.auditPath, "utf8");
    expect(created.endsWith("\n")).toBe(true);
    expect(parseRow(created.trim()).kind).toBe("ask");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("truncated half-written tail is ignored on check and cut back on next append", async () => {
  const home = makeTempHome();
  try {
    const f = setupFixture(home, { bound: true, appliedFrom: "oldest-1" });
    const { text } = buildOversizedAudit("oldest-1", LIMIT + 1024);
    const fragment = '{"id":"partial-id","kind":"use","repo":"github.com/o';
    writeFileSync(f.auditPath, text + fragment, { mode: 0o600 });
    expect(await f.call("check")).toMatchObject({ repo, login });
    const partialBound = setupFixture(home, {
      bound: true,
      appliedFrom: "partial-id",
    });
    writeFileSync(partialBound.auditPath, text + fragment, { mode: 0o600 });
    await expect(partialBound.call("check")).rejects.toMatchObject({
      code: "ACCOUNT_INTEGRITY",
    });
    const unbound = setupFixture(home, { bound: false });
    await unbound.call("plan");
    const repaired = readFileSync(f.auditPath, "utf8");
    expect(repaired.startsWith(text)).toBe(true);
    expect(repaired.includes("partial-id")).toBe(false);
    const lines = repaired.trimEnd().split("\n");
    expect(parseRow(lines.at(-1)!).kind).toBe("ask");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("a short final read never picks up bytes left over from the previous read", () => {
  const home = makeTempHome();
  try {
    const f = setupFixture(home, { bound: false });
    const row = `${JSON.stringify({ id: "row", pad: "x".repeat(972) })}\n`;
    const text = row.repeat(Math.ceil((2 * 65536) / row.length));
    const record = JSON.stringify({ id: "tail" });
    for (const tail of ['{"id":"tail","kind":"u', record]) {
      writeFileSync(f.auditPath, text + tail, { mode: 0o600 });
      const seen: [string, boolean][] = [];
      f.device.scanAudit!((line, terminated) => seen.push([line, terminated]));
      expect(seen.length).toBe(text.length / row.length + 1);
      expect(seen.at(-1)).toEqual([tail, false]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("valid last record missing a newline is accepted and terminated on next append", async () => {
  const home = makeTempHome();
  try {
    const account = {
      login,
      userId: 101,
      commitName: "Fixture",
      commitEmails: [email],
      gh: pin("/fake/bin/gh"),
    };
    const fingerprint = digest(JSON.stringify(account));
    const f = setupFixture(home, { bound: true, appliedFrom: "tail-use" });
    const record = JSON.stringify({
      id: "tail-use",
      repo,
      kind: "use",
      fingerprint,
      approval,
    });
    const prefix = `${fillerAskLine(0, 100)}\n`;
    writeFileSync(f.auditPath, prefix + record, { mode: 0o600 });
    expect(await f.call("check")).toMatchObject({ repo, login });
    const unbound = setupFixture(home, { bound: false });
    await unbound.call("plan");
    const repaired = readFileSync(f.auditPath, "utf8");
    expect(repaired.startsWith(`${prefix}${record}\n`)).toBe(true);
    const lines = repaired.trimEnd().split("\n");
    expect(lines.length).toBe(3);
    expect(parseRow(lines[1]!).id).toBe("tail-use");
    expect(parseRow(lines[2]!).kind).toBe("ask");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("damaged middle line ending in newline refuses with ACCOUNT_INTEGRITY", async () => {
  const home = makeTempHome();
  try {
    const f = setupFixture(home, { bound: true, appliedFrom: "oldest-1" });
    const { text } = buildOversizedAudit("oldest-1", LIMIT + 1024);
    const damaged = `${text}{not-json\n${fillerAskLine(999, 32)}\n`;
    writeFileSync(f.auditPath, damaged, { mode: 0o600 });
    await expect(f.call("check")).rejects.toMatchObject({
      code: "ACCOUNT_INTEGRITY",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("over-long line refuses on scan and append before writing", async () => {
  const home = makeTempHome();
  try {
    const f = setupFixture(home, { bound: true, appliedFrom: "oldest-1" });
    const huge = fillerAskLine(1, LIMIT + 100);
    expectIntegrity(() => f.device.appendAudit?.(huge));
    expect(existsSync(f.auditPath)).toBe(false);
    writeFileSync(f.auditPath, `${huge}\n`, { mode: 0o600 });
    await expect(f.call("check")).rejects.toMatchObject({
      error: { code: "ACCOUNT_INTEGRITY" },
    });
    writeFileSync(f.auditPath, huge);
    expectIntegrity(() => f.device.appendAudit?.(fillerAskLine(2, 1)));
    expect(readFileSync(f.auditPath, "utf8") === huge).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("two separate processes appending under device lock lose nothing", async () => {
  const home = makeTempHome();
  try {
    const device = createDeviceFiles(home, hostSecurity());
    const adapterUrl = new URL(
      "../../../src/adapters/fs/device-identity.ts",
      import.meta.url,
    ).href;
    const aclUrl = new URL(
      "../../../src/adapters/process/windows-acl.ts",
      import.meta.url,
    ).href;
    const guardUrl = new URL(
      "../../../src/adapters/store-sqlite/private-files.ts",
      import.meta.url,
    ).href;
    const script = [
      `import { createDeviceFiles } from ${JSON.stringify(adapterUrl)};`,
      `import { windowsPrivateFiles } from ${JSON.stringify(aclUrl)};`,
      `import { privateFileGuard } from ${JSON.stringify(guardUrl)};`,
      `const [home, label] = process.argv.slice(-2);`,
      `const sec = process.platform === "win32" ? privateFileGuard(windowsPrivateFiles()) : undefined;`,
      `const device = createDeviceFiles(home, sec);`,
      `for (let i = 0; i < 5; i++) {`,
      `  let done = false;`,
      `  while (!done) {`,
      `    try {`,
      `      const lock = device.lock();`,
      `      try { device.appendAudit(JSON.stringify({ id: label + "-" + i, kind: "ask" })); } finally { lock.release(); }`,
      `      done = true;`,
      `    } catch (e) {`,
      `      if (e?.error?.code !== "INPUT_CONFLICT") throw e;`,
      `      await Bun.sleep(10);`,
      `    }`,
      `  }`,
      `}`,
    ].join("\n");
    const runChild = (label: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", script, home, label], {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += String(chunk)));
        child.on("error", reject);
        child.on("exit", (code) => {
          if (code !== 0) reject(new Error(stderr || `exit ${code}`));
          else resolve(code);
        });
      });
    device.write("bindings.json", "{}");
    await Promise.all([runChild("a"), runChild("b")]);
    const ids = readFileSync(
      join(home, ".forge", "accounts", "audit.jsonl"),
      "utf8",
    )
      .trimEnd()
      .split("\n")
      .map((line) => (JSON.parse(line) as { id: string }).id);
    expect(ids.length).toBe(10);
    expect(new Set(ids).size).toBe(10);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
