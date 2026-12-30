import { fixture } from "../../core/async-handlers/fixture.ts";
import { fetchFromDevice } from "../../../src/assembly/artifact-transfer/connect.ts";
import { expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  answerArtifactRequests,
  type OfferLookup,
} from "../../../src/assembly/artifact-transfer/answer.ts";
import {
  fetchArtifact,
  type ArtifactFetch,
} from "../../../src/assembly/artifact-transfer/fetch.ts";
import {
  ARTIFACT_BYTES,
  MESSAGE_BYTES,
  readRequest,
  writeRequest,
} from "../../../src/assembly/artifact-transfer/format.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { digest, refuse } from "../../../src/core/trust/index.ts";
import { memory } from "../../adapters/artifact-store/memory.ts";

const { signal } = new AbortController();
const body = Buffer.alloc(2 * MESSAGE_BYTES + 5, 7);
const asked = {
  namespace: "example.org/one",
  project: randomUUID(),
  digest: digest(body),
};
const { publicKey } = generateKeyPairSync("ed25519");
const laptop = { nodeId: "laptop", publicKey };
const unscanned = () =>
  Promise.resolve({ scanned: false, personalData: false });
const text = (reply: Uint8Array) =>
  Buffer.from(reply.subarray(0, 200)).toString().split("\n")[0];
const head = (size: number, of = asked.digest) =>
  Buffer.from(`forge-artifact/1 ${of} ${size}\n`);

async function holding(bytes: Uint8Array = body) {
  const held = memory();
  const key = randomUUID();
  await held.store.put(key, bytes, {
    expectedDigest: digest(bytes),
    maxBytes: bytes.length,
  });
  const lookup: OfferLookup = (request, { nodeId }) =>
    Promise.resolve(
      nodeId === "laptop" &&
        request.project === asked.project &&
        request.namespace === asked.namespace &&
        request.digest === digest(bytes)
        ? { store: held.store, key }
        : undefined,
    );
  return { ...held, key, lookup, answer: answerArtifactRequests(lookup) };
}
async function outcome(
  exchange: ArtifactFetch["exchange"],
  change: Partial<ArtifactFetch> = {},
  cancel = signal,
) {
  const own = memory();
  const fetched = await fetchArtifact(
    {
      ...asked,
      exchange,
      store: own.store,
      refuseSecrets: unscanned,
      ...change,
    },
    cancel,
  ).catch((error: unknown) => {
    if (!(error instanceof ForgeFailure)) throw error;
    return error.error;
  });
  return { fetched, names: own.names(), own };
}

test("an artifact arrives whole under a new key", async () => {
  const { answer, key } = await holding();
  const { fetched, own } = await outcome((r, s) => answer(r, laptop, s));
  if (!("key" in fetched)) throw new Error(fetched.message);
  expect(fetched).toMatchObject({ digest: asked.digest, size: body.length });
  expect(fetched.key).not.toBe(key);
  const options = { maxBytes: ARTIFACT_BYTES };
  expect((await own.store.get(fetched.key, options)).body).toEqual(
    Uint8Array.from(body),
  );
}, 5000);

test("an empty artifact and one of exactly the limit fit, one byte more does not", async () => {
  for (const size of [0, ARTIFACT_BYTES, ARTIFACT_BYTES + 1]) {
    const bytes = Buffer.alloc(size, 1);
    const { answer } = await holding(bytes);
    const { fetched } = await outcome((r, s) => answer(r, laptop, s), {
      digest: digest(bytes),
    });
    if (size <= ARTIFACT_BYTES) expect(fetched).toMatchObject({ size });
    else {
      const request = writeRequest({ ...asked, digest: digest(bytes) }, 0);
      expect(text(await answer(request, laptop, signal))).toBe(
        "forge-artifact/1 refused too-large",
      );
      expect(fetched).toMatchObject({
        message:
          "The other device holds more bytes than one download may carry. Nothing was stored.",
      });
    }
  }
}, 15_000);

test("an unknown digest, another project and a stranger get the same answer", async () => {
  const { answer } = await holding();
  const refused = "forge-artifact/1 refused not-offered\n";
  for (const [change, nodeId] of [
    [{ digest: digest("other") }, "laptop"],
    [{ project: randomUUID() }, "laptop"],
    [{ namespace: "example.org/two" }, "laptop"],
    [{}, "stranger"],
  ] as const) {
    const request = writeRequest({ ...asked, ...change }, 0);
    const reply = await answer(request, { nodeId, publicKey }, signal);
    expect(Buffer.from(reply).toString()).toBe(refused);
  }
}, 5000);

test("damaged and deleted bytes are never sent", async () => {
  const held = await holding();
  held.change(held.key);
  const ask = () => answerText(held.answer);
  expect(await ask()).toBe("forge-artifact/1 refused unusable");
  await held.store.delete(held.key);
  expect(await ask()).toBe("forge-artifact/1 refused unusable");
}, 5000);
async function answerText(answer: ReturnType<typeof answerArtifactRequests>) {
  return text(await answer(writeRequest(asked, 0), laptop, signal));
}

test("a request that is not one strict line in range is an error", async () => {
  const { answer } = await holding();
  const good = writeRequest(asked, 0).toString();
  for (const bad of [
    "",
    `${good}\n`,
    ` ${good}`,
    good.replace("/1", "/2"),
    `${good}1`,
    good.replace(/0$/, String(body.length)),
    good.replace("example.org/one", "example.org/one two"),
    good + " ".repeat(2000),
  ])
    await expect(answer(Buffer.from(bad), laptop, signal)).rejects.toThrow(
      "Invalid artifact request",
    );
}, 5000);

test("open requests are few per caller and in total, one read at a time, and a closed connection frees them", async () => {
  const held = await holding();
  let reading = 0;
  let most = 0;
  const get = async (key: string, options: { signal?: AbortSignal }) => {
    most = Math.max(most, ++reading);
    await new Promise((_, reject) => {
      options.signal?.addEventListener("abort", () => reject(new Error(key)));
    }).finally(() => reading--);
    throw new Error("unreachable");
  };
  const stuck = { store: { get }, key: held.key };
  let hang = true;
  const lookup: OfferLookup = (request, device, over) =>
    hang ? Promise.resolve(stuck) : held.lookup(request, device, over);
  const answer = answerArtifactRequests(lookup);
  const line = new AbortController();
  const ask = (nodeId: string, over: AbortSignal) =>
    answer(writeRequest(asked, 0), { nodeId, publicKey }, over);
  const busy = "forge-artifact/1 refused busy";
  const mine = Array.from({ length: 4 }, () => ask("laptop", line.signal));
  expect(text(await ask("laptop", signal))).toBe(busy);
  const rest = Array.from({ length: 12 }, (_, n) =>
    ask(`other-${n % 3}`, line.signal),
  );
  expect(text(await ask("one-more", signal))).toBe(busy);
  line.abort();
  for (const each of await Promise.allSettled([...mine, ...rest]))
    expect(each.status).toBe("rejected");
  expect(await answerText(answerArtifactRequests(lookup, 20))).toBe(busy);
  hang = false;
  expect(text(await ask("laptop", signal))).toBe(text(head(body.length)));
  expect({ most, reading }).toEqual({ most: 1, reading: 0 });
}, 5000);

const fullPiece = MESSAGE_BYTES - 1024;
for (const size of [0, fullPiece + 1])
  test(`a ${size}-byte transfer continues from the requested offset through its final piece`, async () => {
    const bytes = Buffer.alloc(size, 7);
    const of = digest(bytes);
    const offsets: number[] = [];
    const { fetched } = await outcome(
      (request) => {
        const at = readRequest(request)!.position;
        offsets.push(at);
        return Promise.resolve(
          Buffer.concat([head(size, of), bytes.subarray(at, at + fullPiece)]),
        );
      },
      { digest: of },
    );
    expect(fetched).toMatchObject({ size, digest: of });
    expect(offsets).toEqual(size ? [0, fullPiece] : [0]);
  }, 5000);

test("one-byte nonfinal replies stop on the first answer and store nothing", async () => {
  const bytes = Buffer.from("abc");
  const of = digest(bytes);
  let calls = 0;
  const { fetched, names } = await outcome(
    () => {
      const at = calls++;
      return Promise.resolve(
        Buffer.concat([head(bytes.length, of), bytes.subarray(at, at + 1)]),
      );
    },
    { digest: of },
  );
  expect(fetched).toMatchObject({
    code: "VERIFY_FAILED",
    message: "The other device stopped sending partway. Nothing was stored.",
  });
  expect(calls).toBe(1);
  expect(names).toEqual([]);
}, 5000);

const wrong = Buffer.from(body);
wrong[0] = 0;
const pieces = (of: Uint8Array, announced = of.length) => {
  let at = 0;
  return () => {
    const piece = of.subarray(at, at + fullPiece);
    at += piece.length;
    return Promise.resolve(Buffer.concat([head(announced), piece]));
  };
};
const cases: readonly [string, () => ArtifactFetch["exchange"], string][] = [
  [
    "an offline holder",
    () => () => Promise.reject(new Error("offline")),
    "The other device did not answer. It may be offline.",
  ],
  [
    "a lost connection",
    () => {
      const next = pieces(body);
      let calls = 0;
      return () => (calls++ ? Promise.reject(new Error("cut")) : next());
    },
    "The connection to the other device was lost during the download.",
  ],
  [
    "bytes with a wrong digest",
    () => pieces(wrong),
    "The bytes received do not match their digest.",
  ],
  [
    "too many bytes",
    () => pieces(body, body.length - 1),
    "The other device sent more bytes than it announced.",
  ],
  [
    "a size over the limit",
    () => pieces(body, ARTIFACT_BYTES + 1),
    "The other device holds more bytes than one download may carry.",
  ],
  [
    "a holder that sends nothing more",
    () => pieces(body, body.length + 1),
    "The other device stopped sending partway.",
  ],
  [
    "another artifact",
    () => () => Promise.resolve(head(0, digest("other"))),
    "The other device sent a different artifact.",
  ],
  [
    "words of the holder's own",
    () => () =>
      Promise.resolve(Buffer.from("forge-artifact/1 refused run me\n")),
    "The other device sent an answer Forge cannot read.",
  ],
  [
    "a message over the limit",
    () => () =>
      Promise.resolve(
        Buffer.concat([head(body.length), body.subarray(0, MESSAGE_BYTES)]),
      ),
    "The other device sent an answer Forge cannot read.",
  ],
];
for (const [name, exchange, message] of cases)
  test(`${name} stores nothing and is named`, async () => {
    const { fetched, names } = await outcome(exchange());
    expect(fetched).toMatchObject({
      message: `${message} Nothing was stored.`,
    });
    expect(names).toEqual([]);
  }, 5000);

test("a cancelled and a slow download store nothing and are told apart", async () => {
  const cancel = new AbortController();
  const next = pieces(body);
  const cancelled = await outcome(
    () => {
      cancel.abort();
      return next();
    },
    {},
    cancel.signal,
  );
  expect(cancelled.fetched).toMatchObject({ code: "INVOCATION_CANCELLED" });
  const slow = await outcome(
    (_, over) =>
      new Promise((_resolve, reject) =>
        over.addEventListener("abort", () => reject(new Error("late"))),
      ),
    { timeoutMs: 20 },
  );
  expect(slow.fetched).toMatchObject({ code: "INVOCATION_TIMEOUT" });
  expect([...cancelled.names, ...slow.names]).toEqual([]);
}, 5000);

test("a secret, a failed store and a request without a digest store nothing", async () => {
  const secret = await outcome(pieces(body), {
    refuseSecrets: () => refuse("SECRET_FOUND", "Looks like a secret"),
  });
  expect(secret.fetched).toMatchObject({ code: "SECRET_FOUND" });
  const broken = memory();
  const failed = await outcome(pieces(body), {
    store: {
      ...broken.store,
      async put(...args) {
        await broken.store.put(...args);
        await broken.store.get(randomUUID(), { maxBytes: 0 });
        throw new Error("unreachable");
      },
    },
  });
  expect(failed.fetched).toMatchObject({
    message: "This device could not store the artifact. Nothing was stored.",
  });
  const stuck = memory();
  const kept = await outcome(pieces(body), {
    store: {
      async put(...args) {
        await stuck.store.put(...args);
        await stuck.store.get(randomUUID(), { maxBytes: 0 });
        throw new Error("unreachable");
      },
      delete: () => Promise.reject(new Error("disk")),
    },
  });
  expect(kept.fetched).toMatchObject({
    message: `This device could not store the artifact. An unused copy may remain on this device under the key ${stuck.names()[0]}.`,
  });
  const vague = await outcome(pieces(body), { digest: "latest" });
  expect(vague.fetched).toMatchObject({ code: "INPUT_INVALID" });
  expect([...secret.names, ...broken.names(), ...vague.names]).toEqual([]);
}, 5000);

for (const code of ["SERVICE_EXPIRED", "INVOCATION_TIMEOUT"])
  test(`${code} while the connector closes removes the finished download`, async () => {
    let expired = false;
    const cancel = new AbortController();
    const own = memory();
    const result = fetchFromDevice(
      async (_, _signal, use) => {
        const saved = await use({ exchange: pieces(body) });
        expect(own.names()).toHaveLength(1);
        await Promise.resolve();
        if (code === "SERVICE_EXPIRED") cancel.abort();
        else expired = true;
        return saved;
      },
      "laptop",
      { ...asked, store: own.store, refuseSecrets: unscanned },
      cancel.signal,
      () => {
        if (cancel.signal.aborted || expired) refuse(code, "Stopped");
      },
    );
    await expect(result).rejects.toMatchObject({
      error: { code },
    });
    expect(own.names()).toEqual([]);
  }, 5000);

test("runtime cancellation reports a failed local cleanup without waiting for disconnect", async () => {
  const cancel = new AbortController();
  const own = memory();
  let attempts = 0;
  const f = fixture("async ({services}) => (await services.fetch()).key");
  const result = await f
    .runtime({
      services: (_instance, _context, scope) =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            fetch: () =>
              fetchFromDevice(
                async (_, _signal, use) => {
                  try {
                    return await use({ exchange: pieces(body) });
                  } finally {
                    await new Promise(() => {});
                  }
                },
                "laptop",
                {
                  ...asked,
                  refuseSecrets: unscanned,
                  store: {
                    async put(...args) {
                      await own.store.put(...args);
                      cancel.abort();
                      throw new Error("private write details");
                    },
                    async delete() {
                      attempts++;
                      await Promise.resolve();
                      throw new Error("private delete details");
                    },
                  },
                },
                scope.signal,
                () => {
                  if (scope.signal.aborted)
                    refuse("SERVICE_EXPIRED", "Cancelled");
                },
                scope.onCleanup,
              ),
          },
        }),
    })
    .invoke(f.request, { signal: cancel.signal });
  expect(result).toMatchObject({
    ok: false,
    error: { code: "INVOCATION_CANCELLED" },
  });
  expect(own.names()).toHaveLength(1);
  expect(result.warnings).toEqual([
    {
      code: "SERVICE_CLEANUP_FAILED",
      message: `An unused copy may remain on this device under the key ${own.names()[0]}.`,
    },
  ]);
  expect(attempts).toBe(1);
  expect(JSON.stringify(result)).not.toContain("private");
}, 5000);

test("runtime cleanup leaves a delivered download intact", async () => {
  const own = memory();
  const f = fixture("async ({services}) => (await services.fetch()).key");
  const result = await f
    .runtime({
      services: (_instance, _context, scope) =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            fetch: () =>
              fetchFromDevice(
                (_, _signal, use) => use({ exchange: pieces(body) }),
                "laptop",
                { ...asked, store: own.store, refuseSecrets: unscanned },
                scope.signal,
                () => scope.signal.throwIfAborted(),
                scope.onCleanup,
              ),
          },
        }),
    })
    .invoke(f.request);
  expect(own.names()).toHaveLength(1);
  expect(result).toMatchObject({
    ok: true,
    result: own.names()[0],
    warnings: [],
  });
}, 5000);
