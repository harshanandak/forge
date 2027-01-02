import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverPath = resolve(here, "server.mjs");
const blockPath = resolve(here, "block.mjs");
const manifest = JSON.parse(readFileSync(resolve(here, "forge.block.json"), "utf8"));
const tmpRoot = mkdtempSync(join(process.env.TMPDIR || "/tmp", "vb-prove-"));
const dataDir = join(tmpRoot, "board");
const receiptsDir = join(tmpRoot, "receipts");
const tokenFile = join(tmpRoot, "token");
mkdirSync(receiptsDir, { recursive: true });
const token = randomBytes(24).toString("hex");
writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const canonical = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object" && v !== null) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
};
const makeEvidence = (text) => {
  const buf = Buffer.from(text, "utf8");
  return { head: buf.toString("base64"), tail: "", encoding: "base64", totalBytes: buf.length, digest: `sha256:${sha256(buf)}`, complete: true };
};
const makeReceipt = ({ id, status, subject, checkedAt, reason = "ok", exitCode = 0, complete = true, tamper = false }) => {
  const ev = { ...makeEvidence("1 pass\n"), complete };
  const run = {
    name: "unit", argv: ["bun", "test"], executable: "/usr/bin/bun", status, testCount: 1, exitCode,
    signal: null, timedOut: false, truncated: false, stdout: "1 pass\n", stderr: "",
    stdoutEvidence: ev, stderrEvidence: makeEvidence(""), durationMs: 12, reason,
  };
  const body = {
    version: 1, id, status, subject, checkedAt,
    checked: [{ name: "unit", status }], reason,
    inputsDigest: `sha256:${sha256(subject)}`, runs: [run],
  };
  const digest = `sha256:${sha256(canonical(body))}`;
  return { ...body, digest: tamper ? `sha256:${"0".repeat(64)}` : digest };
};
const writeReceipt = (r) => writeFileSync(join(receiptsDir, `${r.id}.json`), JSON.stringify(r));

const IDS = {
  valid: "11111111-1111-4111-8111-111111111111",
  fail: "22222222-2222-4222-8222-222222222222",
  tampered: "33333333-3333-4333-8333-333333333333",
  dirty: "44444444-4444-4444-8444-444444444444",
  superseded: "55555555-5555-4555-8555-555555555555",
  blocker: "66666666-6666-4666-8666-666666666666",
  missing: "99999999-9999-4999-8999-999999999999",
};
writeReceipt(makeReceipt({ id: IDS.valid, status: "PASS", subject: "HEAD:good", checkedAt: "2027-01-02T10:00:00.000Z" }));
writeReceipt(makeReceipt({ id: IDS.fail, status: "FAIL", subject: "HEAD:fail", checkedAt: "2027-01-02T10:00:00.000Z", exitCode: 1, reason: "test failed" }));
writeReceipt(makeReceipt({ id: IDS.tampered, status: "PASS", subject: "HEAD:tampered", checkedAt: "2027-01-02T10:00:00.000Z", tamper: true }));
writeReceipt(makeReceipt({ id: IDS.dirty, status: "PASS", subject: "HEAD:dirty", checkedAt: "2027-01-02T10:00:00.000Z", reason: "TRACKED_INPUTS_DIRTY:a.ts" }));
writeReceipt(makeReceipt({ id: IDS.superseded, status: "PASS", subject: "HEAD:sup", checkedAt: "2027-01-02T09:00:00.000Z" }));
writeReceipt(makeReceipt({ id: IDS.blocker, status: "FAIL", subject: "HEAD:sup", checkedAt: "2027-01-02T11:00:00.000Z", exitCode: 1, reason: "later failure" }));

const startServer = async () => {
  const t0 = performance.now();
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, VB_PORT: "0", VB_DATA_DIR: dataDir, VB_RECEIPTS_DIR: receiptsDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  child.stdin.write(`${token}\n`);
  child.stdin.end();
  const ready = await new Promise((resolveReady, rejectReady) => {
    const rl = createInterface({ input: child.stdout });
    rl.once("line", (line) => { rl.close(); resolveReady(JSON.parse(line)); });
    child.once("exit", (code) => rejectReady(new Error(`server exited ${code}: ${stderr}`)));
  });
  const startMs = Math.round(performance.now() - t0);
  const rssKb = Number(execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8" }).trim());
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
  };
  return { ...ready, startMs, rssKb, stop };
};

const callBlock = async (url, method, params) => {
  const cfgFile = join(tmpRoot, "client.json");
  writeFileSync(cfgFile, JSON.stringify({ url, tokenFile }), { mode: 0o600 });
  const child = spawn(process.execPath, [blockPath], {
    env: { ...process.env, VB_CONFIG_FILE: cfgFile },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const responses = [];
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => responses.push(JSON.parse(line)));
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list", params: {} });
  if (method !== "tools/list") send({ id: 3, method, params });
  const need = method === "tools/list" ? 2 : 3;
  const done = await new Promise((res, rej) => {
    const check = setInterval(() => {
      if (responses.length >= need) { clearInterval(check); res(responses); }
    }, 5);
    child.once("exit", (code) => { clearInterval(check); rej(new Error(`block exited ${code}`)); });
  });
  child.stdin.end();
  await new Promise((r) => child.once("exit", r));
  return done;
};

const callTool = async (url, name, args) => {
  const res = await callBlock(url, "tools/call", { name, arguments: args });
  return res.find((r) => r.id === 3).result;
};
const stripSchema = (s) => { const { $schema, ...rest } = s; return rest; };
const rawPost = async (url, path, body, headers = {}) => {
  const r = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

let srv;
try {
  const argvCheck = spawn(process.execPath, [serverPath, "--token", token], { stdio: "ignore" });
  const argvCode = await new Promise((r) => argvCheck.once("exit", r));
  assert.notEqual(argvCode, 0, "server must refuse --token argument");
  console.log(`PASS argv_token_refused exit=${argvCode}`);

  srv = await startServer();
  console.log(`INFO server_start_1 url=${srv.url} startMs=${srv.startMs} rssKb=${srv.rssKb}`);

  const listMsg = (await callBlock(srv.url, "tools/list", {})).find((r) => r.id === 2).result.tools;
  for (const [op, toolName] of Object.entries(manifest.external.tools)) {
    const t = listMsg.find((x) => x.name === toolName);
    assert.ok(t, `missing tool ${toolName}`);
    const inS = stripSchema(JSON.parse(readFileSync(resolve(here, manifest.operations[op].input), "utf8")));
    const outS = stripSchema(JSON.parse(readFileSync(resolve(here, manifest.operations[op].output), "utf8")));
    assert.deepEqual(t.inputSchema, inS, `input schema mismatch for ${op}`);
    assert.deepEqual(t.outputSchema, outS, `output schema mismatch for ${op}`);
  }
  console.log(`PASS schema_match tools=${listMsg.length}`);

  const noAuth = await rawPost(srv.url, "/tasks", { channel: "work", text: "nope" });
  assert.equal(noAuth.status, 401);
  const badAuth = await rawPost(srv.url, "/tasks", { channel: "work", text: "nope" }, { authorization: "Bearer wrong-token-value-12345" });
  assert.equal(badAuth.status, 401);
  console.log(`PASS auth_enforced noAuth=${noAuth.status} badAuth=${badAuth.status}`);

  const created = await callTool(srv.url, "vb_create", { channel: "work", text: "Ship spike" });
  assert.ok(!created.isError, JSON.stringify(created));
  const id = created.structuredContent.id;
  assert.equal(created.structuredContent.state, "ready");
  console.log(`PASS create id=${id} state=${created.structuredContent.state}`);

  const listed = await callTool(srv.url, "vb_list", { channel: "work" });
  assert.ok(listed.structuredContent.items.some((x) => x.id === id));
  const shown = await callTool(srv.url, "vb_show", { id });
  assert.equal(shown.structuredContent.text, "Ship spike");
  console.log(`PASS list_and_show count=${listed.structuredContent.items.length}`);

  const [c1, c2] = await Promise.all([
    callTool(srv.url, "vb_claim", { id, lease: 300 }),
    callTool(srv.url, "vb_claim", { id, lease: 300 }),
  ]);
  const winners = [c1, c2].filter((c) => !c.isError);
  const losers = [c1, c2].filter((c) => c.isError);
  assert.equal(winners.length, 1, `expected 1 claim winner, got ${winners.length}`);
  assert.equal(losers.length, 1, `expected 1 claim loser, got ${losers.length}`);
  const claim = winners[0].structuredContent;
  assert.equal(claim.state, "claimed");
  console.log(`PASS concurrent_claim winners=1 losers=1 epoch=${claim.epoch} loser=${losers[0].content[0].text}`);

  const noReceipt = await callTool(srv.url, "vb_close", { id, epoch: claim.epoch, token: claim.token, result: "no proof" });
  assert.equal(noReceipt.isError, true);
  console.log(`PASS close_without_receipt_refused ${noReceipt.content[0].text}`);

  for (const [label, rid] of [["missing", IDS.missing], ["fail", IDS.fail], ["tampered", IDS.tampered], ["dirty", IDS.dirty], ["superseded", IDS.superseded]]) {
    const r = await callTool(srv.url, "vb_close", { id, epoch: claim.epoch, token: claim.token, receipt: rid, result: label });
    assert.equal(r.isError, true, `expected ${label} receipt to be refused`);
    console.log(`PASS close_bad_receipt_${label}_refused ${r.content[0].text}`);
  }

  const directComplete = await rawPost(srv.url, `/tasks/${id}/complete`, { epoch: claim.epoch, token: claim.token, result: "bypass" }, { authorization: `Bearer ${token}` });
  assert.equal(directComplete.status, 403);
  const directBadHeader = await rawPost(srv.url, `/tasks/${id}/complete`, { epoch: claim.epoch, token: claim.token, result: "bypass" }, { authorization: `Bearer ${token}`, "x-forge-receipt": IDS.tampered });
  assert.equal(directBadHeader.status, 403);
  const directLabel = await rawPost(srv.url, `/messages/${id}/labels`, { set: { "board.task": "completed" } }, { authorization: `Bearer ${token}` });
  assert.ok([400, 403].includes(directLabel.status), `expected 400 or 403 for label bypass, got ${directLabel.status}`);
  console.log(`PASS direct_stock_bypass_refused complete=${directComplete.status} badHeader=${directBadHeader.status} label=${directLabel.status} labelError=${JSON.stringify(directLabel.body)}`);

  const closed = await callTool(srv.url, "vb_close", { id, epoch: claim.epoch, token: claim.token, receipt: IDS.valid, result: "verified" });
  assert.ok(!closed.isError, JSON.stringify(closed));
  assert.equal(closed.structuredContent.state, "completed");
  assert.equal(closed.structuredContent.result, "verified");
  console.log(`PASS close_with_valid_receipt id=${id} state=${closed.structuredContent.state}`);

  await srv.stop();
  srv = await startServer();
  console.log(`INFO server_start_2 url=${srv.url} startMs=${srv.startMs} rssKb=${srv.rssKb}`);

  const afterList = await callTool(srv.url, "vb_list", { channel: "work", state: "all" });
  assert.ok(afterList.structuredContent.items.some((x) => x.id === id && x.state === "completed"));
  const afterShow = await callTool(srv.url, "vb_show", { id });
  assert.equal(afterShow.structuredContent.state, "completed");
  assert.equal(afterShow.structuredContent.text, "Ship spike");
  assert.equal(afterShow.structuredContent.result, "verified");
  console.log(`PASS restart_persists id=${id} state=${afterShow.structuredContent.state} result=${afterShow.structuredContent.result}`);
} finally {
  if (srv) await srv.stop();
  rmSync(tmpRoot, { recursive: true, force: true });
}
