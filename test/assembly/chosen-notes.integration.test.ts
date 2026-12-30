import { expect, spyOn, test } from "bun:test";
import {
  copyFileSync,
  appendFileSync,
  unlinkSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  blockCapture,
  captureOutsideBlock,
} from "../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { projectNoteScope } from "../../src/assembly/state-namespace.ts";
import { stageBlock } from "../blocks/memory/lib.ts";
import { id, journal } from "../fixtures/project-notes.ts";
import { bindingFor, sandbox } from "./cloud-fixture.ts";

test("chosen project notes stay private across switches, transports, projects and devices", async () => {
  const a = sandbox(),
    b = sandbox();
  const source = fileURLToPath(firstPartyBlocks["forge/memory"]!);
  const staged = stageBlock("memory", join(a.dir, "builtins"));
  const open = blockCapture.open.bind(blockCapture);
  const capture = spyOn(blockCapture, "open").mockImplementation((path) =>
    open(path === source ? staged : path),
  );
  let network = 0;
  let root = a.root,
    deviceRoot = a.deviceRoot;
  const outside = { path: "./journal" };
  const configure = (chosen = true, enabled = true) =>
    writeFileSync(
      join(root, ".forge/config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          memory: {
            source: { builtin: "forge/memory" },
            config: chosen
              ? {
                  projectNotes: id,
                  levels: { human: "nearest", agent: "project" },
                }
              : {},
          },
          journal: { source: outside, enabled },
        },
      }),
    );
  const approve = async (allowed = true) => {
    mkdirSync(deviceRoot, { recursive: true });
    const state = new LocalState(join(deviceRoot, "trust.sqlite"));
    try {
      const db = (await state.open(true))!;
      const digest = captureOutsideBlock(root, outside).digest;
      const old = db.get("forge/core-trust", digest);
      const scope = projectNoteScope(root, root, realpathSync.native(root));
      db.put(
        "forge/core-trust",
        digest,
        {
          admitted: true,
          effects: ["files:read"],
          readScopes: [scope],
          noteScopes: allowed ? [scope] : [],
        },
        { kind: "human", id: "test" },
        { expectRevision: old?.revision ?? 0 },
      );
    } finally {
      await state.close();
    }
  };
  const call = async (op: string, input: object, mcp = false) => {
    const assembly = await createAssembly({
      root,
      deviceRoot,
      providers: {
        env: { HOME: a.home, USERPROFILE: a.home },
        cloudLogin: {
          fetch: () => {
            network++;
            throw Error("unexpected network");
          },
        },
      },
    });
    try {
      const caller = mcp ? "agent" : "human";
      return await (mcp ? assembly.mcpCatalog : assembly.catalog).invoke({
        schemaVersion: "forge.invocation/1",
        requestId: crypto.randomUUID(),
        op,
        input,
        caller,
        context: localContext(assembly, { kind: caller, id: "test" }),
      });
    } finally {
      await assembly.close();
    }
  };
  const add = { level: "project", text: "orchard" };
  const query = { level: "project", query: "orchard" };
  const search = (mcp = false) => call("memory.search", query, mcp);
  try {
    configure();
    expect(await search()).toMatchObject({
      ok: false,
      error: { code: "PROVIDER_MISSING" },
    });
    journal(root);
    configure(false);
    const builtin = await call("memory.add", {
      ...add,
      text: "orchard built-in",
    });
    expect(builtin.ok).toBe(true);
    configure();
    await approve(false);
    expect(await call("block.reconcile", {})).toMatchObject({
      result: {
        blocks: [
          {
            status: "grants_required",
            missingEffects: ["project-notes:write"],
          },
        ],
      },
    });
    expect(await call("memory.add", add)).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_REQUIRED" },
    });
    await approve();
    expect(await call("block.reconcile", {})).toMatchObject({
      result: { ready: true },
    });
    expect(
      await call("memory.add", { ...add, text: "ghp_" + "A".repeat(36) }),
    ).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
    expect(await call("memory.add", { ...add, replaces: [] })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("replaces") as string },
    });
    expect(
      await call("memory.search", { ...query, query: "ghp_" + "A".repeat(36) }),
    ).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
    expect(
      await call("memory.search", { ...query, source: "all" }),
    ).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("source") as string },
    });
    writeFileSync(a.binding, JSON.stringify(bindingFor()));
    expect(await call("memory.add", add)).toMatchObject({
      ok: true,
      result: {
        status: "added",
        notice: expect.stringContaining(id) as string,
      },
    });
    const found = await search();
    expect(found).toMatchObject({
      ok: true,
      result: {
        hits: [
          {
            snippet: { text: "orchard", source: id },
            tags: [],
            trust: "unreviewed",
          },
        ],
      },
    });
    expect((await search(true)).result).toEqual(found.result);
    expect(
      await call("memory.add", { ...add, text: "orchard second" }, true),
    ).toMatchObject({ ok: true });
    expect(await call("memory.search", { ...query, limit: 1 })).toMatchObject({
      ok: true,
      result: { matched: 2, truncated: true },
    });
    const both = await search();
    for (const input of [{ text: "skip" }, { ...add, text: "skip" }])
      expect(await call("memory.add", input)).toMatchObject({
        ok: false,
        error: {
          message: expect.stringContaining("Nothing was saved") as string,
        },
      });
    expect(
      (await call("memory.search", { query: "orchard" }, true)).result,
    ).toEqual(both.result);
    for (const term of ["bad date", "bad duplicate"])
      expect(
        await call("memory.search", { ...query, query: term, limit: 1 }),
      ).toMatchObject({
        ok: false,
        error: {
          code: "OUTPUT_INVALID",
          message: expect.stringContaining(id) as string,
        },
      });
    expect(network).toBe(0);
    unlinkSync(a.binding);
    expect(
      await call("memory.show", { id: (builtin.result as { id: string }).id }),
    ).toMatchObject({ ok: true });
    configure(false);
    expect(await search()).toMatchObject({
      ok: true,
      result: { hits: [{ snippet: { text: "orchard built-in" } }] },
    });
    expect(await call("memory.add", { ...add, level: "device" })).toMatchObject(
      { ok: true },
    );
    configure();
    expect((await search()).result).toEqual(both.result);
    configure(true, false);
    expect(await search()).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(id) as string },
    });
    configure();
    deviceRoot = b.deviceRoot;
    expect((await search()).ok).toBe(false);
    await approve();
    expect(await search()).toMatchObject({ ok: true, result: { hits: [] } });
    deviceRoot = a.deviceRoot;
    root = b.root;
    copyFileSync(
      join(a.root, ".forge/project.json"),
      join(root, ".forge/project.json"),
    );
    journal(root);
    configure();
    expect((await search()).ok).toBe(false);
    await approve();
    expect((await search()).result).toEqual(both.result);
    expect(await call("memory.add", { ...add, text: "broken" })).toMatchObject({
      ok: false,
      error: {
        retry: "reconcile_first",
        message: expect.stringContaining("Check before retrying") as string,
      },
    });
    writeFileSync(
      join(root, ".forge/project.json"),
      JSON.stringify({ schema: 1, id: crypto.randomUUID() }),
    );
    journal(root);
    configure();
    expect((await search()).ok).toBe(false);
    await approve();
    expect(await search()).toMatchObject({ ok: true, result: { hits: [] } });
    root = a.root;
    await approve(false);
    expect((await search()).ok).toBe(false);
    await approve();
    appendFileSync(join(root, "journal/index.cjs"), " ");
    expect((await search()).ok).toBe(false);
    journal(root, true);
    expect(await call("block.reconcile", {})).toMatchObject({
      result: {
        blocks: [
          {
            status: "invalid",
            reason: expect.stringContaining(
              "forge.device-project-state",
            ) as string,
          },
        ],
      },
    });
    await approve();
    expect(await search()).toMatchObject({
      ok: false,
      error: {
        message: expect.stringContaining(
          "forge.device-project-state",
        ) as string,
      },
    });
  } finally {
    capture.mockRestore();
    a.close();
    b.close();
  }
}, 60000);
