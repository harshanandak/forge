import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  activeDek,
  DekCache,
  dekCacheId,
  type KeyWrapPort,
  platformKeyWrap,
  rewrapDeks,
  V3_DEK,
} from "../../cloud/src/v3-dek.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

const timeout = 30_000;
const scope = { project: "a", scope: "do-1" };
const newKek = () => randomBytes(32).toString("base64url");

const database = (): SqlDatabase =>
  writableStore(browserStorage(new Database(":memory:")).storage);

function counting(wrap: KeyWrapPort) {
  let unwraps = 0;
  const port: KeyWrapPort = {
    kekId: wrap.kekId,
    wrap: (dek, context) => wrap.wrap(dek, context),
    unwrap: (kekId, wrapped, context) => {
      unwraps += 1;
      return wrap.unwrap(kekId, wrapped, context);
    },
  };
  return { port, unwraps: () => unwraps };
}

async function codeOf(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
  return undefined;
}

test(
  "no platform key means no Tier 1 wrapper, and malformed keys are refused",
  () => {
    expect(platformKeyWrap({})).toBeUndefined();
    for (const bad of ["", "short", `${newKek()}=`, 7])
      expect(() => platformKeyWrap({ CLOUD_KEK_CURRENT: bad })).toThrow(
        "CLOUD_KEK_CURRENT",
      );
    expect(() =>
      platformKeyWrap({ CLOUD_KEK_CURRENT: newKek(), CLOUD_KEK_PREVIOUS: "x" }),
    ).toThrow("CLOUD_KEK_PREVIOUS");
  },
  timeout,
);

test(
  "the first use creates one wrapped data key and later uses return the same key",
  async () => {
    const db = database();
    const kek = newKek();
    const wrap = platformKeyWrap({ CLOUD_KEK_CURRENT: kek })!;
    const first = await activeDek(db, wrap, new DekCache(), scope, 1);
    const again = await activeDek(db, wrap, new DekCache(), scope, 2);
    expect(first.version).toBe(1);
    expect(first.key).toHaveLength(32);
    expect(again.key).toEqual(first.key);
    const rows = db.all(`SELECT * FROM ${V3_DEK}`);
    expect(rows).toHaveLength(1);
    const stored = JSON.stringify(rows);
    expect(stored).not.toContain(Buffer.from(first.key).toString("base64url"));
    expect(stored).not.toContain(kek);
    expect(rows[0]).toMatchObject({ kek_id: wrap.kekId, retired_at: null });
  },
  timeout,
);

test(
  "the cache serves the key without unwrapping until it expires, and holds at most two keys",
  async () => {
    const db = database();
    let now = 0;
    const cache = new DekCache(() => now);
    const { port, unwraps } = counting(
      platformKeyWrap({ CLOUD_KEK_CURRENT: newKek() })!,
    );
    await activeDek(db, port, cache, scope, 0);
    await activeDek(db, port, cache, scope, 0);
    expect(unwraps()).toBe(1);
    now = 300_001;
    await activeDek(db, port, cache, scope, 0);
    expect(unwraps()).toBe(2);
    cache.set("x", new Uint8Array(1));
    cache.set("y", new Uint8Array(1));
    expect(cache.get("x")).toBeDefined();
    expect(cache.get(dekCacheId(scope, 1, port.kekId))).toBeUndefined();
  },
  timeout,
);

test(
  "KEK rotation rewraps every data key under the new key and the old key is then unnecessary",
  async () => {
    const db = database();
    const oldKek = newKek();
    const before = platformKeyWrap({ CLOUD_KEK_CURRENT: oldKek })!;
    const original = await activeDek(db, before, new DekCache(), scope, 1);
    const cache = new DekCache();
    const nextKek = newKek();
    const rotating = platformKeyWrap({
      CLOUD_KEK_CURRENT: nextKek,
      CLOUD_KEK_PREVIOUS: oldKek,
    })!;
    await activeDek(db, rotating, cache, scope, 1);
    expect(cache.get(dekCacheId(scope, 1, before.kekId))).toBeDefined();
    expect(await rewrapDeks(db, rotating, cache, scope)).toBe(1);
    expect(cache.get(dekCacheId(scope, 1, before.kekId))).toBeUndefined();
    await activeDek(db, rotating, cache, scope, 1);
    const currentCacheId = dekCacheId(scope, 1, rotating.kekId);
    expect(cache.get(currentCacheId)).toBeDefined();
    expect(await rewrapDeks(db, rotating, cache, scope)).toBe(0);
    expect(cache.get(currentCacheId)).toBeDefined();
    const row = db.get(`SELECT kek_id FROM ${V3_DEK}`) as { kek_id: string };
    expect(row.kek_id).toBe(rotating.kekId);
    const retired = platformKeyWrap({ CLOUD_KEK_CURRENT: nextKek })!;
    expect(
      (await activeDek(db, retired, new DekCache(), scope, 2)).key,
    ).toEqual(original.key);
  },
  timeout,
);

test(
  "a missing or wrong KEK, another project scope, or a swapped row fails closed",
  async () => {
    const db = database();
    const kek = newKek();
    const wrap = platformKeyWrap({ CLOUD_KEK_CURRENT: kek })!;
    const shared = new DekCache();
    await activeDek(db, wrap, shared, scope, 1);
    expect(
      await codeOf(() =>
        activeDek(db, wrap, shared, { ...scope, scope: "do-2" }, 1),
      ),
    ).toBe("KMS_UNAVAILABLE");
    const stranger = platformKeyWrap({ CLOUD_KEK_CURRENT: newKek() })!;
    expect(
      await codeOf(() => activeDek(db, stranger, new DekCache(), scope, 1)),
    ).toBe("KMS_UNAVAILABLE");
    expect(
      await codeOf(() =>
        activeDek(db, wrap, new DekCache(), { ...scope, scope: "do-2" }, 1),
      ),
    ).toBe("KMS_UNAVAILABLE");
    db.run(`UPDATE ${V3_DEK} SET version=2`);
    expect(
      await codeOf(() => activeDek(db, wrap, new DekCache(), scope, 1)),
    ).toBe("KMS_UNAVAILABLE");
  },
  timeout,
);
