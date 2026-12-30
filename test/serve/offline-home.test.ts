import { expect, setSystemTime, test } from "bun:test";
import { createV3Host } from "../../cloud/src/serve-bridge.ts";
import { makeDatabase } from "./support.ts";

test("Home capabilities and guarded commands bind delivery to the authenticated project and append transaction", async () => {
  const host = createV3Host();
  const db = makeDatabase();
  const other = makeDatabase();
  const seal = "A".repeat(43);
  const now = Date.now();
  try {
    const issue = (target: typeof db) =>
      host.tokens.issue(
        target,
        seal,
        { device: "laptop", session: "s1", ttlMs: 3600000 },
        now,
      );
    const token = await issue(db);
    const foreign = await issue(other);
    const call = {
      project: "proj",
      route: "capabilities",
      method: "GET",
      state: false,
      search: "",
      body: "",
      db,
      seal,
      now,
      auth: {
        kind: "device",
        tokenId: token.tokenId,
        device: token.device,
        session: token.session,
        expiresAt: token.expiresAt,
      },
    } as const;
    for (const request of [
      { ...call, presented: undefined },
      { ...call, presented: foreign.token },
    ]) {
      await expect(host.handler(request)).rejects.toThrow(/AUTH_/);
    }
    const authenticated = { ...call, presented: token.token };
    const before = host.sync.info(db, seal)!;
    const epoch = before.epoch;
    expect((await host.handler(authenticated)).body).toEqual({
      ok: true,
      value: { epoch, now, expiresAt: token.expiresAt },
    });
    const create = (requestId: string, guard?: unknown, time = now) =>
      host.handler({
        ...authenticated,
        now: time,
        method: "POST",
        route: "command",
        body: JSON.stringify({
          requestId,
          guard,
          op: "issue.create",
          input: { title: "Offline" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        }),
      });
    const guard = { epoch, deadline: now + 60000 };
    await expect(create("late", { epoch, deadline: now })).rejects.toThrow(
      "INPUT_CONFLICT",
    );
    await expect(create("bad", { epoch })).rejects.toThrow("INPUT_INVALID");
    const get = db.get.bind(db);
    const transaction = db.transaction.bind(db);
    let armed = false;
    let rotated = false;
    db.get = (sql, params) => {
      const row = get(sql, params);
      if (params?.[0] === "sync_epoch_salt" && !rotated) armed = true;
      return row;
    };
    db.transaction = (body) => {
      if (armed) {
        armed = false;
        rotated = true;
        host.sync.rotateEpoch(db);
      }
      return transaction(body);
    };
    await expect(create("restore", guard)).rejects.toThrow("INPUT_CONFLICT");
    expect(rotated).toBeTrue();
    const current = host.sync.info(db, seal)!;
    expect(current.head).toBe(before.head);
    expect(current.epoch).not.toBe(epoch);
    const valid = { ...guard, epoch: current.epoch };
    db.transaction = transaction;
    let reads = 0;
    db.get = (sql, params) => {
      if (params?.[0] === "sync_epoch_salt" && ++reads === 2)
        setSystemTime(guard.deadline);
      return get(sql, params);
    };
    try {
      await expect(create("elapsed", valid)).rejects.toThrow(
        "Command deadline passed",
      );
    } finally {
      setSystemTime();
      db.get = get;
    }
    expect(host.sync.info(db, seal)?.head).toBe(before.head);
    const first = await create("once", valid);
    expect(first.status).toBe(200);
    expect(await create("once", valid, guard.deadline)).toEqual(first);
    await expect(
      create("once", { ...valid, deadline: guard.deadline + 1 }),
    ).rejects.toThrow("Request ID belongs to a different input");
    expect(host.sync.info(db, seal)?.head).toBe(before.head + 1);
    const plain = await create("plain");
    expect(plain.status).toBe(200);
    expect(await create("plain")).toEqual(plain);
  } finally {
    await host.close();
    db.close();
    other.close();
  }
}, 30000);
