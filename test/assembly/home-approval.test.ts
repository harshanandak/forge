import { spyOn, test, expect, setDefaultTimeout } from "bun:test";
import { approveHomeStart } from "../../src/assembly/serve/home-approval.ts";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import {
  canonicalStartGrant,
  encodeStartGrant,
  type HomeStart,
  type StartGrant,
} from "../../src/contract/home-start.ts";
import type { CloudFetch } from "../../src/ports/cloud-http.ts";
setDefaultTimeout(5000);
const origin = "https://example.org",
  project = "sample",
  deviceKeyId = "abcd".repeat(16),
  folder = "C:\\private\\home";
const pair = (await crypto.subtle.generateKey("Ed25519", true, [
  "sign",
  "verify",
])) as CryptoKeyPair;
const signingPublicKey = (await crypto.subtle.exportKey("jwk", pair.publicKey))
  .x!;
const purpose = "forge/home-start/1";
const start = {
  ok: true,
  purpose,
  device_code: "a".repeat(43),
  user_code: "BCDF-GHJK",
  interval: 1,
  expires_in: 60,
  verification_uri: "/device",
  project,
  scope: { signingPublicKey },
};
const ownerPrincipalId = "owner";
function journey(
  opts: {
    start?: object;
    poll?: object;
    changes?: Partial<StartGrant>;
    offline?: boolean;
    badSignature?: boolean;
  } = {},
) {
  const requests: string[] = [],
    lines: string[] = [],
    waits: number[] = [];
  let grant = "";
  let action: HomeStart;
  const fetch: CloudFetch = async (url, init) => {
    requests.push(init.body!);
    if (opts.offline) throw Error(folder);
    if (url.endsWith("loginstart")) {
      const body = JSON.parse(init.body!) as {
        device: string;
        homeStart: HomeStart;
      };
      action = body.homeStart;
      return Response.json({ ...start, device: body.device, ...opts.start });
    }
    if (opts.poll) return Response.json(opts.poll);
    if (requests.length === 2)
      return Response.json({ ok: false, error: "slow_down" });
    const g = {
      ...action,
      origin,
      serviceProject: project,
      ownerPrincipalId,
      issuedAt: 1000,
      expiresAt: 61000,
      ...opts.changes,
    };
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        pair.privateKey,
        canonicalStartGrant(g),
      ),
    );
    if (opts.badSignature) sig.fill(0);
    return Response.json({
      ok: true,
      format: "forge/home-start-grant/1",
      grant: (grant = encodeStartGrant(g, sig)),
    });
  };
  const args = {
    origin,
    project,
    homeProject: "workshop",
    deviceKeyId,
    folder,
    address: "127.0.0.1",
    port: 8080,
    background: true,
    fetch,
    signal: new AbortController().signal,
    now: () => 2000,
    wait: (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    },
    progress: (line: string) => lines.push(line),
  };
  return { args, requests, lines, waits, issued: () => grant };
}
test("the default clock gives whole milliseconds to the poll time limit", async () => {
  const timeout = spyOn(AbortSignal, "timeout");
  try {
    await approveHomeStart(journey().args);
    expect(timeout.mock.calls.length).toBeGreaterThan(0);
    for (const [delay] of timeout.mock.calls)
      expect(Number.isInteger(delay)).toBe(true);
  } finally {
    timeout.mockRestore();
  }
}, 5000);
test("first approval binds the owner and reveals only the folder label", async () => {
  const { args, requests, lines, waits } = journey();
  expect(await approveHomeStart(args)).toEqual({
    origin,
    project,
    ownerPrincipalId,
    signingPublicKey,
    nonce: (JSON.parse(requests[0]!) as { homeStart: HomeStart }).homeStart
      .nonce,
    expiresAt: 61000,
  });
  expect(
    (JSON.parse(requests[0]!) as { homeStart: HomeStart }).homeStart.project,
  ).toBe("workshop");
  expect(waits).toEqual([1000, 6000]);
  expect(requests.join("")).not.toMatch(/private|salt/i);
  expect(
    (JSON.parse(requests[0]!) as { homeStart: HomeStart }).homeStart
      .folderLabel,
  ).toBe("home");
  expect(lines.join(" ")).toContain("in home at 127.0.0.1 port 8080");
  expect(lines.join(" ")).not.toContain("private");
  expect(lines.join(" ")).toContain("abcd abcd abcd abcd");
  expect(lines.join(" ")).toContain("First approval: this machine will belong");
});
for (const [field, value] of Object.entries({
  origin: "https://other.org",
  project: "other",
  serviceProject: "other",
  address: "192.0.2.10",
  port: 45678,
  background: false,
  folderLabel: "other",
  ownerPrincipalId: "other\u202e",
  deviceKeyId: "1".repeat(64),
  nonce: "2".repeat(64),
  argsHash: "3".repeat(64),
})) {
  test("signed mismatch " + field, async () => {
    const { args } = journey({ changes: { [field]: value } });
    await expect(
      approveHomeStart({ ...args, signingPublicKey }),
    ).rejects.toThrow("Home was not started");
  });
}
for (const [reason, opts] of [
  ["denied", { poll: { ok: false, error: "access_denied" } }],
  ["expired", { poll: { ok: false, error: "expired_token" } }],
  ["unreachable", { offline: true }],
  ["invalid", { badSignature: true }],
  ["invalid", { poll: { ok: true, credential: "private" } }],
  [
    "invalid",
    {
      poll: {
        ok: true,
        credential: "private",
        format: "forge/home-start-grant/1",
        grant: "private",
      },
    },
  ],
  ["does not support", { start: { purpose: undefined } }],
  ["does not support", { start: { purpose: "other" } }],
  [
    "does not support",
    { start: { ok: false, error: { code: "INPUT_INVALID" } } },
  ],
] as const)
  test("refuses " + reason, async () => {
    const { args, requests, lines } = journey(opts);
    await expect(approveHomeStart(args)).rejects.toThrow(
      new RegExp(reason + ".*Home was not started"),
    );
    if (reason === "does not support") {
      expect(requests).toHaveLength(1);
      expect(lines).toEqual([]);
    }
  });
test("key change and cancellation stop before polling", async () => {
  const { args, requests, lines } = journey();
  await expect(
    approveHomeStart({ ...args, signingPublicKey: "A".repeat(43) }),
  ).rejects.toThrow("changed");
  expect(lines).toEqual([]);
  await expect(
    approveHomeStart({ ...args, signal: AbortSignal.abort() }),
  ).rejects.toThrow("cancelled");
  expect(requests).toHaveLength(1);
});
test("ordinary sign-in refuses purpose and mixed answers", async () => {
  const http = createCloudHttp({
    origin,
    project,
    fetch: (url) =>
      Promise.resolve(
        Response.json(
          url.endsWith("loginstart")
            ? { ...start, device: "sample" }
            : {
                ok: true,
                credential: "private",
                grant: "private",
                format: "forge/home-start-grant/1",
              },
        ),
      ),
  });
  await expect(http.loginStart("sample")).rejects.toThrow("failed its checks");
  await expect(http.loginPoll(start.device_code)).rejects.toThrow(
    "failed its checks",
  );
});
test("pinned approval stays quiet about first trust and uses fresh action fields", async () => {
  const first = journey(),
    second = journey();
  for (const { args, lines, requests } of [first, second]) {
    expect(await approveHomeStart({ ...args, signingPublicKey })).toEqual({
      origin,
      project,
      ownerPrincipalId,
      signingPublicKey,
      nonce: (JSON.parse(requests[0]!) as { homeStart: HomeStart }).homeStart
        .nonce,
      expiresAt: 61000,
    });
    expect(lines.join(" ")).not.toMatch(/fingerprint|First approval/);
  }
  const actions = [first, second].map(
    ({ requests }) =>
      (JSON.parse(requests[0]!) as { homeStart: HomeStart }).homeStart,
  );
  expect(actions[0]!.nonce).not.toBe(actions[1]!.nonce);
  expect(actions[0]!.argsHash).not.toBe(actions[1]!.argsHash);
});
test("expiry during backoff prevents polling", async () => {
  const { args, requests } = journey();
  let clock = 2000;
  await expect(
    approveHomeStart({
      ...args,
      monotonic: () => clock,
      wait: () => {
        clock += 60000;
        return Promise.resolve();
      },
    }),
  ).rejects.toThrow("expired");
  expect(requests).toHaveLength(1);
});
test("the HTTP boundary rejects grant-only login and extra Home fields", async () => {
  const grant = {
    ok: true,
    format: "forge/home-start-grant/1",
    grant: "private",
  };
  for (const home of [true, false]) {
    const http = createCloudHttp({
      origin,
      project,
      fetch: () =>
        Promise.resolve(
          Response.json(home ? { ...grant, extra: true } : grant),
        ),
    });
    await expect(
      http.loginPoll(start.device_code, undefined, home),
    ).rejects.toThrow("failed its checks");
  }
});

test("signed clock offsets are bounded independently of the polling deadline", async () => {
  for (const now of [-59000, -4000, 61000, 66000])
    expect(
      (await approveHomeStart({ ...journey().args, now: () => now })).project,
    ).toBe(project);
  await expect(
    approveHomeStart({ ...journey().args, now: () => 121000 }),
  ).rejects.toThrow("approval expired");
  await expect(
    approveHomeStart({ ...journey().args, now: () => -70000 }),
  ).rejects.toThrow("clocks differ by about 71 seconds");
});

test("a signed grant cannot be reused during clock tolerance", async () => {
  const first = journey();
  await approveHomeStart(first.args);
  const second = journey({
    poll: {
      ok: true,
      format: "forge/home-start-grant/1",
      grant: first.issued(),
    },
  });
  await expect(
    approveHomeStart({ ...second.args, now: () => 66000 }),
  ).rejects.toThrow("invalid reply");
});

for (const [code, reason] of [
  ["rate_limited", "too many requests"],
  ["capacity_exceeded", "service is full"],
  ["AUTH_CONFIG_UNAVAILABLE", "not set up"],
  ["issuance_failed", "not set up"],
  ["unknown-private", "invalid reply"],
] as const)
  test(
    "fixed Home refusal for " + code,
    async () => {
      for (const phase of ["start", "poll"]) {
        const { args } = journey({
          [phase]: { ok: false, error: { code, message: "private" } },
        });
        const result = await approveHomeStart(args).catch(
          (error: Error) => error.message,
        );
        expect(result).toContain(reason);
        expect(result).not.toContain("private");
      }
    },
    5000,
  );

test("invalid input names only the field or folder leaf before connecting", async () => {
  const { args, requests } = journey();
  for (const [change, reason] of [
    [{ origin: "http://private" }, "service address"],
    [{ project: "private/" }, "project name"],
    [{ folder: "private/sub/home/" }, "folder home must be an absolute path"],
  ] as const) {
    const result = await approveHomeStart({ ...args, ...change }).catch(
      (error: Error) => error.message,
    );
    expect(result).toContain(reason);
    expect(result).not.toContain("private");
  }
  expect(requests).toEqual([]);
}, 5000);
