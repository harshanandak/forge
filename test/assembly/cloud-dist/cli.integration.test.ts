// [integration] The built CLI (dist/bin/forge.js) on a cloud-bound project: show, list and ready are
// answered by the cloud, an unsupported operation is refused, and no local project store is ever opened.
import { expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  credentialJson,
  DEVICE_CODE,
  PROJECT,
  startBody,
  USER_CODE,
} from "../cloud-fixture.ts";
import { cloudRig, proveRead, READS, refuse, SHOW } from "./fixture.ts";

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");

for (const read of READS)
  test(`the built CLI answers "${read.args.join(" ")}" from the cloud with no local store`, async () => {
    const f = await cloudRig(bin);
    try {
      await proveRead(f, read);
    } finally {
      await f.close();
    }
  }, 60_000);

test("the built CLI prints one pending line on stderr and only the result on stdout", async () => {
  const f = await cloudRig(
    bin,
    ({ url }) => ({
      status: 200,
      body:
        url === `/p/${PROJECT}/loginstart`
          ? startBody({ interval: 1 })
          : { ok: true, credential: credentialJson(Date.now()) },
    }),
    "unbound",
    { device: "dev-1", session: "cloud-dist-test" },
  );
  try {
    const out = await f.run([
      "auth",
      "login",
      "--origin",
      f.origin,
      "--project",
      PROJECT,
    ]);
    expect(out.status).toBe(0);
    expect(out.envelope).toMatchObject({ ok: true, op: "cloud.login" });
    expect(out.stdout.trim()).toBe(JSON.stringify(out.envelope));
    expect(out.stdout).not.toContain(USER_CODE);
    expect(out.stdout + out.stderr).not.toContain(DEVICE_CODE);
    const pending = out.stderr
      .split("\n")
      .filter((line) => line.startsWith("forge-login-pending "));
    expect(pending).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 60_000);

test("the built CLI refuses issue board on a bound project by name, sends no request and opens no store", async () => {
  const f = await cloudRig(bin);
  try {
    const out = await f.run(["issue", "board"]);
    expect(out.status).toBe(6);
    expect(out.envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    expect(out.envelope.ok ? "" : out.envelope.error.message).toContain(
      "issue.board",
    );
    expect(f.requests).toHaveLength(0);
    f.expectUntouched(out);
  } finally {
    await f.close();
  }
}, 60_000);

function atTime(now: number) {
  return { NODE_OPTIONS: `--import=data:text/javascript,Date.now=()=>${now}` };
}

test("the built CLI creates the reply cache on the first show and serves the second show from it with no cloud request", async () => {
  const f = await cloudRig(bin);
  try {
    const clock = atTime(Date.now());
    const first = await f.run(SHOW.args, clock);
    expect(first.status, first.stderr).toBe(0);
    expect(first.envelope).toMatchObject({
      ok: true,
      op: SHOW.op,
      result: SHOW.result,
    });
    expect(f.requests).toHaveLength(1);
    const cacheDir = join(String(f.env.FORGE_DEVICE_ROOT), "cache", "cloud");
    expect(
      readdirSync(cacheDir).filter((name) => name.endsWith(".sqlite")),
    ).toHaveLength(1);
    const second = await f.run(SHOW.args, clock);
    expect(second.status, second.stderr).toBe(0);
    expect(second.envelope).toMatchObject({
      ok: true,
      op: SHOW.op,
      result: SHOW.result,
    });
    expect(f.requests).toHaveLength(1);
    expect(second.envelope.warnings.map((warning) => warning.code)).toContain(
      "CLOUD_REPLY_CACHED",
    );
  } finally {
    await f.close();
  }
}, 60_000);

test("the built CLI fetches an expired reply from the cloud again", async () => {
  const f = await cloudRig(bin);
  try {
    const now = Date.now();
    const first = await f.run(SHOW.args, atTime(now));
    expect(first.status, first.stderr).toBe(0);
    expect(f.requests).toHaveLength(1);
    const second = await f.run(SHOW.args, atTime(now + 2000));
    expect(second.status, second.stderr).toBe(0);
    expect(second.envelope).toMatchObject({
      ok: true,
      op: SHOW.op,
      result: SHOW.result,
    });
    expect(f.requests).toHaveLength(2);
    expect(
      second.envelope.warnings.map((warning) => warning.code),
    ).not.toContain("CLOUD_REPLY_CACHED");
  } finally {
    await f.close();
  }
}, 60_000);

test("a server refusal that echoes the stored token prints it nowhere", async () => {
  const f = await cloudRig(bin, () => refuse("AUTH_REVOKED", 401));
  try {
    const out = await f.run(SHOW.args);
    expect(out.status).toBe(1);
    expect(out.envelope).toMatchObject({
      ok: false,
      error: { code: "AUTH_REVOKED" },
    });
    expect(f.requests).toHaveLength(1);
    f.expectUntouched(out);
  } finally {
    await f.close();
  }
}, 60_000);
