import { readFileSync, writeFileSync } from "node:fs";
import {
  failureText,
  nativeTarget,
  nativeTargets,
  tarEntries,
} from "./native-packages.ts";

const prefix = "native package: packed manifest";
const exactVersion =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const installScripts = ["preinstall", "install", "prepare"];
const packedPostinstall = "node dist/bin/install-native.js";
const forbiddenDependencyFields = [
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
];

function invalid(message: string): never {
  throw new Error(`${prefix}: ${message}`);
}

function manifestObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalid("package.json is not JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid("package.json is not an object");
  return value as Record<string, unknown>;
}

function exact(manifest: Record<string, unknown>): string {
  const version = manifest.version;
  if (typeof version !== "string" || !exactVersion.test(version))
    invalid("version is not exact");
  return version;
}

export function packedOptionalDependencies(
  version: string,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(nativeTargets).map((key) => [
      nativeTarget(key).package,
      version,
    ]),
  );
}

export function addPackedManifest(file: string): void {
  const manifest = manifestObject(readFileSync(file, "utf8"));
  if ("optionalDependencies" in manifest)
    invalid("optionalDependencies already exists");
  const current = manifest.scripts;
  if (
    current !== undefined &&
    (!current || typeof current !== "object" || Array.isArray(current))
  )
    invalid("scripts is not an object");
  const scripts = {
    ...(current as Record<string, unknown> | undefined),
    postinstall: packedPostinstall,
  };
  const optionalDependencies = packedOptionalDependencies(exact(manifest));
  writeFileSync(
    file,
    `${JSON.stringify({ ...manifest, scripts, optionalDependencies }, null, 2)}\n`,
  );
}

function objectField(
  manifest: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  const value = manifest[field];
  if (value === undefined) invalid(`${field} is missing`);
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(`${field} is not an object`);
  return value as Record<string, unknown>;
}

export function checkPackedManifest(tarball: string): void {
  const packed = tarEntries(readFileSync(tarball)).get("package/package.json");
  if (!packed) invalid("missing package/package.json");
  const manifest = manifestObject(packed.data.toString("utf8"));
  if (manifest.name !== "@southbrick/forge")
    invalid("package name does not match");
  const version = exact(manifest);
  const optional = objectField(manifest, "optionalDependencies");
  const expected = packedOptionalDependencies(version);
  for (const name of Object.keys(expected)) {
    if (!(name in optional)) invalid(`optionalDependencies is missing ${name}`);
    if (optional[name] !== version)
      invalid(`optionalDependencies does not exactly pin ${name}`);
  }
  for (const name of Object.keys(optional))
    if (!Object.hasOwn(expected, name))
      invalid(`optionalDependencies has unexpected package ${name}`);
  const scripts = manifest.scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts))
    invalid("scripts is missing");
  const entries = scripts as Record<string, unknown>;
  for (const script of installScripts)
    if (script in entries) invalid(`install script is forbidden: ${script}`);
  if (entries.postinstall !== packedPostinstall)
    invalid("postinstall does not exactly run install-native.js");
  const publishConfig = objectField(manifest, "publishConfig");
  if (publishConfig.access !== "public")
    invalid("publishConfig must set public access");
  for (const field of forbiddenDependencyFields)
    if (field in manifest) invalid(`dependency field is forbidden: ${field}`);
}

if (import.meta.main) {
  try {
    const [action, input] = process.argv.slice(2);
    if (action === "add" && input) {
      addPackedManifest(input);
    } else if (action === "check" && input) {
      checkPackedManifest(input);
      console.log("packed manifest ok");
    } else {
      invalid("usage: packed-manifest.ts add <package.json> | check <tarball>");
    }
  } catch (error) {
    console.error(failureText(error));
    process.exitCode = 1;
  }
}
