import { test, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { ArtifactStore } from "../../../src/ports/artifact-store.ts";

interface Fixture {
  store: ArtifactStore;
  change(this: void, key: string): void;
  names(this: void): string[];
  close(): void;
}
const data = new Uint8Array([0, 255, 4]);
function options(bytes: Uint8Array = data) {
  return {
    expectedDigest:
      "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    maxBytes: bytes.length,
  };
}
export function conformance(factory: () => Fixture) {
  function scenario(
    name: string,
    run: (fixture: Fixture, key: string) => Promise<void>,
  ) {
    test(name, async () => {
      const fixture = factory();
      const key = randomUUID();
      try {
        await run(fixture, key);
        expect(fixture.names().filter((n) => n !== key)).toEqual([]);
      } finally {
        fixture.close();
      }
    });
  }
  scenario(
    "empty and binary round trip after deletion",
    async ({ store }, key) => {
      expect(await store.delete(key)).toBe(false);
      await expect(store.get(key, options())).rejects.toThrow("BLOB_MISSING");
      for (const body of [new Uint8Array(), data]) {
        const opts = options(body);
        expect(await store.put(key, body, opts)).toEqual({
          digest: opts.expectedDigest,
          size: body.length,
          created: true,
        });
        expect(await store.get(key, opts)).toEqual({ body, size: body.length });
        expect(await store.delete(key)).toBe(true);
      }
    },
  );
  scenario(
    "a reader cannot mutate the stored bytes",
    async ({ store }, key) => {
      const opts = options();
      await store.put(key, data, opts);
      const { body } = await store.get(key, opts);
      body.fill(0);
      expect((await store.get(key, opts)).body).toEqual(data);
    },
  );
  scenario(
    "Windows and Linux paths and bad keys touch nothing",
    async ({ store, names }, key) => {
      for (const invalid of [
        "",
        key.toUpperCase(),
        key + "\n",
        "../" + key,
        "a".repeat(64),
        "CON",
        "..\\" + key,
        "C:\\" + key,
        "/" + key,
      ]) {
        await expect(store.put(invalid, data, options())).rejects.toThrow(
          "BLOB_UNAVAILABLE",
        );
        await expect(store.get(invalid, options())).rejects.toThrow(
          "BLOB_UNAVAILABLE",
        );
        await expect(store.stat(invalid)).rejects.toThrow("BLOB_UNAVAILABLE");
        await expect(store.batchStat([invalid])).rejects.toThrow(
          "BLOB_UNAVAILABLE",
        );
        await expect(store.delete(invalid)).rejects.toThrow("BLOB_UNAVAILABLE");
      }
      expect(names()).toEqual([]);
    },
  );
  scenario("wrong digest", async ({ store, names }, key) => {
    await expect(
      store.put(key, data, options(new Uint8Array(3))),
    ).rejects.toThrow("BLOB_DIGEST_MISMATCH");
    expect(names()).toEqual([]);
  });
  scenario("size cap", async ({ store, names }, key) => {
    let advanced = false;
    async function* parts() {
      yield Promise.resolve(data.slice(0, 2));
      yield Promise.resolve(data.slice(2));
      advanced = true;
    }
    await expect(
      store.put(key, parts(), { ...options(), maxBytes: 2 }),
    ).rejects.toThrow("BLOB_TOO_LARGE");
    expect(advanced).toBe(false);
    expect(names()).toEqual([]);
  });
  scenario("broken stream", async ({ store, names }, key) => {
    async function* broken() {
      yield Promise.resolve(data);
      throw new Error("broken");
    }
    await expect(store.put(key, broken(), options())).rejects.toThrow(
      "BLOB_UPLOAD_INTERRUPTED",
    );
    expect(names()).toEqual([]);
  });
  scenario("abort during write", async ({ store, names }, key) => {
    const controller = new AbortController();
    async function* parts() {
      yield Promise.resolve(data);
      controller.abort();
    }
    await expect(
      store.put(key, parts(), { ...options(), signal: controller.signal }),
    ).rejects.toThrow("BLOB_UPLOAD_INTERRUPTED");
    expect(names()).toEqual([]);
  });
  for (const [outcome, settle] of Object.entries({
    fails: () => Promise.reject(new Error("cleanup")),
    hangs: () => new Promise<never>(() => {}),
  }))
    scenario(
      "abort closes a stalled input once even when its cleanup " + outcome,
      async ({ store, names }, key) => {
        const controller = new AbortController();
        const stalled = Promise.withResolvers<void>();
        let closed = 0;
        const input = {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              stalled.resolve();
              return new Promise<never>(() => {});
            },
            return: () => {
              closed++;
              return settle();
            },
          }),
        };
        const writing = store.put(key, input, {
          ...options(),
          signal: controller.signal,
        });
        await stalled.promise;
        controller.abort();
        await expect(writing).rejects.toThrow("BLOB_UPLOAD_INTERRUPTED");
        expect(closed).toBe(1);
        expect(names()).toEqual([]);
      },
    );
  scenario("reader during multipart write", async ({ store }, key) => {
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    async function* parts() {
      yield Promise.resolve(data.slice(0, 1));
      ready.resolve();
      await resume.promise;
      yield Promise.resolve(data.slice(1));
    }
    const writing = store.put(key, parts(), options());
    await ready.promise;
    try {
      await expect(store.get(key, options())).rejects.toThrow("BLOB_MISSING");
    } finally {
      resume.resolve();
    }
    expect((await writing).created).toBe(true);
    expect((await store.get(key, options())).body).toEqual(data);
  });
  scenario(
    "concurrent and repeated puts preserve original",
    async ({ store }, key) => {
      const put = () => store.put(key, data, options());
      const results = await Promise.all([put(), put()]);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect((await put()).created).toBe(false);
      const other = new Uint8Array([2]);
      await expect(store.put(key, other, options(other))).rejects.toThrow(
        "BLOB_DIGEST_MISMATCH",
      );
      expect((await store.get(key, options())).body).toEqual(data);
    },
  );
  scenario(
    "unverified get refuses changed content before returning",
    async ({ store, change }, key) => {
      await store.put(key, data, options());
      change(key);
      await expect(store.get(key, options())).rejects.toThrow(
        "BLOB_DIGEST_MISMATCH",
      );
    },
  );
  scenario(
    "stat and bounded batch omit missing keys",
    async ({ store }, key) => {
      expect(await store.stat(key)).toBeUndefined();
      await store.put(key, data, options());
      const info = { key, size: 3 };
      expect(await store.stat(key)).toEqual(info);
      expect(await store.batchStat([randomUUID(), key])).toEqual(
        new Map([[key, info]]),
      );
      expect(
        (await store.batchStat(Array.from({ length: 100 }, () => key))).size,
      ).toBe(1);
      await expect(
        store.batchStat(Array.from({ length: 101 }, () => key)),
      ).rejects.toThrow("BLOB_BATCH_LIMIT");
    },
  );
  scenario(
    "size cap before reading or checking digest even for ranges",
    async ({ store }, key) => {
      await store.put(key, data, options());
      for (const maxBytes of [2, NaN, 3.5, Infinity]) {
        await expect(
          store.get(key, {
            maxBytes,
            expectedDigest: "wrong",
            range: { start: 0, end: 1 },
          }),
        ).rejects.toThrow("BLOB_TOO_LARGE");
      }
    },
  );
  scenario(
    "both range edges and verification outside range",
    async ({ store }, key) => {
      await store.put(key, data, options());
      for (const start of [0, 2]) {
        const range = { start, end: start + 1 };
        expect(await store.get(key, { ...options(), range })).toEqual({
          size: 1,
          body: data.slice(start, start + 1),
        });
        await expect(
          store.get(key, {
            ...options(),
            expectedDigest: options(data.slice(start, start + 1))
              .expectedDigest,
            range,
          }),
        ).rejects.toThrow("BLOB_DIGEST_MISMATCH");
      }
    },
  );
  scenario("rejects invalid ranges", async ({ store }, key) => {
    await store.put(key, data, options());
    for (const [start, end] of [
      [-1, 1],
      [0, 4],
      [2, 1],
      [1, 1],
      [0.5, 2],
      [0, 1.5],
    ] as const)
      await expect(
        store.get(key, { maxBytes: 3, range: { start, end } }),
      ).rejects.toThrow("BLOB_INVALID_RANGE");
  });
}
