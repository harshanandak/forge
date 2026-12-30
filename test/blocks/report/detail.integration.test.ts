import { expect, test } from "bun:test";
import { submitFeedback } from "../../../cloud/src/hosted-registration.ts";
import {
  readDeviceReport,
  reportFixture,
  withDeviceReportState,
} from "./fixtures.ts";
import { fingerprint, namespace, ok, summary } from "./probes.ts";
import { setLevel } from "./debug-fixtures.ts";

const detail = {
  intent: "PrivateMarker",
  operation: "PrivateMarker",
  workaround: "PrivateMarker",
  friction: "PrivateMarker /tmp/example\n".repeat(180),
};
test("local multiline detail survives debug filing but stays out of the bundle and brief", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ call, cli }) => {
    await setLevel(cli, "debug");
    expect(
      ok(await call("report.create", { message: summary, ...detail })),
    ).toMatchObject({ fingerprint, count: 1 });
    const { report, ...publicFields } = ok(
      await call("report.show", { fingerprint, bundle: true }),
    );
    expect(report).toMatchObject(detail);
    expect(publicFields.bundle).toBeTruthy();
    expect(JSON.stringify(publicFields)).not.toContain("PrivateMarker");
    expect(
      ok(
        await call("report.create", {
          message: summary,
          friction: "new",
          intent: "password=FakeMarker",
          operation: "token=\nFakeMarker",
        }),
      ),
    ).toMatchObject({ fingerprint, count: 2 });
    expect(ok(await call("report.show", { fingerprint })).report).toMatchObject(
      { friction: "new", intent: "[redacted]" },
    );
    expect(
      JSON.stringify(await readDeviceReport(f.device, namespace, fingerprint)),
    ).not.toContain("FakeMarker");
  });
}, 30000);
test("detail limits refuse before updating a legacy row", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ call }) => {
    ok(await call("report.create", { message: summary }));
    const before = ok(await call("report.show", { fingerprint }));
    expect(before.report).toMatchObject({
      fingerprint,
      count: 1,
      summary,
      kind: "bug",
    });
    const full = "word ".repeat(1600);
    for (const fields of [
      { intent: full + "x".repeat(193) },
      { intent: full, friction: full, workaround: full },
    ]) {
      expect(
        await call("report.create", { message: summary, ...fields }),
      ).toMatchObject({ ok: false, error: { code: "LIMIT_EXCEEDED" } });
    }
    expect(ok(await call("report.show", { fingerprint }))).toEqual(before);
  });
}, 30000);
test("hosted feedback built from a filing receipt contains no local detail", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ call }) => {
    const receipt = ok(
      await call("report.create", { message: summary, ...detail }),
    );
    let body = "";
    await submitFeedback(
      { kind: "idea", task: "example", description: summary, ...receipt },
      {
        secretKey: "fake",
        labels: [],
        takeBucket: () => Promise.resolve(true),
        fetchFn: ((_input: unknown, init?: RequestInit) => {
          if (typeof init?.body === "string") body = init.body;
          return Promise.resolve(Response.json({ id: "fake" }));
        }) as typeof fetch,
      },
    );
    expect(body).toContain(summary);
    expect(JSON.stringify(receipt) + body).not.toContain("PrivateMarker");
  });
}, 30000);
test("device detail budget refuses new detail without breaking summary filing", async () => {
  using f = reportFixture();
  await withDeviceReportState(f.device, async (state) => {
    const owner = (await state.open(true))!;
    owner.putMany(
      namespace,
      Array.from({ length: 64 }, (_, i) => ({
        key: "fp1:" + String(i).padStart(64, "0"),
        value: { intent: "x".repeat(8192), friction: "y".repeat(8192) },
        expectRevision: 0,
      })),
      { kind: "agent", id: "fixture" },
    );
  });
  await f.withAssembly(async ({ call }) => {
    expect(
      await call("report.create", { message: summary, intent: "extra" }),
    ).toMatchObject({ ok: false, error: { code: "LIMIT_EXCEEDED" } });
    expect(ok(await call("report.create", { message: summary })).count).toBe(1);
  });
}, 30000);
test("summary repeats keep detail until a replacement is supplied", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ call }) => {
    ok(await call("report.create", { message: summary, ...detail }));
    ok(await call("report.create", { message: summary }));
    const read = async () =>
      ok(await call("report.show", { fingerprint })).report;
    expect(await read()).toMatchObject({ ...detail, count: 2 });
    ok(await call("report.create", { message: summary, intent: "changed" }));
    expect(await read()).not.toHaveProperty("workaround");
  });
}, 30000);
test("private keys including DSA are masked through their footer or end of detail", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ call }) => {
    for (const prefix of [
      "",
      "RSA",
      "DSA",
      "EC",
      "OPENSSH",
      "ENCRYPTED",
      "PGP",
    ]) {
      const label = [prefix, "PRIVATE", "KEY", prefix === "PGP" ? "BLOCK" : ""]
        .filter(Boolean)
        .join(" ");
      const marker = (side: string) =>
        ["-----", side, " ", label, "-----"].join("");
      const body = marker("BEGIN") + "\r\nMadeUpBody\r\n";
      ok(
        await call("report.create", {
          message: summary,
          intent: body + marker("END") + "\r\nafter",
          friction: body + "tail",
        }),
      );
      const { report } = ok(await call("report.show", { fingerprint }));
      expect(report).toMatchObject({
        intent: "[redacted]\r\nafter",
        friction: "[redacted]",
      });
    }
  });
}, 30000);

test("raw and masked detail totals have independent limits", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ call }) => {
    ok(
      await call("report.create", {
        message: summary,
        intent: '"' + "x".repeat(8190) + '"',
        friction: "y".repeat(8190),
        workaround: '""',
      }),
    );
  });
}, 30000);
