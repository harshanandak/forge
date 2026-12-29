import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ForgeFailure } from "../../../src/contract/author.ts";
import type { StateRecord } from "../../../src/generated/types.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { runLocalCli } from "../../local-cli.ts";
import { loadEntry, memoryState } from "./lib.ts";

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const preload = pathToFileURL(
  resolve(
    import.meta.dirname,
    "../../node-fixtures/memory/drop-note-preload.mjs",
  ),
).href;

function envFor(root: string) {
  return {
    ...(process.env.SystemRoot === undefined
      ? {}
      : { SystemRoot: process.env.SystemRoot }),
    ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }),
    ...(process.env.PATHEXT === undefined
      ? {}
      : { PATHEXT: process.env.PATHEXT }),
    FORGE_DAEMON: "0",
    FORGE_DEVICE_ROOT: join(root, "device"),
    FORGE_DEVICE_ID: "memory-readback-test",
    FORGE_SESSION: "memory-readback-test",
    FORGE_MEMORY_READBACK_ROOT: root,
  };
}

for (const level of ["device", "project"] as const) {
  test(`integration: built Node CLI refuses an acknowledged but dropped ${level} memory.add`, async () => {
    const node = Bun.which("node");
    if (!node)
      throw new Error("Node runtime required for memory read-back integration");
    const root = mkdtempSync(join(tmpdir(), "forge-memory-readback-"));
    try {
      mkdirSync(join(root, ".forge"));
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          name: "memory-readback-test",
          private: true,
        }),
      );
      writeFileSync(
        join(root, ".forge/config.yaml"),
        [
          "schemaVersion: forge.config/1",
          "blocks:",
          "  memory:",
          "    source:",
          "      builtin: forge/memory",
          "",
        ].join("\n"),
      );
      const env = envFor(root);
      async function local(verb: "add" | "show", input: unknown) {
        const run = await runLocalCli(
          root,
          join(root, "device"),
          ["memory", verb, "--input", JSON.stringify(input)],
          env,
        );
        return {
          exit: run.status,
          envelope: JSON.parse(run.stdout) as ResultEnvelope,
        };
      }
      function cli(verb: "add" | "show", input: unknown, drop = false) {
        const run = spawnSync(
          node!,
          [
            ...(drop ? ["--import", preload] : []),
            bin,
            "memory",
            verb,
            "--input",
            JSON.stringify(input),
          ],
          {
            cwd: root,
            env,
            encoding: "utf8",
            timeout: 30_000,
            windowsHide: true,
          },
        );
        if (run.error) throw run.error;
        expect(run.signal, run.stderr).toBeNull();
        return {
          exit: run.status,
          envelope: JSON.parse(run.stdout) as ResultEnvelope,
        };
      }
      const added = await local("add", { level, text: "durable note" });
      expect(added.exit).toBe(0);
      expect(added.envelope).toMatchObject({
        ok: true,
        result: { status: "added" },
      });
      if (!added.envelope.ok) throw new Error("normal memory.add failed");
      const { id } = added.envelope.result as { id: string };
      expect((await local("show", { id })).envelope).toMatchObject({
        ok: true,
        result: { status: "found", note: { text: { text: "durable note" } } },
      });
      const missingId = id.replace(
        /note-(\d+)$/,
        (_match, number: string) => `note-${Number(number) + 1}`,
      );
      expect(missingId).not.toBe(id);
      const dropped = cli(
        "add",
        { level, text: "acknowledged but dropped note" },
        true,
      );
      expect(readFileSync(join(root, "dropped-note.log"), "utf8")).toBe(
        "dropped\n",
      );
      expect(dropped.exit).toBe(1);
      expect(dropped.envelope).toMatchObject({
        ok: false,
        error: { code: "INTERNAL" },
      });
      if (dropped.envelope.ok)
        throw new Error("dropped memory.add was acknowledged as successful");
      expect(dropped.envelope.error.message).toContain("memory.add");
      expect(dropped.envelope.error.message).toMatch(/reconcil/i);
      expect(dropped.envelope.error.message).toMatch(/memory[ .]show/);
      const shown = cli("show", { id: missingId });
      expect(shown.exit).toBe(0);
      expect(shown.envelope).toMatchObject({
        ok: true,
        result: { status: "not_found" },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
}

/** Every subprocess is confined to this disposable project and its named device root. */
function openCli() {
  const node = Bun.which("node");
  if (!node)
    throw new Error("Node runtime required for memory read-back integration");
  const root = mkdtempSync(join(tmpdir(), "forge-memory-readback-"));
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "readback-test", private: true }),
  );
  writeFileSync(
    join(root, ".forge/config.yaml"),
    [
      "schemaVersion: forge.config/1",
      "blocks:",
      "  memory:",
      "    source:",
      "      builtin: forge/memory",
      "",
    ].join("\n"),
  );
  function cli(
    verb: "add" | "show",
    input: unknown,
    fault?: "text" | "tags" | "scope" | "audit",
  ) {
    const run = spawnSync(
      node!,
      [
        ...(fault === undefined ? [] : ["--import", preload]),
        bin,
        "memory",
        verb,
        "--input",
        JSON.stringify(input),
      ],
      {
        cwd: root,
        env: {
          ...envFor(root),
          ...(fault === undefined
            ? {}
            : { FORGE_MEMORY_READBACK_FAULT: fault }),
        },
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
      },
    );
    if (run.error) throw run.error;
    expect(run.signal, run.stderr).toBeNull();
    return {
      exit: run.status,
      envelope: JSON.parse(run.stdout) as ResultEnvelope,
    };
  }
  async function local(verb: "add" | "show", input: unknown) {
    const run = await runLocalCli(
      root,
      join(root, "device"),
      ["memory", verb, "--input", JSON.stringify(input)],
      envFor(root),
    );
    return {
      exit: run.status,
      envelope: JSON.parse(run.stdout) as ResultEnvelope,
    };
  }
  return {
    root,
    cli,
    local,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

function successful(reply: { exit: number | null; envelope: ResultEnvelope }) {
  expect(reply.exit).toBe(0);
  expect(reply.envelope.ok).toBe(true);
  if (!reply.envelope.ok) throw new Error(reply.envelope.error.message);
  return reply.envelope.result as {
    id: string;
    status: string;
    note: Record<string, unknown>;
  };
}

for (const level of ["device", "project"] as const) {
  test(`integration: built Node CLI refuses matching altered values and acknowledgments on ${level} adds and edits`, async () => {
    const h = openCli();
    try {
      const seed = successful(
        await h.local("add", {
          level,
          text: "seed",
          scope: "old",
          tags: ["old"],
        }),
      );
      const events: string[] = [];
      let next = 2;
      let revision = 1;
      for (const operation of ["add", "edit"] as const) {
        for (const field of ["text", "tags", "scope"] as const) {
          const id =
            operation === "edit"
              ? seed.id
              : seed.id.replace(/note-\d+$/, `note-${next++}`);
          const result = h.cli(
            "add",
            {
              level,
              text: `requested ${operation} ${field}`,
              tags: ["requested"],
              scope: "requested",
              ...(operation === "edit"
                ? { id, expectRevision: revision++ }
                : {}),
            },
            field,
          );
          events.push(`${operation} ${field}`);
          expect(readFileSync(join(h.root, "altered-note.log"), "utf8")).toBe(
            `${events.join("\n")}\n`,
          );
          expect(result.exit).toBe(1);
          expect(result.envelope).toMatchObject({
            ok: false,
            error: { code: "INTERNAL" },
          });
          if (result.envelope.ok)
            throw new Error(
              "altered memory.add was acknowledged as successful",
            );
          expect(result.envelope.error.message).toContain("memory.add");
          expect(result.envelope.error.message).toMatch(/reconcil/i);
          expect(result.envelope.error.message).toMatch(/memory[ .]show/);
          const shown = successful(await h.local("show", { id }));
          expect(shown.status).toBe("found");
          expect(shown.note[field]).toEqual(
            field === "text"
              ? {
                  kind: "untrusted",
                  source: `memory:${id}`,
                  text: "altered text",
                  receivedAt: expect.any(String) as unknown,
                }
              : field === "tags"
                ? ["altered"]
                : "altered",
          );
        }
      }
      const shown = successful(h.cli("show", { id: seed.id }));
      expect(shown.status).toBe("found");
      expect(shown.note.scope).toBe("altered");
    } finally {
      h.close();
    }
  }, 240_000);

  test(`integration: built Node CLI preserves raw ${level} text and partial edit semantics`, () => {
    const h = openCli();
    try {
      const texts = [
        "simple note",
        "  leading\tspace\nCafé e\u0301 漢字 🪶 ⟦fence⟧  ",
        "x".repeat(8000),
      ];
      let id = "";
      for (const text of texts) {
        const added = successful(
          h.cli(
            "add",
            {
              level,
              text,
              tags: ["kept"],
              scope: "kept",
              links: ["device/note-7"],
            },
            "audit",
          ),
        );
        id = added.id;
        expect(added.status).toBe("added");
        const display = text.replaceAll("⟦", "(").replaceAll("⟧", ")");
        expect(added.note.text).toMatchObject({
          kind: "untrusted",
          source: `memory:${id}`,
          text: display,
        });
        const shown = successful(h.cli("show", { id }));
        expect(shown.status).toBe("found");
        expect(shown.note.text).toMatchObject({
          kind: "untrusted",
          source: `memory:${id}`,
          text: display,
        });
        const persisted = JSON.parse(
          readFileSync(join(h.root, "persisted-note.log"), "utf8")
            .trimEnd()
            .split("\n")
            .at(-1)!,
        ) as { text: string };
        expect(persisted.text).toBe(text);
      }
      const edited = successful(
        h.cli("add", { id, expectRevision: 1, text: "edited" }, "audit"),
      );
      expect(edited.status).toBe("updated");
      expect(edited.note).toMatchObject({
        tags: ["kept"],
        scope: "kept",
        links: ["device/note-7"],
      });
      const cleared = successful(
        h.cli(
          "add",
          { id, expectRevision: 2, text: "cleared", scope: null },
          "audit",
        ),
      );
      expect(cleared.status).toBe("updated");
      expect(cleared.note).toMatchObject({
        tags: ["kept"],
        links: ["device/note-7"],
      });
      expect(Object.hasOwn(cleared.note, "scope")).toBe(false);
      const persisted = JSON.parse(
        readFileSync(join(h.root, "persisted-note.log"), "utf8")
          .trimEnd()
          .split("\n")
          .at(-1)!,
      ) as Record<string, unknown>;
      expect(Object.hasOwn(persisted, "scope")).toBe(false);
      expect(persisted).toMatchObject({
        text: "cleared",
        tags: ["kept"],
        links: ["device/note-7"],
      });
    } finally {
      h.close();
    }
  }, 240_000);
}

type Fault = "missing" | "reordered" | "text" | "tags" | "scope";
const PROJECT_ID = "0123456789abcdef";
const NOTE_KEY = "note/000000001";

function reordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reordered);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, child]) => [key, reordered(child)]),
  );
}

function stores(level: "device" | "project") {
  const device = memoryState();
  const project = memoryState();
  const backing = level === "device" ? device : project;
  let fault: Fault | undefined;
  let missing = false;
  let injected = 0;
  function persisted(value: unknown): unknown {
    if (fault === "reordered") return reordered(value);
    if (fault === "text" || fault === "tags" || fault === "scope") {
      return Object.assign(value as object, {
        [fault]:
          fault === "text"
            ? "altered text"
            : fault === "tags"
              ? ["altered"]
              : "altered",
      });
    }
    return value;
  }
  function acknowledged(
    key: string,
    value: unknown,
    revision: number,
  ): StateRecord {
    return {
      namespace: "forge/memory",
      key,
      value,
      revision,
      updatedAt: "2026-10-18T00:00:00Z",
      updatedBy: { kind: "agent", id: "a" },
    };
  }
  const target = {
    ...backing,
    get(key: string) {
      return missing && key === NOTE_KEY ? undefined : backing.get(key);
    },
    put(...args: Parameters<typeof backing.put>) {
      const [key, value, options] = args;
      if (fault === undefined || !key.startsWith("note/"))
        return backing.put(...args);
      injected += 1;
      if (fault === "missing") missing = true;
      else {
        const record = backing.put(key, persisted(value), options);
        if (fault === "text" || fault === "tags" || fault === "scope")
          return record;
      }
      return acknowledged(key, value, options.expectRevision + 1);
    },
    putMany(...args: Parameters<typeof backing.putMany>) {
      const [entries, options] = args;
      if (
        fault === undefined ||
        !entries.some((entry) => entry.key.startsWith("note/"))
      )
        return backing.putMany(...args);
      injected += 1;
      const persistedEntries = entries.flatMap((entry) => {
        if (!entry.key.startsWith("note/")) return [entry];
        if (fault === "missing") {
          missing = true;
          return [];
        }
        return [{ ...entry, value: persisted(entry.value) }];
      });
      const records = backing.putMany(persistedEntries, options);
      if (fault === "text" || fault === "tags" || fault === "scope")
        return records;
      return entries.map((entry) =>
        acknowledged(entry.key, entry.value, entry.expectRevision + 1),
      );
    },
  };
  const state = level === "device" ? target : device;
  const levels = {
    ...state,
    caller: "agent" as const,
    inProject: true,
    project: () =>
      Promise.resolve({
        identity: { id: PROJECT_ID, name: "readback" },
        state: level === "project" ? target : project,
      }),
  };
  return {
    services: { state, levels },
    target,
    setFault(value: Fault) {
      fault = value;
    },
    injected: () => injected,
  };
}

for (const level of ["device", "project"] as const) {
  for (const operation of ["add", "edit"] as const) {
    test(`memory.add refuses a missing persisted ${level} note after ${operation}`, async () => {
      const entry = loadEntry("memory");
      const h = stores(level);
      const id =
        level === "device" ? "device/note-1" : `project/${PROJECT_ID}/note-1`;
      if (operation === "edit") {
        expect(
          await entry["memory.add"]!({
            input: { level, text: "original text" },
            services: h.services,
          }),
        ).toMatchObject({ status: "added", id });
      }
      h.setFault("missing");
      let refused: unknown;
      try {
        await entry["memory.add"]!({
          input: {
            level,
            text: "requested text",
            ...(operation === "edit" ? { id, expectRevision: 1 } : {}),
          },
          services: h.services,
        });
      } catch (error) {
        refused = error;
      }
      expect(h.injected()).toBe(1);
      expect(refused).toBeInstanceOf(ForgeFailure);
      const failure = refused as ForgeFailure;
      expect(failure.error.code).toBe("INTERNAL");
      expect(failure.error.message).toContain("memory.add");
      expect(failure.error.message).toMatch(/reconcil/i);
      expect(failure.error.message).toMatch(/memory[ .]show/);
      expect(h.target.get(NOTE_KEY)).toBeUndefined();
    }, 30_000);
  }
}

for (const level of ["device", "project"] as const) {
  for (const order of ["normal", "reordered"] as const) {
    test(`memory.add returns added and updated for ${order} persisted ${level} notes`, async () => {
      const entry = loadEntry("memory");
      const h = stores(level);
      if (order === "reordered") h.setFault("reordered");
      const added = (await entry["memory.add"]!({
        input: {
          level,
          text: "original text",
          tags: ["one", "two"],
          links: [],
        },
        services: h.services,
      })) as { id: string };
      expect(added).toMatchObject({
        status: "added",
        note: {
          revision: 1,
          text: { text: "original text" },
          tags: ["one", "two"],
        },
      });
      expect(
        await entry["memory.add"]!({
          input: { id: added.id, expectRevision: 1, text: "edited text" },
          services: h.services,
        }),
      ).toMatchObject({
        status: "updated",
        id: added.id,
        note: {
          revision: 2,
          text: { text: "edited text" },
          tags: ["one", "two"],
        },
      });
      expect(h.target.get(NOTE_KEY)).toMatchObject({
        revision: 2,
        value: {
          text: "edited text",
          previous: [{ revision: 1, text: "original text" }],
        },
      });
      expect(h.injected()).toBe(order === "reordered" ? 2 : 0);
    }, 30_000);
  }
}

for (const level of ["device", "project"] as const) {
  for (const operation of ["add", "edit"] as const) {
    for (const field of ["text", "tags", "scope"] as const) {
      test(`memory.add refuses matching altered ${field} storage and acknowledgment for ${level} ${operation}`, async () => {
        const entry = loadEntry("memory");
        const h = stores(level);
        const id =
          level === "device" ? "device/note-1" : `project/${PROJECT_ID}/note-1`;
        if (operation === "edit")
          await entry["memory.add"]!({
            input: { level, text: "original", tags: ["old"], scope: "old" },
            services: h.services,
          });
        h.setFault(field);
        let refused: unknown;
        try {
          await entry["memory.add"]!({
            input: {
              level,
              text: "requested",
              tags: ["requested"],
              scope: "requested",
              ...(operation === "edit" ? { id, expectRevision: 1 } : {}),
            },
            services: h.services,
          });
        } catch (error) {
          refused = error;
        }
        expect(h.injected()).toBe(1);
        expect(refused).toBeInstanceOf(ForgeFailure);
        const failure = refused as ForgeFailure;
        expect(failure.error.code).toBe("INTERNAL");
        expect(failure.error.message).toContain("memory.add");
        expect(failure.error.message).toMatch(/reconcil/i);
        expect(failure.error.message).toMatch(/memory[ .]show/);
        expect(h.target.get(NOTE_KEY)?.value).toMatchObject({
          [field]:
            field === "text"
              ? "altered text"
              : field === "tags"
                ? ["altered"]
                : "altered",
        });
      }, 30_000);
    }
  }

  test(`memory.add ${level} edits preserve omitted fields and normalize null scope`, async () => {
    const entry = loadEntry("memory");
    const h = stores(level);
    const added = (await entry["memory.add"]!({
      input: {
        level,
        text: "original",
        tags: ["kept"],
        links: ["device/note-7"],
        scope: "kept",
      },
      services: h.services,
    })) as { id: string };
    expect(
      await entry["memory.add"]!({
        input: { id: added.id, expectRevision: 1, text: "edited" },
        services: h.services,
      }),
    ).toMatchObject({
      status: "updated",
      note: { tags: ["kept"], links: ["device/note-7"], scope: "kept" },
    });
    expect(
      await entry["memory.add"]!({
        input: {
          id: added.id,
          expectRevision: 2,
          text: "cleared",
          scope: null,
        },
        services: h.services,
      }),
    ).toMatchObject({
      status: "updated",
      note: { tags: ["kept"], links: ["device/note-7"] },
    });
    const value = h.target.get(NOTE_KEY)?.value as Record<string, unknown>;
    expect(Object.hasOwn(value, "scope")).toBe(false);
    expect(value).toMatchObject({
      text: "cleared",
      tags: ["kept"],
      links: ["device/note-7"],
    });
  }, 30_000);
}
