import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "../../src/core/config/pointer.ts";
const SWITCH =
  "use a fresh project object; a started restore cannot switch backups";
const NOT_EMPTY = "target project is not empty; use a fresh project object";
const EXPORT_PREFIX = "Cloud v3 export requires a completed checkpoint: ";
const NOT_CHECKPOINTED = [
  `${EXPORT_PREFIX}commits follow the covered head`,
  `${EXPORT_PREFIX}the checkpoint roster is not portable`,
];
const TOKEN_CHARSET = /^[\x21-\x7e]{1,4096}$/;
const REQUEST_FAILED = "request failed";
const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const invalid = (what) => new Error(`invalid ${what}`);
function checkedBackup(backup) {
  const page = (page) =>
    isObject(page) &&
    typeof page.id === "string" &&
    typeof page.body === "string";
  if (
    !isObject(backup) ||
    !isObject(backup.manifest) ||
    typeof backup.pin !== "string" ||
    (backup.r2Key !== undefined &&
      (typeof backup.r2Key !== "string" || backup.r2Key === "")) ||
    !Array.isArray(backup.pages) ||
    backup.pages.length < 3 ||
    !backup.pages.every(page)
  )
    throw invalid("backup");
  return backup;
}
function valueOf(reply, route) {
  const body = reply.body;
  if (isObject(body) && body.ok === true) return body.value;
  const error = isObject(body) && isObject(body.error) ? body.error : {};
  const result = new Error(
    typeof error.message === "string"
      ? error.message
      : `${route} returned an invalid response`,
  );
  if (typeof error.code === "string") result.code = error.code;
  throw result;
}
function statusOf(reply) {
  const value = valueOf(reply, "status");
  if (!isObject(value) || typeof value.initialized !== "boolean")
    throw invalid("status");
  return value;
}
export function pageRequest(backup, i) {
  const checked = checkedBackup(backup);
  const page = checked.pages[i];
  if (page === undefined) throw invalid("backup page");
  return canonicalJson({
    page: i,
    id: page.id,
    body: page.body,
    ...(i === 0 ? { manifest: checked.manifest } : {}),
  });
}
export async function exportBackup(send) {
  try {
    return checkedBackup(
      valueOf(await send("export", { method: "POST" }), "export"),
    );
  } catch (error) {
    if (
      error?.code === "INPUT_CONFLICT" &&
      NOT_CHECKPOINTED.includes(error.message)
    )
      throw new Error(`checkpoint first: ${error.message}`, { cause: error });
    throw error;
  }
}
const post = (backup, page) => ({
  method: "POST",
  headers: { "X-Forge-Manifest-Digest": backup.pin },
  body: pageRequest(backup, page),
});
async function sendPage(send, backup, page) {
  try {
    return await send("restore", post(backup, page));
  } catch {
    return await send("restore", post(backup, page));
  }
}
export async function uploadBackup(send, backup, options = {}) {
  const checked = checkedBackup(backup);
  const first = statusOf(await send("status", { method: "GET" }));
  const restore = isObject(first.restore) ? first.restore : undefined;
  const pin = checked.pin;
  if (restore?.pin !== undefined && restore.pin !== pin)
    throw new Error(SWITCH);
  if (first.initialized) {
    const same =
      isObject(first.v3) && first.v3.activated === true && restore?.pin === pin;
    if (!same) throw new Error(NOT_EMPTY);
    if (first.stopped !== true) throw invalid("status");
    return { done: true };
  }
  const uploadPages = async () => {
    const next = restore === undefined ? 0 : restore.next;
    if (
      (restore !== undefined &&
        (restore.pin !== pin || !Number.isSafeInteger(next))) ||
      next < 0 ||
      next > checked.pages.length
    )
      throw invalid("restore status");
    for (let page = next; page < checked.pages.length; page++)
      valueOf(await sendPage(send, checked, page), "restore");
  };
  const staged = restore?.next;
  const useReference =
    typeof checked.r2Key === "string" &&
    options.mode !== "pages" &&
    !(Number.isSafeInteger(staged) && staged > 0);
  if (!useReference) {
    await uploadPages();
  } else {
    try {
      valueOf(
        await send("restore", {
          method: "POST",
          body: canonicalJson({
            format: "forge-cloud-portable-r2/1",
            pin,
            r2Key: checked.r2Key,
          }),
        }),
        "restore",
      );
    } catch (error) {
      if (!/^(PORTABLE_OBJECT|KMS)_UNAVAILABLE$/.test(error?.code)) throw error;
      await uploadPages();
    }
  }
  const done = statusOf(await send("status", { method: "GET" }));
  const finished = isObject(done.restore) ? done.restore : undefined;
  if (
    !done.initialized ||
    done.stopped !== true ||
    !isObject(done.v3) ||
    done.v3.activated !== true ||
    finished?.pin !== pin
  )
    throw invalid("final restore status");
  return { done: true };
}
const usage =
  "usage: node cloud/scripts/v3-backup.mjs export|upload <project> <file> --url <base> --token-file <path>";
function argumentsOf(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) flags[argv[i]] = argv[++i];
    else positional.push(argv[i]);
  }
  const [command, project, file] = positional;
  const url = flags["--url"];
  const tokenFile = flags["--token-file"];
  if (
    !["export", "upload"].includes(command) ||
    [project, file, url, tokenFile].some((value) => !value)
  )
    throw new Error(usage);
  return {
    command,
    project,
    file,
    url,
    tokenFile,
    mode: "--pages" in flags ? "pages" : undefined,
  };
}
let secret = "";
const printable = (error) =>
  error instanceof Error && (secret === "" || !error.message.includes(secret))
    ? error.message
    : "backup failed";
async function main() {
  const { command, project, file, url, tokenFile, mode } = argumentsOf(
    process.argv.slice(2),
  );
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!TOKEN_CHARSET.test(token)) throw new Error("invalid token file");
  secret = token;
  const base = new URL(url);
  const endpoint = (route) =>
    new URL(
      `p/${encodeURIComponent(project)}/${route}`,
      base.href.endsWith("/") ? base.href : `${base.href}/`,
    );
  const send = async (route, init) => {
    let response;
    try {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      response = await fetch(endpoint(route), { ...init, headers });
    } catch {
      throw new Error(REQUEST_FAILED);
    }
    let text;
    try {
      text = await response.text();
    } catch {
      throw new Error(REQUEST_FAILED);
    }
    let body;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = { unparsed: text };
    }
    return { status: response.status, body };
  };
  if (command === "export") {
    writeFileSync(file, `${canonicalJson(await exportBackup(send))}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    console.log("exported");
    return;
  }
  await uploadBackup(send, JSON.parse(readFileSync(file, "utf8")), { mode });
  console.log("done");
}
if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main().catch((error) => {
    console.error(printable(error));
    process.exitCode = 1;
  });
