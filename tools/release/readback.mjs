import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash, X509Certificate } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const [bin, auditFile, lockFile, platformDir] = process.argv.slice(2);
const {
  VERSION: version,
  EXPECTED_COMMIT: commit = process.env.GITHUB_SHA,
  TARBALL: tarball,
  CI_RUN: runId,
} = process.env;
assert.match(commit ?? "", /^[a-f0-9]{40}$/);
assert.ok(platformDir);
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
assert.ok(existsSync(join(modules, platformName)));
for (const file of files)
  if (file !== platformFile)
    assert.ok(!existsSync(join(modules, packageNameForFile(file))));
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
  read(resolve(dirname(bin), "../build.json")),
  { version, commit, dirty: false, runId },
  "installed build identity record must match the reviewed CI run",
);
// Check the approved bytes and signer before executing the installed package.
const args = [bin, "--version", "--json"];
const options = { timeout: 30_000, windowsHide: true };
const identity = JSON.parse(execFileSync(process.execPath, args, options));
assert.deepEqual(identity, { version, commit, dirty: false });
console.log(
  JSON.stringify({
    ...identity,
    runId,
    integrity,
    platform: platformName,
    platformIntegrity,
    node: process.version,
    bin: resolve(bin),
  }),
);
