import { expect, test } from "bun:test";
import { redactDoctorReport } from "../../src/assembly/doctor-redactor.ts";
const facts = { hosts: ["localbox"], users: ["riley"], homes: ["custom-root"] };
function share(value: unknown) {
  const result = redactDoctorReport(value, facts);
  if (!result.ok) throw Error(result.reason);
  return result.text;
}
for (const [rule, value] of Object.entries({
  secret: "glpat-" + "a".repeat(18),
  authorization: "Bearer abc123",
  ipv4: "192.168.2.4",
  ipv6: "[fe80::abcd%eth0]",
  full: "2001:db8:0:0:0:0:0:1",
  host: "localbox",
  dns: "machine.example.org",
  tailnet: "box.team.ts.net",
  user: "riley",
  home: "custom-root",
  linux: "/home/unknown/file",
  mac: "/Users/unknown/file",
  windows: "C:\\Users\\unknown\\file",
  escaped: String.raw`D:\\Users\\unknown\\file`,
  forward: "C:/Users/unknown/file",
})) {
  test(rule, () => expect(share(value)).not.toContain(JSON.stringify(value)));
}
test("future keys and nested values", () => {
  const result = share({ future: [{ riley: ["riley"] }] });
  expect(result).toBe('{"future":[{"[hidden-1]":["[hidden-1]"]}]}');
});
test("colliding keys survive", () =>
  expect(
    Object.keys(JSON.parse(share({ riley: 1, "[hidden-1]": 2 })) as object),
  ).toHaveLength(2));
test("readable diagnostics", () => {
  const value = [
    "1.2.3",
    "2026-12-26T10:00:01Z",
    "ab12".repeat(16),
    "check.runtime.version",
    "device-health",
    true,
    null,
    42,
  ];
  expect(share(value)).toBe(JSON.stringify(value));
});
test("finished scan refuses newly introduced facts", () =>
  expect(
    redactDoctorReport("riley", { ...facts, hosts: ["hidden-1"] }),
  ).toEqual({ ok: false, reason: "residual" }));
const cycle: unknown[] = [];
cycle.push(cycle);
for (const [name, value] of Object.entries({
  cycle,
  unsupported: [undefined],
  oversize: Array.from({ length: 1049 }, () => " ".repeat(1000)),
  longString: "a".repeat(8193),
  nonfinite: Infinity,
  date: new Date(),
})) {
  test(name, () =>
    expect(redactDoctorReport(value, facts)).toEqual({
      ok: false,
      reason: "invalid",
    }),
  );
}
test("credential context", () =>
  expect(share({ password: "short" })).not.toContain("short"));
test("repeated credential in earlier diagnostics", () =>
  expect(share({ detail: "short", password: "short" })).toBe(
    '{"detail":"[hidden-1]","password":"[hidden-1]"}',
  ));
for (const value of [
  "build.company.co.uk",
  "machine.corp.ai",
  "例子.公司",
  "host.doctor.check",
  "check.runtime.version.internal",
  "see doctor.check here",
  "１９２.１６８.２.４",
  "ｆｅ８０：：１",
  "ｍａｃｈｉｎｅ．ａｉ",
  "ｇｌｐａｔ－" + "ａ".repeat(18),
]) {
  test(`hide dotted names and normalized sensitive data: ${value}`, () =>
    expect(share(value)).toBe('"[hidden-1]"'));
}
test("exact Forge names survive the finished scan", () =>
  expect(share("doctor.check")).toBe('"doctor.check"'));
test("credential objects hide nested keys through arrays", () =>
  expect(share({ credentials: [{ "short-private-value": true }] })).toBe(
    '{"credentials":[{"[hidden-1]":"[hidden-2]"}]}',
  ));
test("both scans allow only complete supplied names", () =>
  expect(
    redactDoctorReport(
      ["issue.create", "host.issue.create", "ISSUE.CREATE"],
      facts,
      new Set(["issue.create"]),
    ),
  ).toEqual({ ok: true, text: '["issue.create","[hidden-1]","[hidden-2]"]' }));
