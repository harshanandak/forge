// [integration] The release policy consumes npm's verified bundles, never an advertised predicate alone.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { hash, X509Certificate } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { parse } from "yaml";
import { version } from "../../../src/version.ts";
import {
  assertRunId,
  runSource,
  sourceSha,
  type SourceFetch,
} from "../../../tools/release/source.ts";

const dir = mkdtempSync(join(tmpdir(), "forge-release-readback-"));
const repository = "https://github.com/harshanandak/forge";
const commit = "b".repeat(40);
const tarball = join(dir, "candidate.tgz");
const installedModules = join(dir, "bun-smoke", "node_modules");
const installedDist = join(installedModules, "@southbrick", "forge", "dist");
const integrity = "sha512-" + hash("sha512", "reviewed archive", "base64");
const targetKeys = [
  "linux-x64",
  "linux-arm64",
  "darwin-arm64",
  "darwin-x64",
  "win32-x64",
] as const;
const platformPackage = (key: string) => `@southbrick/forge-${key}`;
const platformKey = `${process.platform}-${process.arch}`;
const platformName = platformPackage(platformKey);
const nativeExecutable =
  process.platform === "win32" ? "forge-native.exe" : "forge-native";
type Entry = { name: string; mode: number; data: Buffer };
function numberField(
  header: Buffer,
  value: number,
  offset: number,
  length: number,
): void {
  header.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1);
}
function tar(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    numberField(header, entry.mode, 100, 8);
    numberField(header, 0, 108, 8);
    numberField(header, 0, 116, 8);
    numberField(header, entry.data.length, 124, 12);
    numberField(header, 0, 136, 12);
    header.write("        ", 148, 8);
    header.write("0", 156, 1);
    header.write("ustar\0", 257, 6);
    header.write("00", 263, 2);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    const padding = Buffer.alloc((512 - (entry.data.length % 512)) % 512);
    parts.push(header, entry.data, padding);
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
const targetExecutable = (key: string) =>
  key.startsWith("win32") ? "forge-native.exe" : "forge-native";
function makePlatformArchive(key: string, binary: Buffer): Buffer {
  const executable = targetExecutable(key);
  return tar([
    {
      name: "package/package.json",
      mode: 0o644,
      data: Buffer.from(
        JSON.stringify({ name: platformPackage(key), version }),
      ),
    },
    { name: "package/LICENSE", mode: 0o644, data: Buffer.from("fixture") },
    { name: `package/${executable}`, mode: 0o755, data: binary },
  ]);
}
const platformBinary = Buffer.from(`reviewed native ${platformName}`);
const platformArchive = makePlatformArchive(platformKey, platformBinary);
const platformDigest = hash("sha512", platformArchive);
const platformIntegrity = "sha512-" + hash("sha512", platformArchive, "base64");
const platformDir = join(dir, "platform-artifacts");
const registryCwd = join(dir, "registry-cwd");
const foreignPlatformName = platformPackage(
  targetKeys.find((key) => key !== platformKey)!,
);
let certificate = "";
let foreignCertificate = "";
beforeAll(() => {
  const args =
    "req -x509 -newkey rsa:2048 -nodes -days 1 -keyout key.pem -out cert.pem -subj /CN=fixture -addext".split(
      " ",
    );
  for (const repo of [repository, "https://github.com/foreign/repo"]) {
    const out = Bun.spawnSync(
      [
        "openssl",
        ...args,
        `subjectAltName=URI:${repo}/.github/workflows/release.yml@refs/heads/main`,
      ],
      { cwd: dir },
    );
    if (out.exitCode !== 0) throw new Error(out.stderr.toString());
    const made = new X509Certificate(
      readFileSync(join(dir, "cert.pem")),
    ).raw.toString("base64");
    if (repo === repository) certificate = made;
    else foreignCertificate = made;
  }
  writeFileSync(tarball, "reviewed archive");
  for (const parent of [platformDir, join(registryCwd, "platform-packed")]) {
    mkdirSync(parent, { recursive: true });
    for (const key of targetKeys) {
      const name = platformPackage(key);
      writeFileSync(
        join(parent, `southbrick-forge-${key}-${version}.tgz`),
        makePlatformArchive(key, Buffer.from(`reviewed native ${name}`)),
      );
    }
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const release = parse(
  readFileSync(
    new URL("../../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  ),
) as {
  jobs: Record<
    string,
    { steps: { run?: string; uses?: string; env?: Record<string, string> }[] }
  >;
};

const repoName = "harshanandak/forge";
const validRun = () => ({
  repository: { full_name: repoName },
  head_repository: { full_name: repoName },
  path: ".github/workflows/ci.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: commit,
  status: "completed",
  conclusion: "success",
});
const cliEnv = (): NodeJS.ProcessEnv => ({
  RUN_ID: "12345",
  READBACK_ONLY: "false",
  GH_TOKEN: "token",
  GITHUB_API_URL: "https://api.github.com",
  GITHUB_REPOSITORY: repoName,
  GITHUB_SHA: commit,
  GITHUB_OUTPUT: "output.txt",
});
const quiet = async (run: () => Promise<number>) => {
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation(
    (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    },
  );
  try {
    return { code: await run(), log: lines.join("\n") };
  } finally {
    spy.mockRestore();
  }
};

test("release source validation emits its original SHA in-process", () => {
  const repo = repoName;
  const ci = validRun();
  const source = (run: unknown, mode: string, sha = commit, id = "12345") => {
    assertRunId(id);
    return sourceSha(run, { repo, sha, recovery: mode === "true" });
  };
  const rejection = (check: () => unknown): string => {
    try {
      check();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error("expected rejection");
  };
  const fieldErrors: Record<string, string> = {
    repository: "release source: repository.full_name mismatch",
    head_repository: "release source: head_repository.full_name mismatch",
    path: "release source: path mismatch",
    event: "release source: event mismatch",
    head_branch: "release source: head_branch mismatch",
    head_sha: "release source: head_sha invalid",
    status: "release source: status mismatch",
    conclusion: "release source: conclusion mismatch",
  };
  const older = "a".repeat(40);
  for (const mode of ["true", "false"]) {
    expect(source(ci, mode, mode === "true" ? older : commit)).toBe(commit);
    expect(rejection(() => source(ci, mode, commit, "invalid"))).toBe(
      "release source: invalid run id",
    );
    for (const field of Object.keys(ci))
      expect(rejection(() => source({ ...ci, [field]: "wrong" }, mode))).toBe(
        fieldErrors[field]!,
      );
  }
  expect(rejection(() => source(ci, "false", older))).toBe(
    "release source: head_sha differs from dispatch sha",
  );
}, 15_000);

test("release source CLI policy rejection writes nothing and exits nonzero", async () => {
  const writes: string[] = [];
  const fetchRun: SourceFetch = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ ...validRun(), conclusion: "failure" }),
    });
  const result = await quiet(() =>
    runSource(cliEnv(), fetchRun, (text) => writes.push(text)),
  );
  expect({ code: result.code, writes, log: result.log }).toEqual({
    code: 1,
    writes: [],
    log: "release source: conclusion mismatch",
  });
}, 15_000);

test("release source CLI rejects non-2xx and redirect responses", async () => {
  for (const status of [500, 302]) {
    const writes: string[] = [];
    const fetchRun: SourceFetch = () =>
      Promise.resolve({
        ok: false,
        status,
        json: () => Promise.resolve(validRun()),
      });
    const result = await quiet(() =>
      runSource(cliEnv(), fetchRun, (text) => writes.push(text)),
    );
    expect({ code: result.code, writes, log: result.log }).toEqual({
      code: 1,
      writes: [],
      log: `release source: GitHub API HTTP ${status}`,
    });
  }
}, 15_000);

test("release source CLI never logs response text from unreadable JSON", async () => {
  const writes: string[] = [];
  const fetchRun: SourceFetch = () =>
    Promise.resolve(new Response("DEPLOYMENT_DETAIL", { status: 200 }));
  const result = await quiet(() =>
    runSource(cliEnv(), fetchRun, (text) => writes.push(text)),
  );
  expect(result.code).toBe(1);
  expect(writes).toEqual([]);
  expect(result.log).toBe("release source: unreadable JSON");
  expect(result.log).not.toContain("DEPLOYMENT_DETAIL");
}, 15_000);

test("release source CLI never logs fetch failure details", async () => {
  const writes: string[] = [];
  const fetchRun: SourceFetch = () =>
    Promise.reject(
      new Error("proxy saw DEPLOYMENT_DETAIL at https://api.github.com"),
    );
  const result = await quiet(() =>
    runSource(cliEnv(), fetchRun, (text) => writes.push(text)),
  );
  expect(result.code).toBe(1);
  expect(writes).toEqual([]);
  expect(result.log).toBe("release source: GitHub API request failed");
  expect(result.log).not.toContain("DEPLOYMENT_DETAIL");
  expect(result.log).not.toContain("https://api.github.com");
}, 15_000);

test("release workflow validates the source run with Bun after setup", () => {
  const steps = release.jobs.verify!.steps;
  const sourceIndex = steps.findIndex(
    (step) => step.run?.trim() === "bun tools/release/source.ts",
  );
  const setupIndex = steps.findIndex((step) =>
    step.uses?.startsWith(
      "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
    ),
  );
  expect({
    run: steps[sourceIndex]?.run?.trim(),
    setupBeforeSource: setupIndex !== -1 && setupIndex < sourceIndex,
  }).toEqual({
    run: "bun tools/release/source.ts",
    setupBeforeSource: true,
  });
}, 15_000);

const registryStep = (job: string) =>
  release.jobs[job]?.steps.find((step) =>
    step.run?.includes("registry source:"),
  );

const registryTransport = `
  import { hash as fixtureHash } from 'node:crypto';
  import { readdirSync as fixtureReaddir, readFileSync as fixtureRead } from 'node:fs';
  const artifactSuffix = '-' + process.env.VERSION + '.tgz';
  const artifacts = new Map([['@southbrick/forge', fixtureRead(process.env.TARBALL)]]);
  for (const file of fixtureReaddir('platform-packed'))
    artifacts.set('@southbrick/' + file.slice('southbrick-'.length, -artifactSuffix.length), fixtureRead('platform-packed/' + file));
  let elapsed = 0, versions = 0, tags = 0;
  Object.defineProperty(performance, 'now', { value: () => elapsed });
  globalThis.setTimeout = (resolve, delay) => { elapsed += delay; resolve(); };
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
    const headers = { 'CF-Cache-Status': 'DYNAMIC' };
    if (parts[0] === '-' && parts[1] === 'package') {
      tags++;
      if (fault === 'tag 404') return new Response(null, { status: 404 });
      return Response.json({ next: fault === 'next' ? '0.0.0' : process.env.VERSION }, { headers });
    }
    versions++;
    if (fault === 'cached 404') return new Response(null, { status: 404, headers: { 'CF-Cache-Status': 'HIT' } });
    if (fault === 'version 503') return new Response(null, { status: 503 });
    if (elapsed < visibleAt) return new Response(null, { status: 404 });
    const name = parts[0];
    return Response.json({
      name, version: fault === 'version' ? '0.0.0' : process.env.VERSION,
      dist: { integrity: fault === 'integrity' ? 'wrong' : 'sha512-' + fixtureHash('sha512', artifacts.get(name), 'base64'),
              attestations: fault === 'provenance' ? {} : { provenance: { predicateType: 'fixture' } } },
    }, { headers });
  };
  process.on('exit', () => console.log('fixture:', elapsed, versions, tags));
`;

for (const [job, fault, visibleAt, elapsed, versions, tags, error] of [
  ["registry-visibility", "", 360_000, 360_000, 42, 6, ""],
  [
    "registry-visibility",
    "",
    480_000,
    480_000,
    48,
    0,
    "unavailable after 480000ms",
  ],
  ["registry-visibility", "cached 404", 0, 0, 1, 0, "cached registry response"],
  ["registry-visibility", "version 503", 0, 0, 1, 0, "registry HTTP 503"],
  [
    "registry-visibility",
    "version",
    10_000,
    10_000,
    2,
    0,
    "registry package/version mismatch",
  ],
  [
    "registry-visibility",
    "integrity",
    10_000,
    10_000,
    2,
    0,
    "registry integrity mismatch",
  ],
  [
    "registry-visibility",
    "provenance",
    10_000,
    10_000,
    2,
    0,
    "registry provenance missing",
  ],
  [
    "registry-visibility",
    "next",
    10_000,
    10_000,
    2,
    1,
    "registry next tag mismatch",
  ],
  [
    "registry-visibility",
    "tag 404",
    10_000,
    10_000,
    2,
    1,
    "registry dist-tags HTTP 404",
  ],
  ["readback", "", 10_000, 0, 1, 0, "unavailable after 0ms"],
] as const) {
  const scenario =
    fault || (error ? "version absent" : "version visible after six minutes");
  test(`${job} registry readback: ${scenario}`, () => {
    const step = registryStep(job)!;
    const script = step.run!.split("<<'JS'\n")[1]!.split("\nJS")[0]!;
    const input =
      "const [fault, visibleAt] = " +
      JSON.stringify([fault, visibleAt]) +
      ";\n";
    const output = Bun.spawnSync([process.execPath, "run", "-"], {
      stdin: Buffer.from(input + registryTransport + script),
      env: { ...process.env, ...step.env, VERSION: version, TARBALL: tarball },
      cwd: registryCwd,
      timeout: 2_000,
    });
    const stderr = output.stderr.toString();
    expect(output.exitCode, stderr).toBe(error ? 1 : 0);
    if (error) expect(stderr).toContain(error);
    expect(output.stdout.toString()).toContain(
      `fixture: ${elapsed} ${versions} ${tags}`,
    );
  }, 15_000);
}

test("inline readback sends unique nonces and rejects unverifiable HTTP 200s", () => {
  const step = registryStep("readback")!;
  const script = step.run!.split("<<'JS'\n")[1]!.split("\nJS")[0]!;
  const transport = `
    import assert from 'node:assert/strict';
    import { hash as fixtureHash } from 'node:crypto';
    import { readdirSync as fixtureReaddir, readFileSync as fixtureRead } from 'node:fs';
    const artifactSuffix = '-' + process.env.VERSION + '.tgz';
    const artifacts = new Map([['@southbrick/forge', fixtureRead(process.env.TARBALL)]]);
    for (const file of fixtureReaddir('platform-packed'))
      artifacts.set('@southbrick/' + file.slice('southbrick-'.length, -artifactSuffix.length), fixtureRead('platform-packed/' + file));
    const seen = new Set();
    globalThis.fetch = async (url, options) => {
      const parsed = new URL(url);
      const nonce = parsed.searchParams.get('nocache');
      assert.ok(nonce && !seen.has(nonce), 'every registry request needs a unique nonce');
      seen.add(nonce);
      assert.equal(new Headers(options.headers).get('cache-control'), 'no-cache');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal && !options.signal.aborted);
      const headers = new Headers();
      if (cacheStatus !== '-') headers.set('CF-Cache-Status', cacheStatus);
      if (age !== '-') headers.set('Age', age);
      const name = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent)[parsed.pathname.includes('/-/package/') ? 2 : 0];
      return Response.json(parsed.pathname.endsWith('/dist-tags') ? { next: process.env.VERSION } : {
        name, version: process.env.VERSION,
        dist: { integrity: 'sha512-' + fixtureHash('sha512', artifacts.get(name), 'base64'),
                attestations: { provenance: { predicateType: 'fixture' } } },
      }, { headers });
    };
  `;
  for (const [cache, age, pass] of [
    ["DYNAMIC", "-", true],
    ["MISS", "0", true],
    ["BYPASS", "-", true],
    ["HIT", "-", false],
    ["STALE", "-", false],
    ["UPDATING", "-", false],
    ["DYNAMIC", "2", false],
    ["DYNAMIC", "bad", false],
    ["DYNAMIC", "", false],
    ["-", "-", false],
    ["OTHER", "-", false],
  ] as const) {
    const headers = JSON.stringify([cache, age]);
    const input = "const [cacheStatus, age] = " + headers + ";\n";
    const output = Bun.spawnSync([process.execPath, "run", "-"], {
      stdin: Buffer.from(input + transport + script),
      env: { ...process.env, VERSION: version, TARBALL: tarball },
      cwd: registryCwd,
      timeout: 2_000,
    });
    const stderr = output.stderr.toString();
    expect(output.exitCode === 0, stderr || headers).toBe(pass);
    if (!pass) expect(stderr).toMatch(/cached|unproven registry response/);
  }
}, 15_000);

function fixture() {
  const statement = {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://slsa.dev/provenance/v1",
    subject: [
      {
        name: `pkg:npm/%40southbrick/forge@${version}`,
        digest: { sha512: hash("sha512", "reviewed archive") },
      },
    ],
    predicate: {
      buildDefinition: {
        externalParameters: {
          workflow: {
            repository,
            path: ".github/workflows/release.yml",
            ref: "refs/heads/main",
          },
        },
        resolvedDependencies: [
          {
            uri: `git+${repository}@refs/heads/main`,
            digest: { gitCommit: commit },
          },
        ],
      },
    },
  };
  const bundle = {
    predicateType: statement.predicateType,
    bundle: {
      dsseEnvelope: { payload: "" },
      verificationMaterial: {
        x509CertificateChain: { certificates: [{ rawBytes: certificate }] },
      },
    },
  };
  const platformStatement = structuredClone(statement);
  platformStatement.subject = [
    {
      name: `pkg:npm/${platformName.replace(/^@/, "%40")}@${version}`,
      digest: { sha512: platformDigest },
    },
  ];
  const platformBundle = structuredClone(bundle);
  const audit = {
    invalid: [] as unknown[],
    missing: [] as unknown[],
    verified: [
      {
        name: "@southbrick/forge",
        version,
        registry: "https://registry.npmjs.org",
        attestationBundles: [bundle],
      },
      {
        name: platformName,
        version,
        registry: "https://registry.npmjs.org",
        attestationBundles: [platformBundle],
      },
    ],
  };
  const identity = { version, commit, dirty: false };
  const lock = {
    packages: {
      "node_modules/@southbrick/forge": {
        version,
        integrity,
        resolved: `https://registry.npmjs.org/@southbrick/forge/-/forge-${version}.tgz`,
      },
      [`node_modules/${platformName}`]: {
        version,
        integrity: platformIntegrity,
        resolved: `https://registry.npmjs.org/${platformName}/-/forge-${platformKey}-${version}.tgz`,
      },
    },
  };
  const record = { ...identity, runId: "12345" };
  return {
    statement,
    bundle,
    platformStatement,
    platformBundle,
    audit,
    identity,
    lock,
    record,
  };
}
type Fixture = ReturnType<typeof fixture>;
const platformRoot = join(installedModules, platformName);
const activatedPath = join(installedDist, "bin", nativeExecutable);
const nodeEntryPath = join(installedDist, "bin", "forge.js");
const entryPath = join(installedModules, ".bin", "forge");
function writeEntry(
  active: boolean,
  omit: { sh?: boolean; ps1?: boolean } = {},
): void {
  mkdirSync(join(installedModules, ".bin"), { recursive: true });
  rmSync(entryPath, { force: true });
  if (process.platform === "win32") {
    const shInit = omit.sh
      ? ""
      : "forge_self=$0\ncase $forge_self in\n  */*) forge_dir=${forge_self%/*} ;;\n  *) forge_dir=. ;;\nesac\n";
    const sh = active
      ? `#!/bin/sh\n${shInit}forge_native="$forge_dir/../@southbrick/forge/dist/bin/forge-native.exe"\nif [ -f "$forge_native" ]; then\n  exec "$forge_native" "$@"\nfi\nbasedir=fixture\nexec node "$basedir/../@southbrick/forge/dist/bin/forge.js" "$@"\n`
      : "#!/bin/sh\nexec node forge.js\n";
    const cmd = active
      ? '@IF EXIST "%~dp0..\\@southbrick\\forge\\dist\\bin\\forge-native.exe" GOTO forge_native\r\n:forge_native\r\n@"%~dp0..\\@southbrick\\forge\\dist\\bin\\forge-native.exe" %*\r\n@ECHO off\r\nforge.js\r\n'
      : "@ECHO off\r\nforge.js\r\n";
    const ps1Init = omit.ps1
      ? ""
      : "$forge_dir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n";
    const ps1 = active
      ? `#!/usr/bin/env pwsh\n${ps1Init}$forge_native=Join-Path $forge_dir '..\\@southbrick\\forge\\dist\\bin\\forge-native.exe'\nif (Test-Path $forge_native) {\n  if ($MyInvocation.ExpectingInput) {\n    $input | & $forge_native $args\n  } else {\n    & $forge_native $args\n  }\n  exit $LASTEXITCODE\n}\n$basedir=fixture\nforge.js\n`
      : "#!/usr/bin/env pwsh\nforge.js\n";
    writeFileSync(entryPath, sh);
    writeFileSync(`${entryPath}.cmd`, cmd);
    writeFileSync(`${entryPath}.ps1`, ps1);
  } else symlinkSync(active ? activatedPath : nodeEntryPath, entryPath);
}
function moveEntryTarget(): void {
  if (process.platform === "win32") {
    for (const suffix of ["", ".cmd", ".ps1"]) {
      const file = `${entryPath}${suffix}`;
      writeFileSync(
        file,
        readFileSync(file, "utf8")
          .replaceAll(
            "dist\\bin\\forge-native.exe",
            "dist\\bin\\missing\\forge-native.exe",
          )
          .replaceAll(
            "dist/bin/forge-native.exe",
            "dist/bin/missing/forge-native.exe",
          ),
      );
    }
  } else {
    const wrong = join(installedDist, "bin", "wrong-native");
    writeFileSync(wrong, platformBinary);
    rmSync(entryPath, { force: true });
    symlinkSync(wrong, entryPath);
  }
}
function writeNativeLayout(): void {
  writeFileSync(
    join(platformRoot, "package.json"),
    JSON.stringify({ name: platformName, version }),
  );
  writeFileSync(join(platformRoot, nativeExecutable), platformBinary);
  writeFileSync(activatedPath, platformBinary);
  writeEntry(true);
}
const workflow = (f: Fixture) =>
  f.statement.predicate.buildDefinition.externalParameters.workflow;
const rows: [string, (f: Fixture) => void, string?][] = [
  ["accepted reviewed identity and workflow", () => {}],
  ["accepted recovery of original CI commit", () => {}, commit],
  ["wrong expected commit", () => {}, "c".repeat(40)],
  ["empty expected commit", () => {}, ""],
  [
    "accepted certificate bundle",
    (f) => {
      const material = f.bundle.bundle.verificationMaterial;
      Object.assign(material, {
        certificate: material.x509CertificateChain.certificates[0],
      });
      Reflect.deleteProperty(material, "x509CertificateChain");
    },
  ],
  [
    "wrong installed version",
    (f) => Object.assign(f.identity, { version: "other" }),
  ],
  [
    "wrong installed commit",
    (f) => Object.assign(f.identity, { commit: "c".repeat(40) }),
  ],
  ["dirty build", (f) => Object.assign(f.identity, { dirty: true })],
  [
    "local archive",
    (f) => {
      f.lock.packages["node_modules/@southbrick/forge"].resolved =
        "file:candidate.tgz";
    },
  ],
  [
    "record wrong commit",
    (f) => {
      f.record.commit = "c".repeat(40);
    },
  ],
  [
    "record wrong version",
    (f) => {
      f.record.version = "other";
    },
  ],
  [
    "record wrong run",
    (f) => {
      f.record.runId = "54321";
    },
  ],
  [
    "record missing",
    (f) => {
      Reflect.deleteProperty(f, "record");
    },
  ],
  [
    "substituted installed archive",
    (f) =>
      Object.assign(f.lock.packages["node_modules/@southbrick/forge"], {
        integrity: "sha512-other",
      }),
  ],
  [
    "substituted installed platform archive",
    (f) =>
      Object.assign(f.lock.packages[`node_modules/${platformName}`]!, {
        integrity: "sha512-other",
      }),
  ],
  [
    "missing installed platform package",
    () =>
      rmSync(join(installedModules, platformName), {
        recursive: true,
        force: true,
      }),
  ],
  [
    "unexpected installed platform package",
    () =>
      mkdirSync(join(installedModules, foreignPlatformName), {
        recursive: true,
      }),
  ],
  [
    "missing platform lock entry",
    (f) =>
      Reflect.deleteProperty(f.lock.packages, `node_modules/${platformName}`),
  ],
  [
    "substituted installed platform binary",
    () => writeFileSync(join(platformRoot, nativeExecutable), "foreign binary"),
  ],
  [
    "missing installed platform binary",
    () => rmSync(join(platformRoot, nativeExecutable), { force: true }),
  ],
  [
    "substituted activated native binary",
    () => writeFileSync(activatedPath, "foreign binary"),
  ],
  [
    "missing activated native binary",
    () => rmSync(activatedPath, { force: true }),
  ],
  ["entry target misses activated native", moveEntryTarget],
  ["entry remains on node", () => writeEntry(false)],
  [
    "entry shell launcher misses native directory init",
    () =>
      process.platform === "win32"
        ? writeEntry(true, { sh: true })
        : rmSync(entryPath, { force: true }),
  ],
  [
    "entry PowerShell launcher misses native directory init",
    () =>
      process.platform === "win32"
        ? writeEntry(true, { ps1: true })
        : rmSync(entryPath, { force: true }),
  ],
  ["verify mode leaves the package unexecuted", () => {}],
  [
    "missing platform provenance",
    (f) => {
      f.audit.verified = f.audit.verified.filter(
        (entry) => entry.name === "@southbrick/forge",
      );
    },
  ],
  [
    "foreign platform version",
    (f) => Object.assign(f.audit.verified[1]!, { version: "other" }),
  ],
  [
    "substituted platform attested archive",
    (f) => {
      f.platformStatement.subject[0]!.digest.sha512 = "c".repeat(128);
    },
  ],
  [
    "foreign platform subject",
    (f) =>
      Object.assign(f.platformStatement.subject[0]!, {
        name: "pkg:npm/other@1.0.0",
      }),
  ],
  [
    "foreign platform build commit",
    (f) => {
      f.platformStatement.predicate.buildDefinition.resolvedDependencies[0]!.digest.gitCommit =
        "c".repeat(40);
    },
  ],
  [
    "foreign platform signer with matching payload",
    (f) => {
      f.platformBundle.bundle.verificationMaterial.x509CertificateChain.certificates[0]!.rawBytes =
        foreignCertificate;
    },
  ],
  [
    "missing platform signing certificate",
    (f) => {
      f.platformBundle.bundle.verificationMaterial.x509CertificateChain.certificates =
        [];
    },
  ],
  ["missing provenance", (f) => Object.assign(f.audit, { verified: [] })],
  [
    "foreign package",
    (f) => Object.assign(f.audit.verified[0]!, { name: "other" }),
  ],
  [
    "foreign version",
    (f) => Object.assign(f.audit.verified[0]!, { version: "other" }),
  ],
  [
    "invalid signature",
    (f) => f.audit.invalid.push({ code: "EINTEGRITYSIGNATURE" }),
  ],
  [
    "missing signature",
    (f) => f.audit.missing.push({ name: "@southbrick/forge" }),
  ],
  [
    "foreign predicate",
    (f) => Object.assign(f.statement, { predicateType: "foreign" }),
  ],
  [
    "foreign repository",
    (f) =>
      Object.assign(workflow(f), {
        repository: "https://github.com/foreign/repo",
      }),
  ],
  [
    "foreign workflow",
    (f) => Object.assign(workflow(f), { path: ".github/workflows/other.yml" }),
  ],
  [
    "foreign ref",
    (f) => Object.assign(workflow(f), { ref: "refs/heads/other" }),
  ],
  [
    "foreign source commit",
    (f) => {
      f.statement.predicate.buildDefinition.resolvedDependencies[0]!.digest.gitCommit =
        "c".repeat(40);
    },
  ],
  [
    "substituted attested archive",
    (f) => {
      f.statement.subject[0]!.digest.sha512 = "c".repeat(128);
    },
  ],
  [
    "foreign subject",
    (f) =>
      Object.assign(f.statement.subject[0]!, { name: "pkg:npm/other@1.0.0" }),
  ],
  [
    "foreign signer with matching payload",
    (f) => {
      f.bundle.bundle.verificationMaterial.x509CertificateChain.certificates[0]!.rawBytes =
        foreignCertificate;
    },
  ],
  [
    "missing signing certificate",
    (f) => {
      f.bundle.bundle.verificationMaterial.x509CertificateChain.certificates =
        [];
    },
  ],
];
for (const [name, change, expectedCommit] of rows)
  test(`release readback: ${name}`, () => {
    const marker = join(dir, "executed");
    rmSync(marker, { force: true });
    const f = fixture();
    rmSync(installedModules, { recursive: true, force: true });
    mkdirSync(join(installedModules, platformName), { recursive: true });
    mkdirSync(join(installedDist, "bin"), { recursive: true });
    writeFileSync(join(installedDist, "package.json"), '{"type":"module"}');
    mkdirSync(join(dir, "node_modules", platformName), { recursive: true });
    writeNativeLayout();
    change(f);
    const recordPath = join(installedDist, "build.json");
    if (f.record) writeFileSync(recordPath, JSON.stringify(f.record));
    f.bundle.bundle.dsseEnvelope.payload = Buffer.from(
      JSON.stringify(f.statement),
    ).toString("base64");
    f.platformBundle.bundle.dsseEnvelope.payload = Buffer.from(
      JSON.stringify(f.platformStatement),
    ).toString("base64");
    const paths = [f.identity, f.audit, f.lock].map((value, index) => {
      const path =
        index === 0
          ? join(installedDist, "bin", "forge.js")
          : join(dir, `${index}.json`);
      writeFileSync(
        path,
        index === 0
          ? `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'ran'); process.stdout.write(${JSON.stringify(JSON.stringify(value))});`
          : JSON.stringify(value),
      );
      return path;
    });
    const bun = Bun.which("bun");
    if (!bun) throw new Error("Bun required for release policy tests");
    const out = Bun.spawnSync(
      [
        bun,
        resolve(import.meta.dirname, "../../../tools/release/readback.mjs"),
        ...paths,
        platformDir,
        name === "verify mode leaves the package unexecuted"
          ? "verify"
          : "native",
      ],
      {
        env: {
          ...process.env,
          VERSION: version,
          GITHUB_SHA: name.startsWith("accepted recovery")
            ? "c".repeat(40)
            : commit,
          EXPECTED_COMMIT: expectedCommit,
          CI_RUN: "12345",
          TARBALL: tarball,
        },
        timeout: 10_000,
      },
    );
    const verifyOnly = name === "verify mode leaves the package unexecuted";
    expect(out.exitCode === 0, out.stderr.toString()).toBe(
      name.startsWith("accepted") || verifyOnly,
    );
    expect(existsSync(marker)).toBe(
      !verifyOnly &&
        (name.startsWith("accepted") ||
          name.startsWith("wrong installed") ||
          name === "dirty build"),
    );
    if (name.startsWith("accepted"))
      expect(out.stdout.toString()).toContain('"runId":"12345"');
    if (name === "missing installed platform binary") {
      const stderr = out.stderr.toString();
      expect(stderr).toContain(
        relative(
          dirname(installedModules),
          join(platformRoot, nativeExecutable),
        ),
      );
      expect(stderr).not.toContain(installedModules);
      expect(stderr).not.toContain(dir);
    }
    if (
      name.startsWith("record ") ||
      name === "substituted installed archive" ||
      name === "local archive"
    ) {
      const source = readFileSync(
        resolve(import.meta.dirname, "../../../tools/release/readback.mjs"),
        "utf8",
      );
      const removed = name.startsWith("record ")
        ? source.replace(
            /assert\.deepEqual\(\s*installedOp\(resolve\(dirname\(bin\), "\.\.\/build\.json"\), read\),[\s\S]*?\);/,
            "",
          )
        : name === "local archive"
          ? source.replace(
              /assert\.equal\(\s*installed\.resolved,[\s\S]*?\);/,
              "",
            )
          : source.replace("assert.equal(installed.integrity, integrity);", "");
      expect(removed).not.toBe(source);
      const mutant = join(dir, "guard-removed.mjs");
      writeFileSync(mutant, removed);
      const unguarded = Bun.spawnSync(
        [bun, mutant, ...paths, platformDir, "native"],
        {
          env: {
            ...process.env,
            VERSION: version,
            GITHUB_SHA: commit,
            CI_RUN: "12345",
            TARBALL: tarball,
          },
          timeout: 10_000,
        },
      );
      expect(unguarded.exitCode, unguarded.stderr.toString()).toBe(0);
      expect(existsSync(marker)).toBe(true);
    }
  }, 15_000);

function bunxShebang(
  binPath: string,
  launcher: string,
  flags = 0xab37,
): Buffer {
  const binBytes = Buffer.from(binPath, "utf16le");
  const launcherBytes = Buffer.from(launcher, "utf16le");
  const trailer = Buffer.alloc(10);
  trailer.writeUInt32LE(binBytes.length, 0);
  trailer.writeUInt32LE(launcherBytes.length, 4);
  trailer.writeUInt16LE(flags, 8);
  return Buffer.concat([
    binBytes,
    Buffer.from([0x22, 0x00, 0x00, 0x00]),
    launcherBytes,
    trailer,
  ]);
}

function bunxDirect(binPath: string, flags = 0xab30): Buffer {
  const trailer = Buffer.alloc(6);
  trailer.writeUInt16LE(0x22, 0);
  trailer.writeUInt16LE(0, 2);
  trailer.writeUInt16LE(flags, 4);
  return Buffer.concat([Buffer.from(binPath, "utf16le"), trailer]);
}

if (process.platform === "win32") {
  const bunRows: [string, () => void, boolean][] = [
    ["accepted bun launcher", () => {}, true],
    [
      "missing bun launcher exe",
      () => rmSync(`${entryPath}.exe`, { force: true }),
      false,
    ],
    [
      "missing bun launcher metadata",
      () => rmSync(`${entryPath}.bunx`, { force: true }),
      false,
    ],
    [
      "stock bun launcher remains on node",
      () =>
        writeFileSync(
          `${entryPath}.bunx`,
          bunxShebang("@southbrick\\forge\\dist\\bin\\forge.js", "node "),
        ),
      false,
    ],
    [
      "bun launcher points elsewhere",
      () =>
        writeFileSync(
          `${entryPath}.bunx`,
          bunxDirect("@southbrick\\forge\\dist\\bin\\other.exe"),
        ),
      false,
    ],
    [
      "bun launcher truncated",
      () => writeFileSync(`${entryPath}.bunx`, Buffer.alloc(6)),
      false,
    ],
    [
      "bun launcher unknown version",
      () =>
        writeFileSync(
          `${entryPath}.bunx`,
          bunxDirect(
            "@southbrick\\forge\\dist\\bin\\forge-native.exe",
            2738 << 4,
          ),
        ),
      false,
    ],
    [
      "bun install with only npm shims",
      () => {
        rmSync(`${entryPath}.exe`, { force: true });
        rmSync(`${entryPath}.bunx`, { force: true });
        writeEntry(true);
      },
      false,
    ],
  ];
  for (const [name, mutate, pass] of bunRows)
    test(`release readback (Windows Bun): ${name}`, () => {
      const f = fixture();
      rmSync(installedModules, { recursive: true, force: true });
      mkdirSync(join(installedModules, platformName), { recursive: true });
      mkdirSync(join(installedDist, "bin"), { recursive: true });
      mkdirSync(join(installedModules, ".bin"), { recursive: true });
      writeFileSync(join(installedDist, "package.json"), '{"type":"module"}');
      writeFileSync(join(dirname(installedModules), "bun.lock"), "{}");
      writeFileSync(
        join(platformRoot, "package.json"),
        JSON.stringify({ name: platformName, version }),
      );
      writeFileSync(join(platformRoot, nativeExecutable), platformBinary);
      writeFileSync(activatedPath, platformBinary);
      writeFileSync(`${entryPath}.exe`, "stub");
      writeFileSync(
        `${entryPath}.bunx`,
        bunxDirect("@southbrick\\forge\\dist\\bin\\forge-native.exe"),
      );
      mutate();
      writeFileSync(
        join(installedDist, "build.json"),
        JSON.stringify(f.record),
      );
      f.bundle.bundle.dsseEnvelope.payload = Buffer.from(
        JSON.stringify(f.statement),
      ).toString("base64");
      f.platformBundle.bundle.dsseEnvelope.payload = Buffer.from(
        JSON.stringify(f.platformStatement),
      ).toString("base64");
      const entryJs = join(installedDist, "bin", "forge.js");
      writeFileSync(
        entryJs,
        `process.stdout.write(${JSON.stringify(JSON.stringify(f.identity))});`,
      );
      const auditPath = join(dir, "bun-audit.json");
      const lockPath = join(dir, "bun-lock.json");
      writeFileSync(auditPath, JSON.stringify(f.audit));
      writeFileSync(lockPath, JSON.stringify(f.lock));
      const bun = Bun.which("bun");
      if (!bun) throw new Error("Bun required for release policy tests");
      const out = Bun.spawnSync(
        [
          bun,
          resolve(import.meta.dirname, "../../../tools/release/readback.mjs"),
          entryJs,
          auditPath,
          lockPath,
          platformDir,
          "native",
        ],
        {
          env: {
            ...process.env,
            VERSION: version,
            GITHUB_SHA: commit,
            CI_RUN: "12345",
            TARBALL: tarball,
          },
          timeout: 10_000,
        },
      );
      expect(out.exitCode === 0, out.stderr.toString()).toBe(pass);
      if (name === "bun launcher points elsewhere") {
        const output = `${out.stdout.toString()}\n${out.stderr.toString()}`;
        expect(output).not.toContain(installedModules);
        expect(output).not.toContain(dir);
      }
    }, 15_000);
}
