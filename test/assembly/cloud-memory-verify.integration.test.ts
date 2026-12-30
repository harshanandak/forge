import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { done, openHarness } from "../blocks/memory/lib.ts";
import { bindingFor, PROJECT_ID } from "./cloud-fixture.ts";

test(
  "connected verification marks only the local project note without network access",
  { timeout: 30_000 },
  async () => {
    let requests = 0;
    const h = await openHarness(
      ["memory"],
      {},
      {
        providers: {
          cloudLogin: {
            fetch: () => {
              requests++;
              throw new Error("Unexpected cloud request");
            },
          },
        },
      },
    );
    try {
      const { id } = done(
        await h.call("memory.add", { level: "project", text: "local orchard" }),
      ) as { id: string };
      const shared = `project/${PROJECT_ID.replaceAll("-", "").slice(0, 16)}/note-1`;
      expect(id).not.toBe(shared);
      writeFileSync(
        join(h.root, ".forge", "project.json"),
        JSON.stringify({ schema: 1, id: PROJECT_ID }),
      );
      writeFileSync(
        join(h.root, ".forge", "cloud.json"),
        JSON.stringify(bindingFor()),
      );
      const verify = (id: string) =>
        h.call("memory.add", { id, expectRevision: 1, verify: true });
      expect(await verify(shared)).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      expect(
        await h.call("memory.add", { id, expectRevision: 1, text: "replace" }),
      ).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      expect(
        await h.call("memory.add", { id, expectRevision: 2, verify: true }),
      ).toMatchObject({
        ok: false,
        error: { code: "REVISION_CONFLICT" },
      });
      expect(done(await verify(id))).toEqual({ id, status: "verified" });
      const page = done(
        await h.call("memory.export", { level: "project" }),
      ) as {
        notes: { history: { last_verified_at?: number } }[];
      };
      expect(page).toMatchObject({ notes: [{ id, revision: 1 }] });
      expect(page.notes[0]!.history.last_verified_at).toBeNumber();
      expect(requests).toBe(0);
    } finally {
      await h.close();
    }
  },
);
