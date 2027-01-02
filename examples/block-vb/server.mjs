import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { board, HttpError } from "@vercel/board";
import { local } from "@vercel/board/backend-local";

const MOUNT = "/api/board";
const BODY_MAX = 8_388_608;
const HASH_LIMIT = 1_048_576;
const UUID_RE = /^[a-f0-9-]{36}$/;
const SHA_RE = /^sha256:[a-f0-9]{64}$/;
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const STATUSES = new Set(["PASS", "FAIL", "INCOMPLETE", "NOT_EXECUTED"]);
const ROOT_KEYS = "checked,checkedAt,digest,id,inputsDigest,reason,runs,status,subject,version";
const RUN_KEYS = "argv,durationMs,executable,exitCode,name,reason,signal,status,stderr,stderrEvidence,stdout,stdoutEvidence,testCount,timedOut,truncated";
const EV_KEYS = "complete,digest,encoding,head,tail,totalBytes";
const receiptStore = new AsyncLocalStorage();

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const hasKeys = (v, expected) => Object.keys(v).sort().join(",") === expected;
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const canonical = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  const s = JSON.stringify(v);
  if (s === undefined) throw new Error("receipt must be JSON");
  return s;
};
const digestReceipt = (value) => {
  const text = canonical(value);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= HASH_LIMIT) return `sha256:${sha256(text)}`;
  const domain = "forge/check/chunked-sha256/v1";
  let chain = sha256(domain);
  let index = 0;
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + Math.floor(HASH_LIMIT / 3));
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    chain = sha256(`${chain}:${index++}:${sha256(text.slice(start, end))}`);
    start = end;
  }
  return `sha256:${sha256(`${domain}:${text.length}:${bytes}:${index}:${chain}`)}`;
};
const validEvidence = (s) => s === null || (
  isObj(s) && hasKeys(s, EV_KEYS) && s.encoding === "base64" &&
  typeof s.head === "string" && typeof s.tail === "string" && B64_RE.test(s.head) && B64_RE.test(s.tail) &&
  Number.isSafeInteger(s.totalBytes) && s.totalBytes >= 0 && typeof s.complete === "boolean" &&
  typeof s.digest === "string" && SHA_RE.test(s.digest)
);
const verifyReceiptObject = (v, expectedId) => {
  if (!isObj(v) || !hasKeys(v, ROOT_KEYS) || v.version !== 1 || v.id !== expectedId || !UUID_RE.test(v.id) || !STATUSES.has(v.status)) return false;
  if (![v.subject, v.checkedAt, v.reason].every((s) => typeof s === "string" && s.length > 0) || ![v.inputsDigest, v.digest].every((s) => typeof s === "string" && SHA_RE.test(s))) return false;
  if (!Array.isArray(v.checked) || !Array.isArray(v.runs) || v.runs.length > 256 || v.checked.length !== v.runs.length) return false;
  for (let i = 0; i < v.runs.length; i++) {
    const r = v.runs[i], c = v.checked[i];
    if (!isObj(r) || !hasKeys(r, RUN_KEYS) || typeof r.name !== "string" || !r.name || !STATUSES.has(r.status) || !Array.isArray(r.argv) || !r.argv.every((a) => typeof a === "string")) return false;
    if (!validEvidence(r.stdoutEvidence) || !validEvidence(r.stderrEvidence) || ![r.executable, r.signal].every((x) => x === null || typeof x === "string")) return false;
    if (!(r.testCount === null || (Number.isSafeInteger(r.testCount) && r.testCount >= 0)) || !(r.exitCode === null || Number.isSafeInteger(r.exitCode))) return false;
    if (typeof r.timedOut !== "boolean" || typeof r.truncated !== "boolean" || ![r.stdout, r.stderr, r.reason].every((x) => typeof x === "string")) return false;
    if (typeof r.durationMs !== "number" || !Number.isFinite(r.durationMs) || r.durationMs < 0 || !isObj(c) || !hasKeys(c, "name,status") || c.name !== r.name || c.status !== r.status) return false;
    if (r.status === "PASS" && (r.exitCode !== 0 || !r.stdoutEvidence?.complete || !r.stderrEvidence?.complete || r.timedOut || r.signal !== null || r.testCount === 0)) return false;
  }
  if (v.status === "PASS" && (v.runs.length === 0 || v.runs.some((r) => r.status !== "PASS"))) return false;
  const { digest: stored, ...body } = v;
  return stored === digestReceipt(body);
};
const compareReceipts = (a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt) || Number(b.status !== "PASS") - Number(a.status !== "PASS") || b.id.localeCompare(a.id);
const rejecting = (r) => r.status !== "PASS" || (typeof r.reason === "string" && r.reason.startsWith("TRACKED_INPUTS_DIRTY:"));
const assertValidReceipt = (receiptId, receiptsDir) => {
  if (!receiptId || !UUID_RE.test(receiptId)) throw new HttpError(403, "receipt_required", "a valid Forge receipt UUID is required to close a task");
  if (!receiptsDir) throw new HttpError(403, "receipt_required", "VB_RECEIPTS_DIR is not configured");
  const file = join(receiptsDir, `${receiptId}.json`);
  if (!existsSync(file)) throw new HttpError(403, "receipt_invalid", `receipt ${receiptId} not found`);
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch { throw new HttpError(403, "receipt_invalid", `receipt ${receiptId} is unreadable`); }
  if (!verifyReceiptObject(parsed, receiptId)) throw new HttpError(403, "receipt_invalid", `receipt ${receiptId} failed integrity verification`);
  if (parsed.reason.startsWith("TRACKED_INPUTS_DIRTY:")) throw new HttpError(403, "receipt_dirty", parsed.reason);
  if (parsed.status !== "PASS") throw new HttpError(403, "receipt_invalid", `receipt ${receiptId} status is ${parsed.status}, expected PASS`);
  const target = parsed.subject.toLowerCase(), names = [...new Set(parsed.checked.map((c) => c.name))], candidates = [];
  for (const name of readdirSync(receiptsDir)) {
    const cid = name.endsWith(".json") ? name.slice(0, -5) : "";
    if (!UUID_RE.test(cid)) continue;
    try {
      const row = JSON.parse(readFileSync(join(receiptsDir, name), "utf8"));
      if (isObj(row) && typeof row.subject === "string" && row.subject.toLowerCase() === target && Number.isFinite(Date.parse(row.checkedAt)) && verifyReceiptObject(row, cid)) candidates.push(row);
    } catch {}
  }
  const sorted = candidates.sort(compareReceipts);
  const blocker = names.map((n) => sorted.find((r) => r.checked.some((c) => c.name === n))).filter((r) => r && rejecting(r)).sort(compareReceipts)[0];
  if (blocker && blocker.id !== parsed.id && compareReceipts(blocker, parsed) < 0) throw new HttpError(403, "receipt_superseded", `receipt ${receiptId} is superseded by ${blocker.id} (${blocker.status})`);
};

async function readToken() {
  if (process.argv.slice(2).some((a) => /^(-t|--token(=.*)?)$/.test(a))) throw new Error("token must come from VB_TOKEN_FILE or stdin, never an argument");
  if (process.env.VB_TOKEN_FILE) return readFileSync(process.env.VB_TOKEN_FILE, "utf8").trim();
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) { chunks.push(chunk); if (Buffer.concat(chunks).length > 4096) throw new Error("token stdin too large"); }
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  throw new Error("provide token via VB_TOKEN_FILE or stdin");
}

const token = await readToken();
if (token.length < 16) throw new Error("token must be at least 16 characters");
const tokenDigest = createHash("sha256").update(token).digest();
const host = process.env.VB_HOST || "127.0.0.1";
if (host !== "127.0.0.1") throw new Error("loopback only: VB_HOST must be 127.0.0.1");
const portAsk = Number(process.env.VB_PORT ?? "4100");
const dataDir = resolve(process.env.VB_DATA_DIR || ".board");
const receiptsDir = process.env.VB_RECEIPTS_DIR ? resolve(process.env.VB_RECEIPTS_DIR) : null;
const kept = local({ dir: dataDir });
const wrapped = {
  ...kept,
  async completeTask(caller, input, signal) {
    assertValidReceipt(receiptStore.getStore(), receiptsDir);
    return kept.completeTask(caller, input, signal);
  },
  async label(caller, input, signal) {
    if (input.set && Object.keys(input.set).some((k) => k.startsWith("board."))) throw new HttpError(403, "receipt_required", "board.* labels are reserved and cannot bypass receipt checks");
    return kept.label(caller, input, signal);
  },
};
const authenticate = (req) => {
  if (!req.credential) throw new HttpError(401, "unauthorized", "bearer token required");
  if (!timingSafeEqual(createHash("sha256").update(req.credential).digest(), tokenDigest)) throw new HttpError(401, "unauthorized", "invalid bearer token");
  return { id: "local:user:operator", kind: "person", handle: "operator" };
};
const team = board({ backend: wrapped, authenticate, basePath: MOUNT });
await team.channels({ limit: 1 });
const server = createServer(async (req, res) => {
  const origin = `http://127.0.0.1:${server.address().port}`, chunks = [], headers = new Headers();
  let size = 0;
  if (req.method !== "GET" && req.method !== "HEAD") {
    for await (const c of req) { if ((size += c.length) > BODY_MAX) return void res.writeHead(413).end(); chunks.push(c); }
  }
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const receipt = typeof req.headers["x-forge-receipt"] === "string" ? req.headers["x-forge-receipt"].trim() : undefined;
  const response = await receiptStore.run(receipt, () => team.fetch(new Request(`${origin}${req.url ?? "/"}`, { method: req.method ?? "GET", headers, ...(size > 0 ? { body: Buffer.concat(chunks) } : {}) })));
  const out = {};
  response.headers.forEach((v, k) => { if (k !== "set-cookie") out[k] = v; });
  res.writeHead(response.status, out);
  if (response.body) for await (const c of response.body) res.write(c);
  res.end();
});
server.listen(portAsk, "127.0.0.1", () => process.stdout.write(`${JSON.stringify({ url: `http://127.0.0.1:${server.address().port}${MOUNT}`, port: server.address().port, pid: process.pid })}\n`));
const stop = async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await kept.close(); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
