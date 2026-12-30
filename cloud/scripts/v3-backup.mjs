import { randomUUID } from "node:crypto";
import {
  createReadStream,
  linkSync,
  unlinkSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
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
  return encodePage(checked.manifest, page, i);
}
function encodePage(manifest, page, i) {
  return canonicalJson({
    page: i,
    id: page.id,
    body: page.body,
    ...(i === 0 ? { manifest } : {}),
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
async function sendPage(send, pin, body) {
  const post = {
    method: "POST",
    headers: { "X-Forge-Manifest-Digest": pin },
    body,
  };
  try {
    return await send("restore", post);
  } catch {
    return await send("restore", post);
  }
}
export async function uploadBackup(send, backup, options = {}) {
  const checked = checkedBackup(backup);
  return restoreBackup(
    send,
    checked,
    checked.pages.length,
    options,
    async (next) => {
      for (let page = next; page < checked.pages.length; page++)
        valueOf(
          await sendPage(send, checked.pin, pageRequest(checked, page)),
          "restore",
        );
    },
  );
}
async function restoreBackup(send, checked, count, options, upload) {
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
      next > count
    )
      throw invalid("restore status");
    await upload(next);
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
      if (error?.code !== "PORTABLE_OBJECT_UNAVAILABLE") throw error;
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
const maxLine = 2 * 1024 * 1024;
const badStream = () => invalid("backup stream");
async function* lines(chunks, detect = false) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const buffer = Buffer.allocUnsafe(maxLine);
  let size = 0;
  for await (const chunk of chunks) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      if (size + part.length > maxLine) {
        if (
          detect &&
          !/^\s*\{\s*"type"\s*:\s*"manifest"/.test(
            buffer.toString("utf8", 0, size),
          )
        ) {
          yield null;
          return;
        }
        throw badStream();
      }
      buffer.set(part, size);
      size += part.length;
      if (end < 0) break;
      yield decoder.decode(buffer.subarray(0, size));
      detect = false;
      size = 0;
      start = end + 1;
    }
  }
  if (size) yield decoder.decode(buffer.subarray(0, size));
}
function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    throw badStream();
  }
}
function headerOf(line) {
  const header = parse(line);
  const { manifest, pin, pageCount } = header ?? {};
  if (
    header?.type !== "manifest" ||
    header.format !== "forge-cloud-export-stream/1" ||
    !Array.isArray(manifest?.pages) ||
    pageCount !== manifest.pages.length ||
    pageCount < 3 ||
    typeof pin !== "string"
  )
    throw badStream();
  const { envelopeDigest, hostSeal, clientAuth, ...unsigned } = manifest;
  if (
    (envelopeDigest !== undefined && envelopeDigest !== pin) ||
    digestBytes(
      canonicalJson(envelopeDigest === undefined ? manifest : unsigned),
    ) !== pin
  )
    throw badStream();
  return header;
}
async function consume(input, header, visit) {
  const { manifest, pin, pageCount } = header;
  for (let i = 0; i < pageCount; i++) {
    const line = (await input.next()).value;
    const frame = parse(line);
    const entry = manifest.pages[i];
    if (
      frame?.type !== "page" ||
      frame.index !== i ||
      typeof frame.id !== "string" ||
      frame.id !== entry?.id ||
      typeof frame.body !== "string" ||
      Buffer.byteLength(frame.body) !== entry.bytes ||
      digestBytes(frame.body) !== entry.hash
    )
      throw badStream();
    if (i === pageCount - 1) {
      const last = (await input.next()).value;
      const done = parse(last);
      if (
        done?.type !== "done" ||
        done.pin !== pin ||
        done.pageCount !== pageCount ||
        !(await input.next()).done
      )
        throw badStream();
      await visit(frame, line, last);
    } else await visit(frame, line);
  }
}
async function* responseChunks(body) {
  const reader = body.getReader();
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        throw badStream();
      }
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
async function exportStream(request, file) {
  const temp = file + "." + randomUUID() + ".tmp";
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      const response = await request("export", {
        method: "POST",
        headers: { Accept: "application/x-ndjson" },
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error(REQUEST_FAILED);
      }
      const input = lines(responseChunks(response.body));
      try {
        const first = (await input.next()).value;
        const header = headerOf(first);
        writeFileSync(fd, first + "\n");
        await consume(input, header, (_, line, last) => {
          writeFileSync(fd, line + "\n");
          if (last) writeFileSync(fd, last + "\n");
        });
      } finally {
        await input.return();
      }
    } finally {
      closeSync(fd);
    }
    linkSync(temp, file);
  } finally {
    unlinkSync(temp);
  }
}
async function uploadFile(send, file, mode) {
  const input = lines(createReadStream(file), true);
  try {
    const first = (await input.next()).value;
    let frame;
    try {
      frame = parse(first);
    } catch {
      if (/^\s*\{\s*"type"\s*:\s*"manifest"/.test(first)) throw badStream();
    }
    if (frame?.type !== "manifest") {
      await input.return();
      return await uploadBackup(send, parse(readFileSync(file, "utf8")), {
        mode,
      });
    }
    const header = headerOf(first);
    const { manifest, pin, pageCount } = header;
    return await restoreBackup(
      send,
      { pin },
      pageCount,
      { mode: "pages" },
      async (next) => {
        await consume(input, header, async (page) => {
          if (page.index >= next)
            valueOf(
              await sendPage(send, pin, encodePage(manifest, page, page.index)),
              "restore",
            );
        });
      },
    );
  } finally {
    await input.return();
  }
}
const usage =
  "usage: node cloud/scripts/v3-backup.mjs export|upload <project> <file> --url <base> --token-file <path> [--stream]";
function argumentsOf(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--stream" || argv[i] === "--pages") flags[argv[i]] = true;
    else if (argv[i].startsWith("--")) flags[argv[i]] = argv[++i];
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
    stream: flags["--stream"],
    mode: "--pages" in flags ? "pages" : undefined,
  };
}
let secret = "";
const printable = (error) =>
  error instanceof Error && (secret === "" || !error.message.includes(secret))
    ? error.message
    : "backup failed";
async function main() {
  const { command, project, file, url, tokenFile, mode, stream } = argumentsOf(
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
  const request = async (route, init) => {
    try {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      return await fetch(endpoint(route), { ...init, headers });
    } catch {
      throw new Error(REQUEST_FAILED);
    }
  };
  const send = async (route, init) => {
    const response = await request(route, init);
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
    if (stream) await exportStream(request, file);
    else
      writeFileSync(file, `${canonicalJson(await exportBackup(send))}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    console.log("exported");
    return;
  }
  await uploadFile(send, file, mode);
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
