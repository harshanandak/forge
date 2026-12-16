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
const platformFile = `forge-workflow-${process.platform}-${process.arch}${suffix}`;
assert.ok(files.includes(platformFile));
const platformName = platformFile.slice(0, -suffix.length);
const platformDigest = hash(
  "sha512",
  readFileSync(join(platformDir, platformFile)),
);
const platformIntegrity =
  "sha512-" + Buffer.from(platformDigest, "hex").toString("base64");
const lockPackages = read(lockFile).packages;
const installed = lockPackages["node_modules/forge-workflow"];
assert.equal(installed.version, version);
assert.equal(installed.integrity, integrity);
assert.equal(
  installed.resolved,
  `https://registry.npmjs.org/forge-workflow/-/forge-workflow-${version}.tgz`,
);
const platform = lockPackages[`node_modules/${platformName}`];
assert.equal(
  `${platform.version} ${platform.integrity} ${platform.resolved}`,
  `${version} ${platformIntegrity} https://registry.npmjs.org/${platformName}/-/${platformFile}`,
);
const modules = join(dirname(lockFile), "node_modules");
assert.ok(existsSync(join(modules, platformName)));
for (const file of files)
  if (file !== platformFile)
    assert.ok(!existsSync(join(modules, file.slice(0, -suffix.length))));
const audit = read(auditFile);
assert.deepEqual(audit.invalid, []);
assert.deepEqual(audit.missing, []);
// npm supplies these bundles only after cryptographic signature/attestation verification.
const verified = audit.verified.filter((p) => p.name === "forge-workflow");
assert.equal(verified.length, 1);
assert.equal(verified[0].version, version);
assert.equal(new URL(verified[0].registry).href, "https://registry.npmjs.org/");
const type = "https://slsa.dev/provenance/v1";
const attestations = verified[0].attestationBundles;
const bundles = attestations.filter((b) => b.predicateType === type);
assert.equal(bundles.length, 1);
const { bundle } = bundles[0];
const payload = bundle.dsseEnvelope.payload;
const statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
assert.equal(statement._type, "https://in-toto.io/Statement/v1");
assert.equal(statement.predicateType, type);
const purl = `pkg:npm/forge-workflow@${encodeURIComponent(version)}`;
const subject = { name: purl, digest: { sha512: digest } };
assert.deepEqual(statement.subject, [subject]);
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
const pv = audit.verified.filter((p) => p.name === platformName);
assert.equal(pv.length, 1);
assert.equal(pv[0].version, version);
assert.equal(new URL(pv[0].registry).href, "https://registry.npmjs.org/");
const pb = pv[0].attestationBundles.filter((b) => b.predicateType === type);
assert.equal(pb.length, 1);
const ps = JSON.parse(
  Buffer.from(pb[0].bundle.dsseEnvelope.payload, "base64").toString("utf8"),
);
assert.equal(ps._type, "https://in-toto.io/Statement/v1");
assert.equal(ps.predicateType, type);
assert.deepEqual(ps.subject, [
  {
    name: `pkg:npm/${platformName}@${encodeURIComponent(version)}`,
    digest: { sha512: platformDigest },
  },
]);
assert.deepEqual(
  ps.predicate.buildDefinition,
  statement.predicate.buildDefinition,
);
const pm = pb[0].bundle.verificationMaterial;
const pd = (pm.certificate ?? pm.x509CertificateChain.certificates[0]).rawBytes;
assert.equal(
  new X509Certificate(Buffer.from(pd, "base64")).subjectAltName,
  signer,
);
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
