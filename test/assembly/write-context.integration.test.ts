import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  writeFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { done, openHarness, stageBlock } from "../blocks/memory/lib.ts";
import { publishAs } from "../support/shipped-blocks.ts";
import { relay } from "../fixtures/owner-approval.ts";

setDefaultTimeout(30000);
const actor = { kind: "human", id: "fixture" } as const;
function bytes(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((x) => x.isFile())
    .map((x) => {
      const file = join(x.parentPath, x.name);
      return [file, readFileSync(file).toString("base64")];
    })
    .sort();
}
async function setup() {
  const h = await openHarness([]);
  publishAs("acme/memory", stageBlock("memory", join(h.root, "blocks")));
  return h;
}
const path = "./blocks/memory";
for (const surface of ["catalog", "mcpCatalog"] as const)
  for (const field of ["project", "device"] as const)
    test(`${surface} rejects a foreign ${field} before core writes`, async () => {
      const h = await setup();
      try {
        mkdirSync(join(h.root, ".forge"), { recursive: true });
        writeFileSync(
          join(h.root, ".forge/config.yaml"),
          JSON.stringify({ schemaVersion: "forge.config/1", blocks: {} }),
        );
        const ambient = localContext(h.assembly, { ...actor, id: "foreign" });
        const context = {
          ...ambient,
          [field]: { ...ambient[field], id: join(h.work, "other") },
        };
        const { digest } = done(await h.call("block.check", { path })) as {
          digest: string;
        };
        const { revision } = done(await h.call("config.show", {})) as {
          revision: string;
        };
        const id = "acme/memory";
        const operations = {
          "config.apply": {
            expectRevision: revision,
            patch: [
              {
                op: "set",
                path: "/blocks/memory",
                value: { source: { path } },
              },
            ],
          },
          "template.import": { template: "default" },
          "template.remove": { template: "default" },
          "template.upgrade": { template: "default" },
          "block.add": { path },
          "block.remove": { name: "memory" },
          "block.admit": { digest },
          "config.grant": { digest, effects: ["memory:write"] },
          "block.enroll": { id },
          "owner.policy": { unattended: ["block.admit"] },
          "block.withdraw": { id },
          "block.revoke": { digest },
          "project.init": {},
          "store.reinit": {},
          "project.up": {},
        };
        const before = bytes(h.work);
        const outcomes: Record<string, string> = {};
        for (const [op, input] of Object.entries(operations)) {
          const result = await h.assembly[surface].invoke({
            schemaVersion: "forge.invocation/1",
            requestId: "test-" + op,
            op,
            input,
            caller: "human",
            context,
          });
          outcomes[op] = result.ok ? "success" : result.error.code;
        }
        expect(outcomes).toEqual(
          Object.fromEntries(
            Object.keys(operations).map((op) => [
              op,
              op === "project.up" ? "UNAVAILABLE" : "INPUT_CONFLICT",
            ]),
          ),
        );
        expect(bytes(h.work)).toEqual(before);
        const invoke = (op: string, input: Record<string, unknown>) =>
          h.assembly[surface].invoke({
            schemaVersion: "forge.invocation/1",
            requestId: "local-" + op,
            op,
            input,
            caller: "human",
            context: localContext(h.assembly, actor),
          });
        expect(await invoke("project.up", {})).toMatchObject({
          ok: false,
          error: { code: "UNAVAILABLE" },
        });
        done(await invoke("config.apply", operations["config.apply"]));
        done(await relay(invoke, "block.admit", { digest }));
        done(await relay(invoke, "config.grant", operations["config.grant"]));
      } finally {
        await h.close();
      }
    });
test("stateless add accepts empty context and init creates identity with local ids", async () => {
  const h = await setup();
  try {
    done(await h.call("block.add", { path }, { context: {} }));
    const { id } = done(await relay(h.call.bind(h), "project.init", {})) as {
      id: string;
    };
    expect(
      JSON.parse(readFileSync(join(h.root, ".forge/project.json"), "utf8")),
    ).toEqual({ schema: 1, id });
  } finally {
    await h.close();
  }
});
test("background config writes use each linked checkout and symlink's local ids", async () => {
  const h = await openHarness([]);
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: h.root, timeout: 10000 });
    git("init", "-q");
    done(await relay(h.call.bind(h), "project.init", {}));
    git("add", "-f", ".forge/project.json");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "identity",
    );
    const linked = join(h.work, "linked"),
      alias = join(h.work, "alias");
    git("worktree", "add", "-q", "--detach", linked);
    symlinkSync(h.root, alias, "junction");
    for (const root of [linked, alias]) {
      mkdirSync(join(root, "blocks"), { recursive: true });
      publishAs("acme/memory", stageBlock("memory", join(root, "blocks")));
      const assembly = await createAssembly({ root, deviceRoot: h.deviceRoot });
      try {
        done(
          await assembly.catalog.invoke({
            schemaVersion: "forge.invocation/1",
            requestId: "background",
            op: "block.add",
            input: { path },
            caller: "human",
            context: localContext(assembly, actor, "background"),
          }),
        );
      } finally {
        await assembly.close();
      }
    }
  } finally {
    await h.close();
  }
});
