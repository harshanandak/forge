import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { DoorbellPayload } from "../../src/contract/hooks.ts";
import { LIMITS } from "../../src/contract/mcp.ts";
import { createCoreBase, createCoreContext } from "../../src/core/core.ts";
import {
  createDoorbell,
  createRemoteHandler,
  hashSecret,
} from "../../src/remote/index.ts";
import { baseFixture, bellFor } from "../core/base-fixture.ts";
import { a, onFixtureCleanup, p1 } from "../core/fixture.ts";
import { mainFixture } from "../main/main-fixture.ts";
import * as wire from "./mcp-wire.ts";

const label = "H1 E4 queued delivery rings and parked wait consumes it in %s";
const key = "e4-fixture-signing-value";
test.each(wire.eras)(
  label,
  async (era) => {
    const route = bellFor(a.personId),
      f = await baseFixture();
    const rings: DoorbellPayload[] = [];
    const receive = async (req: Request) => {
      const body = await req.text();
      const signature = createHmac("sha256", key).update(body).digest("hex");
      if (req.headers.get("x-forge-signature") !== "sha256=" + signature)
        return new Response(null, { status: 401 });
      rings.push(JSON.parse(body) as DoorbellPayload);
      return new Response(null, { status: 202 });
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: receive,
    });
    try {
      const secrets = new Map([
        [route.urlEnv, server.url.href],
        [route.secretEnv, key],
      ]);
      const make = () =>
        createDoorbell({ ...f, secret: (name) => secrets.get(name) });
      const doorbell = await Promise.resolve()
        .then(make)
        .catch(() => undefined);
      expect(doorbell?.configured(a.personId, p1)).toBe(true);
      if (!doorbell) throw new Error("Expected the configured sender");
      const ctx = createCoreContext({ ...f.deps, doorbell });
      const core = createCoreBase(ctx);
      await f.chat.start(core.chatHandlers);
      expect(
        core.createToken(a.personId, "fixture", hashSecret(wire.token)),
      ).toBeDefined();
      const { sessionId } = f.bind();
      await f.emit("queued");
      const [itemId] = f.col("inbox_items", "item_id");
      const [conversation] = f.col("conversations", "conversation_id");
      const ring: unknown = expect.stringMatching(/^ring_[A-Za-z0-9_-]+$/);
      expect(typeof itemId).toBe("string");
      expect<unknown>(rings).toEqual([
        {
          v: 1,
          ring,
          person: a.personId,
          project: p1,
          session: sessionId,
          conversation,
          items: [itemId],
          answers: [],
        },
      ]);
      const delivered = "delivered_to_session_id";
      expect(f.rows("doorbell_rings", "outcome, http_status")).toEqual([
        { outcome: "sent", http_status: 202 },
      ]);
      expect(f.col("inbox_items", delivered)).toEqual([null]);
      if (typeof itemId !== "string")
        throw new Error("Expected the queued item");
      f.read(sessionId);
      f.ack(sessionId, [itemId]);
      f.advance(LIMITS.doorbellDebounceMs + 1);
      const entered = Promise.withResolvers<void>();
      const wait: typeof core.wait = (...args) => {
        const pending = core.wait(...args);
        entered.resolve();
        return pending;
      };
      const remote = createRemoteHandler({
        ...f,
        core: { ...mainFixture().core, ...core, wait },
      });
      onFixtureCleanup(() => remote.close());
      const params = {
        name: "wait",
        arguments: { sessionId, timeoutMs: 20_000 },
      };
      const pending = remote.handle(wire.rpc("tools/call", params, era));
      await entered.promise;
      expect(ctx.waiters.pending.size).toBe(1);
      await f.emit("wake", { threadRootMessageId: "queued" });
      const result = await wire.tool(await wire.promptly(pending));
      const wake = "inbox_items WHERE text = 'wake'";
      const [fresh] = f.col(wake, "item_id");
      expect(typeof fresh).toBe("string");
      expect(f.col(wake, delivered)).toEqual([sessionId]);
      expect(result).toMatchObject({
        ok: true,
        result: { status: "ready", items: [{ itemId: fresh }] },
      });
      expect(rings).toHaveLength(1);
      expect(f.rows("doorbell_rings")).toHaveLength(1);
    } finally {
      await server.stop(true);
    }
  },
  30_000,
);
