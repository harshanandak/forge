import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkNative,
  failureText,
  nativeTarget,
  nativeTargets,
  packBasename,
  tarEntries,
} from "./native-packages.ts";
import { checkPackedManifest } from "./packed-manifest.ts";

const prefix = "native package: platform packages";
const flags = "--provenance --tag next --access public --ignore-scripts";
function invalid(message: string): never {
  throw new Error(`${prefix}: ${message}`);
}
const targetKeys = Object.keys(nativeTargets);

function versionIn(bytes: Buffer): string {
  const data = tarEntries(bytes).get("package/package.json")!.data;
  return (JSON.parse(data.toString("utf8")) as { version: string }).version;
}
function rows(folder: string) {
  const entries = readdirSync(folder, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile()))
    invalid("unexpected artifact file");
  const names = entries.map((entry) => entry.name);
  const found = targetKeys.map((key) => {
    const spec = nativeTarget(key);
    const matches = names.filter(
      (name) =>
        name.startsWith(`${packBasename(spec.package)}-`) &&
        name.endsWith(".tgz"),
    );
    if (matches.length !== 1)
      invalid(`expected one tarball for ${spec.package}`);
    const file = matches[0]!;
    const path = join(folder, file);
    const bytes = readFileSync(path);
    return {
      key,
      file,
      path,
      name: spec.package,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    };
  });
  if (entries.length !== targetKeys.length) invalid("unexpected artifact file");
  return found;
}
type Row = ReturnType<typeof rows>[number];
function digestRows(found: Row[]): string {
  const input = found.map((row) => `${row.sha256}  ${row.file}\n`).join("");
  return createHash("sha256").update(input).digest("hex");
}
function checkedRows(found: Row[]) {
  return found.map((row) => {
    const version = versionIn(readFileSync(row.path));
    checkNative(row.key, row.path, version);
    return { ...row, version };
  });
}
type CheckedRow = ReturnType<typeof checkedRows>[number];
function approvedRows(folder: string, approved: string): CheckedRow[] {
  if (!/^[a-f0-9]{64}$/.test(approved)) invalid("approved digest is invalid");
  const found = rows(folder);
  if (digestRows(found) !== approved) invalid("approved digest mismatch");
  return checkedRows(found);
}
export function verifyPlatformPackages(
  folder: string,
  mainTarball: string,
): string {
  checkPackedManifest(mainTarball);
  const version = versionIn(readFileSync(mainTarball));
  const found = rows(folder);
  for (const row of checkedRows(found))
    if (row.version !== version)
      invalid(`version does not match for ${row.name}`);
  return digestRows(found);
}

const registry = () =>
  (process.env.NPM_CONFIG_REGISTRY ?? "https://registry.npmjs.org").replace(
    /\/$/,
    "",
  );
async function get(path: string, name: string): Promise<Response> {
  const response = await fetch(`${registry()}${path}?nocache=${randomUUID()}`, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { "Cache-Control": "no-cache" },
  }).catch(() => undefined);
  if (!response) invalid(`registry read failed for ${name}`);
  return response;
}
const npmCode = /^npm error code ((?:E[A-Z0-9_]+|ERR_[A-Z0-9_]+))\r?$/m;
const npmHttp = /^npm error ([45]\d{2})(?:\s|$)/m;
const npmAuthEntry =
  /(?:(?<![^\s"'([{<])\/\/[^\s]*?:|:)?(?<![A-Za-z0-9_])_(?:authToken|auth|password)[ \t]*=[ \t]*(?:"(?:\\.|[^"\\\r\n])*(?:"|(?=\r?\n)|$)|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r?\n)|$)|(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+)?\S+)/g;
const npmAuthEnvEntry =
  /(?<![A-Za-z0-9_])npm_config__(?:authToken|auth|password)[ \t]*=[ \t]*(?:"(?:\\.|[^"\\\r\n])*(?:"|(?=\r?\n)|$)|'(?:\\.|[^'\\\r\n])*(?:'|(?=\r?\n)|$)|(?:Bearer[ \t]+)?\S+)/gi;
export function npmDetail(error: unknown): string {
  const { status, signal, stdout, stderr } = error as {
    status?: number | null;
    signal?: string | null;
    stdout?: Buffer;
    stderr?: Buffer;
  };
  const text = (output: Buffer | undefined) => output?.toString("utf8") ?? "";
  const errorText = text(stderr);
  const outputText = text(stdout);
  const output = `${errorText}\n${outputText}`;
  const code = npmCode.exec(output)?.[1];
  const http = npmHttp.exec(output)?.[1];
  const outcome = [
    typeof status === "number" ? `exit ${status}` : undefined,
    signal ? `signal ${signal}` : undefined,
  ].filter((part): part is string => part !== undefined);
  const detail = code ? `code ${code}` : http ? `http ${http}` : undefined;
  if (detail) return [detail, ...outcome].join(" ");
  const fallback = outcome.length
    ? outcome.join(" ")
    : `exit ${status ?? "unknown"}`;
  const redacted = (errorText.trim() ? errorText : outputText)
    .replace(npmAuthEntry, "[redacted]")
    .replace(npmAuthEnvEntry, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "[redacted]")
    .replace(/\bnpm_[A-Za-z0-9]+\b/g, "[redacted]")
    .replace(
      /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
      "[redacted]",
    )
    .replace(/(?<![^\s([{<"'=,;`>|])[a-z]:[\\/][^\r\n]*/gi, "[path]")
    .replace(
      /(?<![^\s([{<"'=,;`>|])\/(?:[^\s/()[\]{}"'`<>]+\/)+[^\s/()[\]{}"'`<>]+/g,
      "[path]",
    );
  const lines = redacted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const npmLines = lines.filter((line) => line.startsWith("npm error"));
  const preferred = npmLines.length ? npmLines : lines;
  const chosen: string[] = [];
  let size = 0;
  for (let index = preferred.length - 1; index >= 0; index -= 1) {
    const line = preferred[index]!;
    const added = size === 0 ? line.length : line.length + 3;
    if (size + added > 600) break;
    chosen.unshift(line);
    size += added;
  }
  const excerpt = chosen.length
    ? chosen.join(" / ")
    : (preferred.at(-1)?.slice(-600) ?? "");
  return excerpt
    ? `no npm error code (${fallback}): ${excerpt}`
    : `no npm error code (${fallback})`;
}
function npm(args: string[], name: string, action: string): void {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  try {
    execFileSync(args[0]!, args.slice(1), {
      env,
      stdio: "pipe",
      windowsHide: true,
    });
  } catch (error) {
    invalid(`${action} failed for ${name}: ${npmDetail(error)}`);
  }
}
async function exact(row: CheckedRow): Promise<string | undefined> {
  const version = encodeURIComponent(row.version);
  const response = await get(
    `/${encodeURIComponent(row.name)}/${version}`,
    row.name,
  );
  if (response.status === 404) return undefined;
  if (response.status !== 200)
    invalid(`registry HTTP ${response.status} for ${row.name}`);
  const manifest = (await response.json().catch(() => undefined)) as
    Record<string, unknown> | undefined;
  const dist = manifest?.dist as Record<string, unknown> | undefined;
  if (manifest?.name !== row.name || manifest.version !== row.version)
    invalid(`registry package/version mismatch for ${row.name}`);
  if (typeof dist?.integrity !== "string")
    invalid(`registry integrity is invalid for ${row.name}`);
  return dist.integrity;
}
export async function publishPlatformPackages(
  folder: string,
  approved: string,
): Promise<void> {
  for (const row of approvedRows(folder, approved)) {
    const integrity = await exact(row);
    if (integrity === row.integrity) continue;
    if (integrity !== undefined)
      invalid(`registry bytes differ for ${row.name}`);
    npm(["npm", "publish", row.path, ...flags.split(" ")], row.name, "publish");
  }
}
async function tags(name: string): Promise<Record<string, unknown>> {
  const response = await get(
    `/-/package/${encodeURIComponent(name)}/dist-tags`,
    name,
  );
  const cache = response.headers.get("cf-cache-status");
  const age = response.headers.get("age");
  if (response.status !== 200)
    invalid(`registry dist-tags HTTP ${response.status} for ${name}`);
  if (
    !/^(DYNAMIC|MISS|BYPASS)$/i.test(cache ?? "") ||
    (age !== null && !/^0+$/.test(age))
  )
    invalid(`unproven registry response for ${name}`);
  const value = (await response.json().catch(() => undefined)) as
    Record<string, unknown> | undefined;
  if (!value) invalid(`invalid registry dist-tags for ${name}`);
  return value;
}
export async function promotePlatformPackages(
  folder: string,
  approved: string,
): Promise<void> {
  const found = approvedRows(folder, approved);
  const tag = found[0]!.version.includes("-") ? "beta" : "latest";
  for (const row of found) {
    const current = (await tags(row.name))[tag];
    if (
      typeof current === "string" &&
      Bun.semver.order(current, row.version) > 0
    )
      invalid(`refusing to downgrade ${tag} for ${row.name}`);
  }
  for (const row of found)
    npm(
      ["npm", "dist-tag", "add", `${row.name}@${row.version}`, tag],
      row.name,
      "dist-tag write",
    );
  for (const row of found)
    if ((await tags(row.name))[tag] !== row.version)
      invalid(`registry ${tag} mismatch for ${row.name}`);
}

if (import.meta.main) {
  try {
    const [action, folder, input] = process.argv.slice(2);
    if (action === "verify" && folder && input)
      console.log(verifyPlatformPackages(folder, input));
    else if (action === "publish" && folder && input)
      await publishPlatformPackages(folder, input);
    else if (action === "promote" && folder && input)
      await promotePlatformPackages(folder, input);
    else
      invalid(
        "usage: platform-packages.ts <verify|publish|promote> <folder> <input>",
      );
  } catch (error) {
    console.error(failureText(error));
    process.exitCode = 1;
  }
}
