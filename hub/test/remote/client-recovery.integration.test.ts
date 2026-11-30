import { expect, setDefaultTimeout, test } from "bun:test";
import type {
  HelloOutput,
  InboxOutput,
  WaitOutput,
} from "../../src/contract/mcp.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { a, p1, p2, seedItem } from "../core/fixture.ts";
import * as wire from "./mcp-wire.ts";

setDefaultTimeout(5_000);
const clients = [
  ["hooked sessions", "claude"],
  ["unhooked clients", "codex"],
] as const;
for (const [client, host] of clients)
  test.each(wire.eras)(
    "H23 guide binds " + client + " before reading in %s",
    async (era: wire.Era) => {
      const f = await baseFixture();
      const { call, send } = wire.fixtureRemote(f, era);
      await wire.negotiate(send, era);
      seedItem(f.db, "itm_first", { projectId: p1 });
      seedItem(f.db, "itm_second", { projectId: p2 });
      const hello = async (projectId: string, sessionId?: string) =>
        wire.result<HelloOutput>(
          await call("hello", { host, projectId, sessionId }),
        );
      const read = async (sessionId: string) =>
        wire.result<InboxOutput>(await call("inbox", { sessionId }));
      const initial = host === "claude" ? f.bind().sessionId : undefined;
      const { sessionId } = await hello(p1, initial);
      const saved = { sessionId, projectId: p1 };
      expect(sessionId).toBe(initial ?? sessionId);
      expect((await read(sessionId)).items.map((item) => item.itemId)).toEqual([
        "itm_first",
      ]);
      expect((await hello(saved.projectId, saved.sessionId)).sessionId).toBe(
        sessionId,
      );
      const wait = wire.result<WaitOutput>(await call("wait", { sessionId }));
      expect(wait.items.map((item) => [item.itemId, item.redelivered])).toEqual(
        [["itm_first", true]],
      );
      expect(
        f.col("inbox_items WHERE item_id = 'itm_second'", "delivered_at"),
      ).toEqual([null]);

      const intended = p2;
      const eligible =
        saved.projectId === intended ? saved.sessionId : undefined;
      expect(eligible).toBeUndefined();
      const fresh = host === "claude" ? f.bind(a, "fresh").sessionId : eligible;
      const next = await hello(intended, fresh);
      expect(next.sessionId).not.toBe(sessionId);
      expect(
        (await read(next.sessionId)).items.map((item) => item.itemId),
      ).toEqual(["itm_second"]);
    },
  );
