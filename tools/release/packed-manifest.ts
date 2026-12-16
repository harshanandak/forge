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
const installScripts = ["preinstall", "install", "postinstall", "prepare"];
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
  const text = readFileSync(file, "utf8");
  const manifest = manifestObject(text);
  if ("optionalDependencies" in manifest)
    invalid("optionalDependencies already exists");
  const version = exact(manifest);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = /(?:\r?\n)([ \t]+)"[^"\r\n]+"\s*:/.exec(text)?.[1] ?? "  ";
  const close = text.search(/\}\s*$/);
  if (close < 0) invalid("package.json does not end with an object");
  const beforeClose = text.slice(0, close);
  const trailing = /\s*$/.exec(beforeClose)?.[0] ?? "";
  const content = beforeClose.slice(0, beforeClose.length - trailing.length);
  const entries = Object.entries(packedOptionalDependencies(version)).map(
    ([name, pinned], index, all) =>
      `${indent}${indent}${JSON.stringify(name)}: ${JSON.stringify(pinned)}${index + 1 === all.length ? "" : ","}`,
  );
  const comma = content.trimEnd().endsWith("{") ? "" : ",";
  if (!/\r|\n/.test(content)) {
    const compact = Object.entries(packedOptionalDependencies(version)).map(
      ([name, pinned]) => `${JSON.stringify(name)}:${JSON.stringify(pinned)}`,
    );
    writeFileSync(
      file,
      `${content}${comma}"optionalDependencies":{${compact.join(",")}}${trailing}${text.slice(close)}`,
    );
    return;
  }
  const inserted = [
    `${indent}"optionalDependencies": {`,
    ...entries,
    `${indent}}`,
  ];
  writeFileSync(
    file,
    `${content}${comma}${newline}${inserted.join(newline)}${trailing}${text.slice(close)}`,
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
  if (manifest.name !== "forge-workflow")
    invalid("package name does not match");
  const version = exact(manifest);
  const optional = objectField(manifest, "optionalDependencies");
  for (const key of Object.keys(nativeTargets)) {
    const name = nativeTarget(key).package;
    if (!(name in optional)) invalid(`optionalDependencies is missing ${name}`);
    if (optional[name] !== version)
      invalid(`optionalDependencies does not exactly pin ${name}`);
  }
  const expected = new Set(
    Object.keys(nativeTargets).map((key) => nativeTarget(key).package),
  );
  for (const name of Object.keys(optional))
    if (!expected.has(name))
      invalid(`optionalDependencies has unexpected package ${name}`);
  const scripts = manifest.scripts;
  if (scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
    for (const script of installScripts)
      if (script in scripts) invalid(`install script is forbidden: ${script}`);
  }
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
