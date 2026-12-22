import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash, X509Certificate } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, win32 } from "node:path";
import { gunzipSync } from "node:zlib";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const redactedError = (raw, pairs) => {
  const redact = (text) => {
    if (typeof text !== "string") return "";
    let out = text;
    for (const [spelling, label] of pairs)
      if (typeof spelling === "string" && spelling !== "")
        out = out.split(spelling).join(label);
    return out;
  };
  const clean = new Error(redact(raw?.message ?? String(raw)));
  if (!(raw instanceof Error)) return clean;
  clean.name = raw.name;
  if (typeof raw.stack === "string") clean.stack = redact(raw.stack);
  for (const key of ["errno", "code", "syscall", "status", "signal"])
    if (raw[key] !== undefined) clean[key] = raw[key];
  return clean;
};
const [bin, auditFile, lockFile, platformDir, phase] = process.argv.slice(2);
const {
  VERSION: version,
  EXPECTED_COMMIT: commit = process.env.GITHUB_SHA,
  TARBALL: tarball,
  CI_RUN: runId,
} = process.env;
assert.match(commit ?? "", /^[a-f0-9]{40}$/);
assert.ok(platformDir);
assert.ok(phase === "verify" || phase === "native");
const digest = hash("sha512", readFileSync(tarball));
const integrity = "sha512-" + Buffer.from(digest, "hex").toString("base64");
const suffix = `-${version}.tgz`;
const files = readdirSync(platformDir).sort();
assert.ok(files.length === 5 && files.every((file) => file.endsWith(suffix)));
const packageName = "@southbrick/forge";
const platformSuffix = `${process.platform}-${process.arch}`;
const platformName = `${packageName}-${platformSuffix}`;
const platformFile = `southbrick-forge-${platformSuffix}${suffix}`;
const packageNameForFile = (file) => {
  assert.ok(file.startsWith("southbrick-forge-") && file.endsWith(suffix));
  return `@southbrick/${file.slice("southbrick-".length, -suffix.length)}`;
};
assert.ok(files.includes(platformFile));
const platformDigest = hash(
  "sha512",
  readFileSync(join(platformDir, platformFile)),
);
const platformIntegrity =
  "sha512-" + Buffer.from(platformDigest, "hex").toString("base64");
const executable =
  process.platform === "win32" ? "forge-native.exe" : "forge-native";
const tarEntry = (file, wanted) => {
  const archive = basename(file);
  let failure, tar;
  try {
    tar = gunzipSync(readFileSync(file));
  } catch (error) {
    failure = error;
  }
  if (failure !== undefined) {
    const detail = failure?.code ?? failure?.name;
    const cause = redactedError(failure, [
      [failure?.path, archive],
      [failure?.dest, archive],
      [file, archive],
    ]);
    throw new Error(
      `approved platform archive unreadable: ${archive}` +
        (detail === undefined ? "" : ` (${detail})`),
      { cause },
    );
  }
  for (let offset = 0; offset + 512 <= tar.length && tar[offset] !== 0;) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.toString("utf8", 0, 100).split("\0")[0];
    const size = Number.parseInt(header.toString("utf8", 124, 136), 8);
    const start = offset + 512;
    assert.ok(Number.isSafeInteger(size) && start + size <= tar.length);
    if (name === wanted) return tar.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  assert.fail(`approved platform archive is missing ${wanted}`);
};
const approvedBinaryDigest = hash(
  "sha512",
  tarEntry(join(platformDir, platformFile), `package/${executable}`),
);
const lockPackages = read(lockFile).packages;
const installed = lockPackages[`node_modules/${packageName}`];
assert.equal(installed.version, version);
assert.equal(installed.integrity, integrity);
assert.equal(
  installed.resolved,
  `https://registry.npmjs.org/${packageName}/-/forge-${version}.tgz`,
);
const platform = lockPackages[`node_modules/${platformName}`];
assert.equal(
  `${platform.version} ${platform.integrity} ${platform.resolved}`,
  `${version} ${platformIntegrity} https://registry.npmjs.org/${platformName}/-/forge-${platformSuffix}-${version}.tgz`,
);
const modules = resolve(dirname(bin), "../../../..");
const packageRoot = resolve(dirname(bin), "../..");
const platformCandidates = [join(packageRoot, "node_modules", platformName)];
for (let folder = dirname(packageRoot); ; folder = dirname(folder)) {
  if (basename(folder) === "node_modules")
    platformCandidates.push(join(folder, platformName));
  if (dirname(folder) === folder) break;
}
const platformRoot = platformCandidates.find(existsSync);
assert.ok(platformRoot);
const installRoot = dirname(modules);
const installedOp = (file, op) => {
  const target = relative(installRoot, file);
  let failure;
  try {
    return op(file);
  } catch (error) {
    failure = error;
  }
  const detail =
    failure?.code ?? failure?.status ?? failure?.signal ?? failure?.name;
  const cause = redactedError(failure, [
    [failure?.path, target],
    [failure?.dest, target],
    [file, target],
    [installRoot, ""],
  ]);
  throw new Error(
    `installed package proof failed: ${target}` +
      (detail === undefined || detail === null ? "" : ` (${detail})`),
    { cause },
  );
};
for (const file of files)
  if (file !== platformFile)
    assert.ok(!existsSync(join(modules, packageNameForFile(file))));
const installedPlatform = installedOp(join(platformRoot, "package.json"), read);
assert.equal(installedPlatform.name, platformName);
assert.equal(installedPlatform.version, version);
assert.equal(
  hash("sha512", installedOp(join(platformRoot, executable), readFileSync)),
  approvedBinaryDigest,
);
const audit = read(auditFile);
assert.deepEqual(audit.invalid, []);
assert.deepEqual(audit.missing, []);
// npm supplies these bundles only after cryptographic signature/attestation verification.
function assertAttested(name, sha512) {
  const verified = audit.verified.filter((p) => p.name === name);
  assert.equal(verified.length, 1);
  assert.equal(verified[0].version, version);
  assert.equal(
    new URL(verified[0].registry).href,
    "https://registry.npmjs.org/",
  );
  const type = "https://slsa.dev/provenance/v1";
  const attestations = verified[0].attestationBundles;
  const bundles = attestations.filter((b) => b.predicateType === type);
  assert.equal(bundles.length, 1);
  const { bundle } = bundles[0];
  const payload = bundle.dsseEnvelope.payload;
  const statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  assert.equal(statement._type, "https://in-toto.io/Statement/v1");
  assert.equal(statement.predicateType, type);
  const purl = `pkg:npm/${name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(version)}`;
  assert.deepEqual(statement.subject, [{ name: purl, digest: { sha512 } }]);
  const repo = "https://github.com/harshanandak/forge";
  const path = ".github/workflows/release.yml",
    ref = "refs/heads/main";
  const definition = statement.predicate.buildDefinition;
  assert.deepEqual(definition.externalParameters.workflow, {
    repository: repo,
    path,
    ref,
  });
  const source = { uri: `git+${repo}@${ref}`, digest: { gitCommit: commit } };
  assert.deepEqual(definition.resolvedDependencies, [source]);
  const { certificate, x509CertificateChain } = bundle.verificationMaterial;
  const der = (certificate ?? x509CertificateChain.certificates[0]).rawBytes;
  const signer = new X509Certificate(Buffer.from(der, "base64")).subjectAltName;
  assert.equal(signer, `URI:${repo}/${path}@${ref}`);
}
assertAttested(packageName, digest);
assertAttested(platformName, platformDigest);
assert.deepEqual(
  installedOp(resolve(dirname(bin), "../build.json"), read),
  { version, commit, dirty: false, runId },
  "installed build identity record must match the reviewed CI run",
);
// Check the approved bytes and signer before executing the installed package.
const activated = join(dirname(bin), executable);
const proof = {
  version,
  commit,
  dirty: false,
  runId,
  integrity,
  platform: platformName,
  platformIntegrity,
  node: process.version,
  bin: relative(installRoot, resolve(bin)),
  phase,
};
if (phase === "verify") console.log(JSON.stringify(proof));
else {
  assert.equal(
    hash("sha512", installedOp(activated, readFileSync)),
    approvedBinaryDigest,
  );
  const entry = join(modules, ".bin", "forge");
  if (process.platform === "win32") {
    const isBun =
      existsSync(join(installRoot, "bun.lock")) ||
      existsSync(join(installRoot, "bun.lockb"));
    if (isBun) {
      assert.ok(
        installedOp(`${entry}.exe`, (file) => lstatSync(file).isFile()),
        "installed bun forge launcher is missing",
      );
      const data = installedOp(`${entry}.bunx`, readFileSync);
      assert.ok(
        data.length >= 8 && data.length % 2 === 0,
        "installed bun forge launcher is invalid",
      );
      assert.equal(
        data.readUInt16LE(data.length - 2),
        2739 << 4,
        "installed bun forge launcher is not a direct native target",
      );
      const binLen = data.length - 6;
      assert.equal(
        data.readUInt16LE(binLen),
        0x22,
        "installed bun forge launcher terminator missing",
      );
      assert.equal(
        data.readUInt16LE(binLen + 2),
        0,
        "installed bun forge launcher terminator missing",
      );
      const target = data.subarray(0, binLen).toString("utf16le");
      assert.ok(
        target.length > 0 && !/^[\\/]|["\0]/.test(target),
        "installed bun forge launcher target is invalid",
      );
      const base = win32.dirname(win32.dirname(entry));
      assert.ok(
        win32.resolve(base, target).toLowerCase() ===
          win32.resolve(activated).toLowerCase(),
        "installed bun forge launcher does not target the activated native binary",
      );
    } else {
      const target = win32.relative(win32.dirname(entry), activated);
      const forward = target.replaceAll("\\", "/");
      const shims = [
        [
          "",
          [
            `forge_native="$forge_dir/${forward}"`,
            '  exec "$forge_native" "$@"',
          ],
          "exec node",
          ["  */*) forge_dir=${forge_self%/*} ;;", "  *) forge_dir=. ;;"],
        ],
        [
          ".cmd",
          [
            `@IF EXIST "%~dp0${target}" GOTO forge_native`,
            `@"%~dp0${target}" %*`,
          ],
          "@ECHO off",
          [],
        ],
        [
          ".ps1",
          [
            `$forge_native=Join-Path $forge_dir '${target}'`,
            "    & $forge_native $args",
          ],
          "$basedir=",
          ["$forge_dir=Split-Path $MyInvocation.MyCommand.Definition -Parent"],
        ],
      ];
      for (const [suffix, patterns, fallback, init] of shims) {
        const text = installedOp(`${entry}${suffix}`, (file) =>
          readFileSync(file, "utf8"),
        );
        const lines = text.split(/\r?\n/);
        for (const pattern of init) {
          assert.ok(lines.includes(pattern));
          assert.ok(text.indexOf(pattern) < text.indexOf(patterns[0]));
        }
        for (const pattern of patterns) assert.ok(lines.includes(pattern));
        assert.ok(text.indexOf(patterns[0]) < text.indexOf(fallback));
      }
    }
  } else {
    assert.ok(
      installedOp(entry, (file) => lstatSync(file).isSymbolicLink()),
      "installed forge entry is not a symbolic link",
    );
    assert.ok(
      installedOp(entry, realpathSync) === installedOp(activated, realpathSync),
      "installed forge entry does not resolve to the activated native binary",
    );
  }
  const options = { timeout: 30_000, windowsHide: true };
  const identity = JSON.parse(
    installedOp(bin, (file) =>
      execFileSync(process.execPath, [file, "--version", "--json"], options),
    ),
  );
  assert.deepEqual(identity, { version, commit, dirty: false });
  console.log(JSON.stringify({ ...proof, ...identity }));
}
