import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import type {
  DoorbellPayload,
  DoorbellPort,
} from "../../src/contract/hooks.ts";
import type { DoorbellDeps } from "../../src/contract/runtime.ts";
import * as remote from "../../src/remote/index.ts";
import { configFixture } from "../core/config-fixture.ts";

setDefaultTimeout(30_000);
type Services = {
  fetch(url: URL, init: RequestInit): Promise<Response>;
  delay(ms: number): Promise<void>;
  timeout(ms: number): AbortSignal;
};
const urlEnv = "FORGE_DOORBELL_A_URL",
  secretEnv = "FORGE_DOORBELL_A_KEY";
const target = "https://doorbell.example/private-path",
  key = "fixture-signing-value";
const route = {
  personId: "per_a",
  projectId: "prj_one",
  frontThreadId: "fixture-thread",
  urlEnv,
  secretEnv,
};
const payload = {
  v: 1,
  ring: "ring_a",
  person: "per_a",
  project: "prj_one",
  items: ["itm_a"],
  answers: ["ask_a"],
} as const;
const optional = { session: "ses_a", conversation: "cnv_a" };
const sent = { kind: "sent", status: 202 } as const;
const failed = { kind: "failed" } as const;
const absent = { kind: "not_configured" } as const;
const signature = (body: string, secret = key) =>
  "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
const env = (url = target, secret = key) => ({
  [urlEnv]: url,
  [secretEnv]: secret,
});
const local = (fetch: (req: Request) => Response | Promise<Response>) =>
  Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });

function setup(values: Record<string, string> = env(), doorbells = [route]) {
  const info = mock<DoorbellDeps["log"]["info"]>(),
    read = mock((name: string) => values[name]);
  const deps = {
    config: { ...configFixture(), doorbells },
    secret: read,
    log: { info, warn: info, error: info },
  };
  const fetch = mock<Services["fetch"]>().mockResolvedValue(
    new Response(null, { status: 202 }),
  );
  const delay = mock<Services["delay"]>().mockResolvedValue(undefined);
  const abort = new AbortController();
  const timeout = mock<Services["timeout"]>(
    () => new AbortController().signal,
  ).mockReturnValueOnce(abort.signal);
  const make = Reflect.get(remote, "doorbellWith") as
    ((d: DoorbellDeps, s: Services) => DoorbellPort) | undefined;
  return {
    deps,
    read,
    info,
    fetch,
    delay,
    timeout,
    abort,
    port: make?.(deps, { fetch, delay, timeout }),
  };
}

test("H1 doorbell sends exact signed ID bytes", async () => {
  const received = mock<(req: unknown) => void>();
  const server = local(async (req) => {
    const body = await req.text(),
      sig = req.headers.get("x-forge-signature");
    received([req.method, req.headers.get("content-type"), sig, body]);
    return new Response(null, { status: sig === signature(body) ? 202 : 401 });
  });
  try {
    const minimal =
      '{"v":1,"ring":"ring_a","person":"per_a","project":"prj_one","items":["itm_a"],"answers":["ask_a"]}';
    const full = minimal.replace(
      '"items"',
      '"session":"ses_a","conversation":"cnv_a","items"',
    );
    for (const [fields, secret, bytes, expected] of [
      [{}, key, minimal, sent],
      [optional, key, full, sent],
      [optional, "wrong-key", full, { ...failed, status: 401 }],
    ] as const) {
      const { deps } = setup(env(server.url.href, secret));
      const extras = {
        text: key,
        url: target,
        secret,
        frontThreadId: route.frontThreadId,
      };
      const ring = () =>
        remote.createDoorbell(deps).ring({ ...payload, ...fields, ...extras });
      expect(
        await Promise.resolve()
          .then(ring)
          .catch(() => undefined),
      ).toEqual(expected);
      expect(received.mock.lastCall).toEqual([
        ["POST", "application/json", signature(bytes, secret), bytes],
      ]);
    }
    expect(received.mock.calls).toHaveLength(3);
  } finally {
    await server.stop(true);
  }
});

test("H1 doorbell refuses malformed IDs before fetch", async () => {
  const { port, fetch } = setup();
  for (const field of ["ring", "person", "project", "session", "conversation"])
    expect(await port?.ring({ ...payload, [field]: "bad" })).toEqual(failed);
  for (const field of ["items", "answers"])
    for (const value of [["bad"], null])
      expect(await port?.ring({ ...payload, [field]: value })).toEqual(failed);
  expect(
    await port?.ring({ ...payload, v: 2 } as unknown as DoorbellPayload),
  ).toEqual(failed);
  expect(fetch.mock.calls).toEqual([]);
  expect(await port?.ring({ ...payload, ...optional })).toEqual(sent);
  expect(fetch.mock.calls).toHaveLength(1);
});

test("H1 doorbell selects only its configured pair and secret names", async () => {
  const second = { ...route, personId: "per_b", projectId: "prj_two" };
  const first = {
    ...route,
    urlEnv: "FORGE_DOORBELL_B_URL",
    secretEnv: "FORGE_DOORBELL_B_KEY",
  };
  const other = {
    ...payload,
    person: second.personId,
    project: second.projectId,
  };
  const wrongPair = { ...other, project: payload.project };
  const cases = [
    [[first, second], other, env(), [urlEnv, secretEnv], sent],
    [[first, second], wrongPair, env(), [], absent],
    [[], other, env(), [], absent],
    [[{ ...second, urlEnv: "SLACK_BOT_TOKEN" }], other, env(), [], absent],
    [[{ ...second, secretEnv: "SLACK_BOT_TOKEN" }], other, env(), [], absent],
    [[second], other, {}, [urlEnv], absent],
    [[second], other, { [urlEnv]: target }, [urlEnv, secretEnv], absent],
  ] as const;
  for (const [rows, pair, values, reads, expected] of cases) {
    const { port, read, fetch } = setup(values, [...rows]);
    expect(port?.configured(pair.person, pair.project)).toBe(expected === sent);
    expect(await port?.ring(pair)).toEqual(expected);
    expect(read.mock.calls.flat()).toEqual([...reads, ...reads]);
    expect(fetch.mock.calls.map(([url]) => url.href)).toEqual(
      expected === sent ? [target] : [],
    );
  }
});

const allowed = [
  "https://doorbell.example/a",
  "http://127.0.0.2/a",
  "http://[::1]/a",
];
const refused = [
  "http://localhost/a",
  "http://doorbell.example/a",
  "not a url",
  "https://user:pass@doorbell.example/a",
  "https://doorbell.example/a#private",
];
test.each([...allowed, ...refused])(
  "H1 doorbell enforces endpoint policy for %s",
  async (url) => {
    const { port, fetch } = setup(env(url)),
      safe = allowed.includes(url);
    expect(port?.configured(payload.person, payload.project)).toBe(safe);
    expect(await port?.ring(payload)).toEqual(safe ? sent : absent);
    expect(fetch.mock.calls.map(([url]) => url.href)).toEqual(
      safe ? [url] : [],
    );
  },
);

const retries = [
  ...[202, 302, 400, 401, 403, 404].map((status) => [status, null] as const),
  [408, 202],
  [429, 403],
  [500, 503],
  [599, "network"],
  ["network", 204],
  ["timeout", 200],
] as const;
const retryLabel =
  "H1 doorbell retries only frozen outcomes once for %s then %s";
test.each(retries)(retryLabel, async (first, second) => {
  const { port, fetch, delay, timeout, abort, info } = setup();
  fetch.mockImplementation(async (_url, { signal }) => {
    const response = fetch.mock.calls.length === 1 ? first : second;
    if (response === "timeout") {
      const signaled = new Promise<void>((resolve) =>
        signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      abort.abort();
      await signaled;
    }
    if (typeof response !== "number") throw new Error(target + key);
    return new Response(null, { status: response });
  });
  const result = await port?.ring(payload);
  const status = second ?? first,
    count = second === null ? 1 : 2;
  const kind =
    typeof status === "number" && status >= 200 && status < 300
      ? "sent"
      : "failed";
  const fields = typeof status === "number" ? { status } : {};
  expect<unknown>(result).toEqual({ kind, ...fields });
  const { ring, person, project } = payload;
  expect(info.mock.calls).toEqual([
    ["hub.doorbell", { ring, person, project, outcome: kind, ...fields }],
  ]);
  expect(delay.mock.calls).toEqual(count === 1 ? [] : [[30_000]]);
  expect(timeout.mock.calls).toEqual(
    Array.from({ length: count }, () => [5_000]),
  );
  const calls = fetch.mock.calls;
  const signals = calls.map(([, init]) => init.signal);
  expect<unknown>(signals).toEqual(
    timeout.mock.results.map(({ value }) => value),
  );
  expect(new Set(signals).size).toBe(count);
  const bytes = calls.map(([url, init]) => [url.href, init.body, init.headers]);
  expect<unknown>(bytes).toEqual(Array.from({ length: count }, () => bytes[0]));
  if (first === "timeout") expect(signals[0]?.aborted).toBe(true);
  const body = calls[0]?.[1].body;
  if (typeof body !== "string") throw new Error("Expected signed bytes");
  const output = JSON.stringify([result, info.mock.calls]);
  for (const value of [
    key,
    target,
    "private-path",
    route.frontThreadId,
    body,
    signature(body),
  ])
    expect(output).not.toContain(value);
});

test("H1 doorbell never forwards redirects", async () => {
  const receive = mock(() => new Response());
  const sink = local(receive),
    redirect = local(() => Response.redirect(sink.url.href, 307));
  try {
    const url = redirect.url.href,
      f = setup(env(url));
    f.fetch.mockImplementation((url, init) => fetch(url, init));
    expect(await f.port?.ring(payload)).toEqual(failed);
    expect(
      f.fetch.mock.calls.map(([url, init]) => [url.href, init.redirect]),
    ).toEqual([
      [url, "error"],
      [url, "error"],
    ]);
    expect(receive.mock.calls).toEqual([]);
  } finally {
    await Promise.all([redirect.stop(true), sink.stop(true)]);
  }
});
