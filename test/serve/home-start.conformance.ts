import {
  processes,
  probePid,
  packedCommand,
  isolatedHome,
} from "./home-process.ts";
import { setDefaultCACertificates } from "node:tls";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  startWorker,
  stopWorker,
  removeDir,
  provision,
  send,
  stateOf,
  cookiePair,
  type Reply,
} from "../../cloud/conformance/tester-fixture.ts";

const origin = "https://127.0.0.1:8789",
  project = "ci-tester-v3",
  port = "18789";
const bin = process.env.FORGE_BIN!;
assert(bin);
const [program, ...prefix] = packedCommand(bin);
const root = mkdtempSync(join(tmpdir(), "forge-home-e2e-")),
  dir = join(root, "workshop");
const cert = join(root, "cert.pem"),
  key = join(root, "key.pem");
const env = {
  NODE_EXTRA_CA_CERTS: cert,
  ...isolatedHome(root),
  FORGE_DAEMON: "0",
  FORGE_DEVICE_ROOT: join(root, "device"),
  FORGE_HARNESS: "codex",
  CODEX_CI: "1",
};
const opts = { cwd: root, env, timeout: 30000 };
const command = (name: string) =>
  spawnSync(program, [...prefix, "serve", name, "--data-dir", dir], {
    ...opts,
    encoding: "utf8",
  });
const health = (address = "127.0.0.1", targetPort = port) =>
  fetch("http://" + address + ":" + targetPort + "/healthz", {
    signal: AbortSignal.timeout(2000),
  })
    .then((r) => r.status)
    .catch(() => 0);
const fixture = (mode?: string) =>
  fetch(origin + "/fixture/home", {
    ...(mode ? { method: "POST", body: mode } : {}),
    signal: AbortSignal.timeout(3000),
  }).then(
    (r) =>
      r.json() as Promise<{
        device: string;
        nonce: string;
        grant?: string;
        error?: string;
      }>,
  );

async function decide(link: string, mode: string, output: string) {
  const url = new URL(link);
  assert.equal(url.origin, origin);
  const page = await send(origin, url.pathname + url.search);
  assert.equal(page.status, 200);
  const cookie = cookiePair(page);
  const submit = (reply: Reply, suffix: string) => {
    const form = [
      ...reply.text.matchAll(
        /<form method="post" action="([^"]+)">([\s\S]*?)<\/form>/g,
      ),
    ].find((m) => m[1]?.endsWith(suffix));
    assert(form);
    const fields = Object.fromEntries(
      [...form[2]!.matchAll(/name="([^"]+)" value="([^"]+)"/g)].map((m) => [
        m[1]!,
        m[2]!,
      ]),
    );
    return send(origin, form[1]!, { cookie, form: fields });
  };
  const preview = await submit(page, "/device");
  assert.equal(preview.status, 200);
  const key = /Machine key: ([^\n]+)/.exec(output)?.[1]?.trim();
  const code = url.searchParams.get("code");
  assert(key && code && output.includes("Code: " + code));
  for (const value of [
    key,
    code,
    "workshop",
    "garden",
    "127.0.0.1",
    port,
    "background",
  ])
    assert(
      preview.text.includes("<code>" + value + "</code>"),
      "missing " + value,
    );
  const redirect = await submit(
    preview,
    mode === "denied" ? "/deny" : "/approve",
  );
  assert.equal(redirect.status, 302);
  assert.equal(
    new URL(redirect.headers.get("location")!).searchParams.get("max_age"),
    "0",
  );
  await delay(1100);
  const callback = await send(
    origin,
    "/callback?" +
      new URLSearchParams({
        state: stateOf(redirect),
        code: mode === "other" ? "second" : mode === "old" ? "stale" : "owner",
      }).toString(),
    { cookie: cookie + "; " + cookiePair(redirect) },
  );
  assert.equal(callback.status, ["other", "old"].includes(mode) ? 403 : 200);
  assert(
    callback.text.includes(
      (
        {
          other: "Only the owner",
          old: "Sign in again",
          denied: "Denied.",
        } as Record<string, string>
      )[mode] ?? "Approved.",
    ),
  );
}
let grant = "";
async function run(mode: string) {
  await fixture(mode);
  const address = mode === "address" ? "127.0.0.2" : "127.0.0.1";
  const targetPort = mode === "port" ? "18790" : port;
  const folder = mode === "folderLabel" ? join(root, "studio") : dir;
  const changed = ["address", "port", "folderLabel", "project"].includes(mode);
  const offset =
    mode === "ahead"
      ? 180000
      : mode === "behind"
        ? -30000
        : mode === "early"
          ? -180000
          : 0;
  const log = join(folder, "serve.log");
  const logContents = () =>
    existsSync(log) ? readFileSync(log, "utf8") : undefined;
  const before = logContents();
  const clock = join(root, "clock.cjs");
  writeFileSync(
    clock,
    "const now = Date.now; Date.now = () => now() + (" + offset + ");",
  );
  const child = spawn(
    program,
    [
      ...prefix,
      "serve",
      "up",
      "--background",
      "--approve",
      origin + "/" + project,
      "--data-dir",
      folder,
      "--project",
      mode === "project" ? "orchard" : "garden",
      "--host",
      address,
      "--port",
      targetPort,
    ],
    {
      ...opts,
      env: offset
        ? {
            ...env,
            NODE_OPTIONS: '--require="' + clock.replaceAll("\\", "/") + '"',
          }
        : env,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const ended = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  try {
    for (
      let i = 0;
      i < 150 && child.exitCode === null && !output.includes("Code: ");
      i++
    )
      await delay(100);
    const link = output.match(/https:\/\/127\.0\.0\.1:8789\/p\/[^\s]+/)?.[0];
    assert(link, "missing approval link for " + mode);
    const args = processes(folder);
    assert.equal(args.length, 2);
    if (!["expired", "replay"].includes(mode)) await decide(link, mode, output);
    if (["other", "old"].includes(mode)) {
      assert.equal(await health(), 0);
      for (let n = 0; n < 100 && !(await fixture()).error; n++)
        await delay(100);
      assert.equal((await fixture()).error, "authorization_pending");
      assert.equal(await health(), 0);
      child.kill("SIGTERM");
    }
    const status = await ended;
    assert.throws(() => process.kill(probePid(child.pid!), 0), {
      code: "ESRCH",
    });
    const observed = await fixture();
    const code = new URL(link).searchParams.get("code")!;
    assert(observed.device && observed.nonce);
    if (changed || ["ok", "ahead", "behind", "early"].includes(mode)) {
      assert(observed.grant);
      const [signed] = JSON.parse(observed.grant) as [Record<string, unknown>];
      assert.equal(signed.address, "127.0.0.1");
      assert.equal(signed.port, Number(port));
      assert.equal(signed.folderLabel, "workshop");
      assert.equal(signed.project, "garden");
      assert.equal(signed.background, true);
    }
    if (mode === "ok" || mode === "behind") {
      assert.equal(status, 0);
      assert(observed.grant);
      grant = observed.grant;
      assert.equal(await health(), 200);
      const running = command("status");
      assert.equal(running.status, 0);
      assert.match(running.stdout, /garden/);
      args.push(
        ...processes(folder),
        readFileSync(join(dir, "serve.log"), "utf8"),
      );
      assert.equal(command("stop").status, 0);
    } else {
      assert.notEqual(status, 0);
      if (mode === "replay") assert(observed.grant === grant);
      else if (changed || mode === "ahead" || mode === "early") {
        assert.equal(await health(address, targetPort), 0);
        assert.equal(logContents(), before);
      } else assert.equal(observed.grant, undefined);
      if (!["old", "other"].includes(mode))
        assert.match(
          output,
          new RegExp(
            mode === "replay" || changed
              ? "invalid reply"
              : mode === "ahead"
                ? "approval expired"
                : mode === "early"
                  ? "clocks differ"
                  : mode,
            "i",
          ),
        );
    }
    if (existsSync(log)) args.push(readFileSync(log, "utf8"));
    for (const secret of [
      code,
      observed.device,
      observed.nonce,
      grant,
      observed.grant ?? grant,
    ])
      assert(secret && !args.join("\n").includes(secret));
    for (const secret of [
      observed.device,
      observed.nonce,
      grant,
      observed.grant ?? grant,
    ])
      assert(!output.includes(secret));
    for (let i = 0; i < 50 && processes(folder).length; i++) await delay(100);
    assert.equal(processes(folder).length, 0);
    assert.equal(await health(), 0);
    assert(!readdirSync(root).some((n) => n.startsWith("run-")));
    console.log("PASS home start " + mode);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
  }
}
let worker;
try {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { timeout: 10000, stdio: "ignore" },
  );
  setDefaultCACertificates([readFileSync(cert, "utf8")]);
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  serve:\n    source:\n      builtin: forge/serve\n",
  );
  const ADMIN_TOKEN = randomBytes(24).toString("base64url");
  worker = await startWorker({
    origin,
    config: "wrangler.tester-test.jsonc",
    ...(process.argv[2] ? { wrangler: process.argv[2] } : {}),
    stateDir: root,
    tls: { key, cert },
    vars: {
      FORGE_BINDING_KID: "fixture",
      FORGE_BINDING_SIGNING_KEY: generateKeyPairSync("ed25519")
        .privateKey.export({ format: "der", type: "pkcs8" })
        .toString("base64"),
      CLERK_REDIRECT_URI: origin + "/callback",
      FORGE_API_RESOURCE: origin,
      ADMIN_TOKEN,
      V3_SEAL_KEY: randomBytes(32).toString("base64url"),
    },
  });
  await provision(origin, project, ADMIN_TOKEN);
  const bound = await send(origin, "/p/" + project + "/org/bind", {
    json: { createSlug: "acme", expectedGeneration: 0 },
    bearer: ADMIN_TOKEN,
  });
  assert.equal(bound.status, 200, bound.text);
  for (const mode of [
    "ok",
    "replay",
    "other",
    "old",
    "denied",
    "expired",
    "address",
    "port",
    "folderLabel",
    "project",
    "behind",
    "ahead",
    "early",
  ])
    await run(mode);
} finally {
  command("stop");
  await stopWorker(worker, origin);
  await removeDir(root);
}
