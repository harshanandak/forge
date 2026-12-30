import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { SchemaRegistry } from "../../../src/contract/schema.ts";
import work from "../../../src/blocks/work/forge.block.json" with { type: "json" };
import { parse } from "yaml";
import {
  type Assembly,
  createAssembly,
  localCall,
} from "../../../src/assembly/index.ts";
import { dispatch, record } from "../../../src/surface/dispatch.ts";
import { GENERATED_MARKER, lintSkill } from "../../../src/surface/skills.ts";
import { openHarness } from "../../blocks/memory/lib.ts";
import { serveListed } from "../../support/shipped-blocks.ts";

const repo = resolve(import.meta.dirname, "../../..");
const SKILLS = [
  "forge-build",
  "forge-intake",
  "forge-loop",
  "forge-land",
  "forge-review",
  "forge-cut",
  "forge-agent-config-start",
] as const;
const rendered = (name: string): string => `.agents/skills/${name}/SKILL.md`;

function recipeChecks(recipe: string): {
  checks: string[];
  declared: string[];
} {
  const guide = recipe.match(/```markdown\n([\s\S]*?)```/)?.[1];
  const config = recipe.match(/```yaml\n([\s\S]*?)```/)?.[1];
  expect(guide).toBeDefined();
  expect(config).toBeDefined();
  const checks = [...guide!.matchAll(/^Check: `([^`]+)`/gm)].map(
    (match) => match[1]!,
  );
  const parsed = parse(config!) as {
    blocks: { check: { config: { commands: Record<string, string> } } };
  };
  return { checks, declared: Object.keys(parsed.blocks.check.config.commands) };
}

test("verification recipe scenarios reference exactly its declared checks", () => {
  const recipe = readFileSync(
    join(repo, "templates/delivery/verify-guide.md"),
    "utf8",
  );
  const { checks, declared } = recipeChecks(recipe);
  expect(checks.length).toBeGreaterThan(0);
  expect([...new Set(checks)].sort()).toEqual(declared.sort());
  const extraScenario = recipe.replace(
    "```markdown\n",
    "```markdown\nCheck: `smoke`\n",
  );
  const extra = recipeChecks(extraScenario);
  expect(extra.checks).toContain("smoke");
  expect(extra.checks.sort()).not.toEqual(extra.declared.sort());
  const renamed = recipeChecks(recipe.replaceAll("verify-cli-help", "smoke"));
  expect(renamed.checks).toContain("smoke");
  expect(renamed.checks.sort()).toEqual(renamed.declared.sort());
  expect(recipe).toContain(
    "Each declared check must run the built artifact, not the source.",
  );
  expect(recipe).toContain(
    "a guide whose command fails reports FAIL, and a missing tool reports INCOMPLETE; neither is a pass",
  );
}, 30_000);

test("S5 sync retires four stage skills, preserves notes and ships proof and thread companions", async () => {
  await withDelivery(async (root, call, lint) => {
    await call("config.apply", {
      patch: [
        {
          op: "set",
          path: "/blocks/agent/config/adapters",
          value: [
            { id: "agents", detect: [], skills: ".agents/skills" },
            { id: "claude", detect: [], skills: ".claude/skills" },
          ],
        },
      ],
      expectRevision: "",
    });
    for (const adapter of [".agents", ".claude"]) {
      for (const old of ["build", "open-pr", "review", "land"]) {
        const folder = join(root, adapter, "skills", old);
        mkdirSync(folder, { recursive: true });
        writeFileSync(
          join(folder, "SKILL.md"),
          `${GENERATED_MARKER}\nold stage\n`,
        );
      }
      writeFileSync(
        join(root, adapter, "skills/review/NOTES.md"),
        "user notes\n",
      );
    }
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    for (const adapter of [".agents", ".claude"]) {
      for (const old of ["build", "open-pr", "review", "land"])
        expect(existsSync(join(root, adapter, "skills", old, "SKILL.md"))).toBe(
          false,
        );
      expect(
        readFileSync(join(root, adapter, "skills/review/NOTES.md"), "utf8"),
      ).toBe("user notes\n");
      for (const name of ["forge-build", "forge-review", "forge-land"]) {
        const text = readFileSync(
          join(root, adapter, "skills", name, "SKILL.md"),
          "utf8",
        );
        expect(lint(text)).toEqual([]);
        if (name === "forge-review") {
          expect(text).toContain(
            "<!-- forge companions: list-threads.mjs, reply-and-resolve.mjs, thread-helpers.md -->",
          );
          for (const helper of [
            "list-threads.mjs",
            "reply-and-resolve.mjs",
            "thread-helpers.md",
          ])
            expect(
              readFileSync(join(root, adapter, "skills", name, helper), "utf8"),
            ).toBe(
              readFileSync(
                join(repo, "templates/delivery/skills", name, helper),
                "utf8",
              ),
            );
          expect(text).toContain(
            "Merge the base branch into a PR branch only to resolve a conflict or after a queue rejection.",
          );
          expect(text).toContain("Resolve conflicts locally");
          expect(text).toContain(
            "Let the run finish, collect its failures, fix the batch, then push once.",
          );
          expect(text).toContain("Stop after three failed runs and escalate.");
          expect(text).toContain(
            "Only known flakes qualify for a rerun. Rerun a failed CI run at most once, only to classify the failure.",
          );
          for (const phrase of [
            "forge issue call",
            "conflicts, then threads, then CI",
            "Fixed in <sha>",
            "harness wake",
            "sleep loop",
            "retry only `resolveReviewThread`",
            "gh repo view --json owner,name",
            "Other old threads wait for new evidence",
            "Retry REVISION_CONFLICT",
          ])
            expect(
              text +
                readFileSync(
                  join(root, adapter, "skills", name, "thread-helpers.md"),
                  "utf8",
                ),
            ).toContain(phrase);
        }
        if (name === "forge-build")
          for (const phrase of [
            "[flake and load rule](../forge-review/SKILL.md#red-checks)",
            "light 0-1",
            "standard 2-3",
            "heavy 4-5",
            "45 minutes",
            "forge issue call",
            "stopBy",
            "stop at push",
            "named environment variables only",
            "trunk and head",
            "fresh-context review",
            "new assertion",
            "built artifact",
            "independent",
            "an empty field blocks the call",
            "stop and report the checkpoint when timeboxMinutes expire",
            "never later than stopBy",
            "CI carries remaining project checks",
          ])
            expect(text).toContain(phrase);
        if (name === "forge-land")
          for (const phrase of [
            "serial",
            "zero red checks, open threads and open doors",
            '"fix all"',
            "--match-head-commit",
            "forge check gate",
          ])
            expect(text).toContain(phrase);
      }
    }
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: true,
    });
  });
}, 30_000);

type Call = (op: string, input?: object) => Promise<Record<string, unknown>>;

test("shipped delivery can be removed by its import alias or id", async () => {
  for (const name of ["delivery", "harsha/delivery", "harsha/delivery@0.1.2"]) {
    const root = mkdtempSync(join(tmpdir(), "forge-delivery-remove-"));
    try {
      mkdirSync(join(root, ".forge"));
      writeNodeProject(root);
      const path = join(root, ".forge/config.yaml");
      writeFileSync(
        path,
        JSON.stringify({ schemaVersion: "forge.config/1", blocks: {} }),
      );
      await open(root, async (call) => {
        const before = await call("config.show");
        const imported = await call("template.import", {
          template: "delivery",
          expectRevision: "",
        });
        expect(imported).toMatchObject({ ok: true });
        expect(
          await call("template.remove", {
            template: "unknown",
            expectRevision: "",
          }),
        ).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
        const removed = await call("template.remove", {
          template: name,
          expectRevision: "",
        });
        expect(removed).toMatchObject({
          ok: true,
          removed: imported.added,
          kept: [],
        });
        const values = (before.values as { pointer: string }[]).filter(
          (value) => value.pointer !== "/blocks",
        );
        expect((await call("config.show")).values).toEqual(values);
        expect((await call("config.show")).templates).toEqual(before.templates);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 30_000);

/** Calls against a fresh assembly; the catalog is read once per assembly, as once per CLI call. */
async function open<T>(
  root: string,
  run: (call: Call, assembly: Assembly) => Promise<T>,
): Promise<T> {
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
  });
  const raw: Call = async (op, input = {}) => {
    const result = await dispatch(
      assembly.catalog,
      op,
      input,
      localCall(assembly),
    );
    return { ...result, ...(record(result.result) ?? {}) };
  };
  // fills in the current revision for writes
  const call: Call = async (op, input = {}) =>
    raw(
      op,
      "expectRevision" in input
        ? {
            ...input,
            expectRevision: String((await raw("config.show")).revision),
          }
        : input,
    );
  try {
    return await run(call, assembly);
  } finally {
    await assembly.close();
  }
}

async function withDelivery(
  run: (
    root: string,
    call: Call,
    lint: (text: string) => readonly string[],
  ) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-delivery-"));
  try {
    cpSync(seed as string, root, { recursive: true, filter: seedFilter });
    await open(root, (call, assembly) =>
      run(root, call, (text) =>
        lintSkill(text, assembly.catalog.list(), undefined, 4096),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

let seed: string | undefined;
let stages: string | undefined;
let release: (() => void) | undefined;

function writeNodeProject(root: string): void {
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "p", scripts: { test: "node test.js" } }),
  );
  writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
}

async function buildSeed(built: string): Promise<void> {
  writeNodeProject(built);
  mkdirSync(join(built, ".forge"));
  writeFileSync(
    join(built, ".forge/config.yaml"),
    JSON.stringify({ schemaVersion: "forge.config/1", blocks: {} }),
  );
  await open(built, async (call) => {
    expect(
      await call("template.import", {
        template: "delivery",
        expectRevision: "",
      }),
    ).toMatchObject({ ok: true });
  });
  rmSync(join(built, "device"), { recursive: true, force: true });
  rmSync(join(built, ".forge", "authority.lock"), { force: true });
}

beforeAll(async () => {
  stages = mkdtempSync(join(tmpdir(), "forge-delivery-blocks-"));
  release = serveListed(
    ["accounts", "work", "memory", "check", "agent"],
    stages,
  );
  const built = mkdtempSync(join(tmpdir(), "forge-delivery-seed-"));
  try {
    await buildSeed(built);
  } catch (error) {
    rmSync(built, { recursive: true, force: true });
    throw error;
  }
  seed = built;
});

afterAll(() => {
  release?.();
  for (const folder of [stages, seed])
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  seed = undefined;
});

function seedFilter(src: string): boolean {
  if (src.endsWith(`${sep}device`) || src.includes(`${sep}device${sep}`))
    return false;
  return !(
    src.endsWith(".sqlite") ||
    src.endsWith(".sqlite-journal") ||
    src.endsWith(".sqlite-wal")
  );
}

test("delivery sync replaces loop with forge-loop and forge-intake", async () => {
  await withDelivery(async (root, call, lint) => {
    const synced = await call("skills.sync");
    expect(synced).toMatchObject({ ok: true });
    expect(synced.written).toEqual(
      expect.arrayContaining([
        rendered("forge-loop"),
        rendered("forge-intake"),
      ]),
    );
    expect(existsSync(join(root, rendered("loop")))).toBe(false);
    const router = readFileSync(join(root, rendered("forge-loop")), "utf8");
    const intake = readFileSync(join(root, rendered("forge-intake")), "utf8");
    expect(router).toContain("disable-model-invocation: true");
    expect(router).toContain("vague intent");
    expect(router).toContain("`forge-intake`");
    expect(intake).toContain("disable-model-invocation: false");
    expect(intake).toContain("../forge-loop/dispatch.md");
    expect(lint(router)).toEqual([]);
    expect(lint(intake)).toEqual([]);
    const credits = readFileSync(join(repo, "CREDITS"), "utf8");
    for (const source of ["grilling", "ask-matt"])
      expect(credits).toContain(source);
    expect(credits).toContain("https://github.com/mattpocock/skills");
    expect(credits).toContain("MIT");
  });
}, 30_000);

test("forge-cut replaces marked slice copies while keeping user notes in both adapters", async () => {
  await withDelivery(async (root, call, lint) => {
    expect(
      await call("config.apply", {
        patch: [
          {
            op: "set",
            path: "/blocks/agent/config/adapters",
            value: [
              { id: "agents", detect: [], skills: ".agents/skills" },
              { id: "claude", detect: [], skills: ".claude/skills" },
            ],
          },
        ],
        expectRevision: "",
      }),
    ).toMatchObject({ ok: true });
    for (const adapter of [".agents", ".claude"]) {
      const folder = join(root, adapter, "skills/slice");
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, "SKILL.md"),
        `${GENERATED_MARKER}\nold slice\n`,
      );
      writeFileSync(join(folder, "NOTES.md"), "user notes\n");
    }
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    for (const adapter of [".agents", ".claude"]) {
      const folder = join(root, adapter, "skills");
      expect(existsSync(join(folder, "slice/SKILL.md"))).toBe(false);
      expect(readFileSync(join(folder, "slice/NOTES.md"), "utf8")).toBe(
        "user notes\n",
      );
      const cut = readFileSync(join(folder, "forge-cut/SKILL.md"), "utf8");
      expect(lint(cut)).toEqual([]);
      const create = new RegExp("forge issue create --input '([^']+)'").exec(
        cut,
      );
      expect(create).not.toBeNull();
      expect(JSON.parse(create![1]!)).toMatchObject({
        parent: "<intent id>",
        dependsOn: ["<dep id>"],
      });
      expect(cut).toContain("otherwise the epic");
      expect(cut).toContain("For later edits");
      expect(cut).toContain("forge issue release");
      expect(cut).toContain("forge companions: framing.md");
      expect(cut).toContain("[framing.md](framing.md)");
      expect(
        Buffer.byteLength(
          readFileSync(
            join(repo, "templates/delivery/skills/forge-cut/SKILL.md"),
            "utf8",
          ).replace(/\r\n/g, "\n"),
        ),
      ).toBeLessThanOrEqual(2815);
      for (const rule of [
        "400 changed lines",
        "above 800",
        "deletions exceed twice the additions",
        "churn over 518 lines +2",
        "over 10 files +2",
        "`core` or `blocks` +1",
        "light 0-1",
        "standard 2-3",
        "heavy 4-5",
        "demoable",
        "one-context",
        "prefactors",
        "expand, migrate in batches, then contract",
        "forge issue dep",
      ])
        expect(cut).toContain(rule);
      expect(cut.indexOf("Before filing")).toBeLessThan(
        cut.indexOf("forge issue create"),
      );
    }
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: true,
    });
  });
}, 30_000);

test("the delivery template renders all seven skills: linted, at most 4 KB, values filled in", async () => {
  await withDelivery(async (root, call, lint) => {
    const synced = await call("skills.sync");
    expect(synced).toMatchObject({ ok: true });
    expect(synced.written).toEqual(
      expect.arrayContaining(SKILLS.map(rendered)),
    );
    const text = Object.fromEntries(
      SKILLS.map((name) => [
        name,
        readFileSync(join(root, rendered(name)), "utf8"),
      ]),
    );
    for (const name of SKILLS) {
      expect(lint(text[name]!)).toEqual([]);
      expect(Buffer.byteLength(text[name]!)).toBeLessThanOrEqual(4096);
      expect(text[name]).not.toContain("{{");
    }
    // Check the installed PR companion too: the folded stage keeps its caller contract.
    text["forge-build"] += readFileSync(
      join(root, ".agents/skills/forge-build/pull-request.md"),
      "utf8",
    );
    text["forge-land"] += readFileSync(
      join(root, ".agents/skills/forge-land/close.md"),
      "utf8",
    );
    const start = text["forge-agent-config-start"]!;
    const ownerStart = start.indexOf("OWNER-COMMANDS-BEGIN");
    const ownerEnd = start.indexOf("OWNER-COMMANDS-END");
    expect(ownerStart).toBeGreaterThanOrEqual(0);
    expect(ownerEnd).toBeGreaterThan(ownerStart);
    const ownerBlock = start.slice(ownerStart, ownerEnd);
    const outsideOwnerBlock = `${start.slice(0, ownerStart)}${start.slice(ownerEnd)}`;
    for (const command of [
      "forge setup migrate",
      "forge setup init",
      "forge setup pull",
      "forge setup trust",
      "forge setup apply",
      "forge setup rollback",
      "forge setup backup-delete",
    ])
      expect(ownerBlock).toContain(command);
    for (const verb of [
      "migrate",
      "init",
      "pull",
      "trust",
      "apply",
      "rollback",
      "backup-delete",
      "push",
    ]) {
      expect(outsideOwnerBlock).not.toContain(`forge setup ${verb}`);
      expect(outsideOwnerBlock).not.toContain(`setup.${verb}`);
    }
    expect(ownerBlock).toContain(
      `forge setup migrate --input '{"dryRun":true}' --json`,
    );
    expect(start).toContain("Memory migration import is not available yet");
    expect(start).toContain(
      "With no trust, applied state or pin, exit 0 unless unreadable",
    );
    expect(text["forge-cut"]).toContain(
      "Route open decisions to `forge-intake`",
    );
    expect(text["forge-cut"]).toContain(
      "unclear goal or done condition to forge-intake",
    );
    expect(text["forge-cut"]).not.toContain("Silence means every default");
    expect(text["forge-cut"]).not.toContain("at most 5");
    expect(text["forge-cut"]).toContain("Aim at 400 changed lines");
    expect(text["forge-cut"]).toContain("split above 800");
    expect(text["forge-cut"]).toContain("p0, p1, p2, p3, p4");
    expect(text["forge-build"]).toContain("forge issue claim <slice>");
    expect(text["forge-build"]).toContain("forge issue renew <slice>");
    expect(text["forge-build"]).not.toContain("`forge-loop`");
    expect(text["forge-build"]).toContain("t3_thread_configuration");
    expect(text["forge-build"]).toContain("FORGE_SESSION=t3:<threadId>");
    expect(text["forge-build"]).toContain("forge memory rules");
    expect(text["forge-build"]).toContain(
      "`result.text.text` is a pointer, never note text",
    );
    expect(text["forge-build"]).toContain(
      "After 2 failed fixes on the same check",
    );
    expect(text["forge-review"]).toContain("At most 2 rounds");
    expect(text["forge-review"]).toContain("Fix only P0, P1 findings");
    expect(text["forge-review"]).toContain(
      "Rerun a failed CI run at most once, only to classify the failure.",
    );
    // Companion scripts travel with the generated skill; commands use their installed paths.
    expect(text["forge-review"]).toContain("list-threads.mjs");
    expect(text["forge-review"]).toContain("reply-and-resolve.mjs");
    expect(text["forge-review"]).not.toContain("gh api graphql");
    for (const name of SKILLS) expect(text[name]).not.toContain("templates/");
    expect(text["forge-build"]).toContain('"relation":"delivers"');
    expect(text["forge-build"]?.match(/`forge agent wait <n>`/g)).toHaveLength(
      1,
    );
    expect(text["forge-build"]).toMatch(
      /forge issue release[\s\S]*Last action: the owning session runs `forge agent wait <n>`/,
    );
    expect(text["forge-build"]).toContain(
      "forge lane start <slice> --branch <branch> --brief <project-relative-brief>",
    );
    expect(text["forge-build"]).toContain("then the project's install");
    expect(text["forge-review"]).toContain(
      "run `forge pr state <n>` and act on `verdict`",
    );
    for (const name of ["forge-review"]) {
      expect(text[name]).toContain(
        "After each push, run `forge agent wait <n>`",
      );
      expect(text[name]).toContain("`t3-tool`, skip its steps");
    }
    for (const name of ["forge-land"])
      expect(text[name]).toContain("forge agent wait <n> --done");
    expect(
      existsSync(join(root, ".agents/skills/forge-build/done-claim.mjs")),
    ).toBe(true);
    // The executable gate owns the merge conditions and returns the pinned head and receipt.
    expect(text["forge-land"]).toContain("forge check gate --pr <n>");
    expect(text["forge-land"]).toContain(
      "Use when a PR may be ready to merge, or after it merged.",
    );
    expect(text["forge-land"]).toContain("forge pr merge <n>");
    expect(text["forge-land"]).toContain("Never run raw `gh pr merge`");
    expect(text["forge-land"]).toContain("result.gate.reasons");
    expect(text["forge-land"]).toContain("MERGE_UNVERIFIED");
    const recoveryRead = "gh pr view <n> --json state,mergeCommit,headRefOid";
    expect(text["forge-land"]).toContain(
      `On \`MERGE_UNVERIFIED\`, read \`${recoveryRead}\` before anything else`,
    );
    expect(text["forge-land"]).toContain(
      `1. \`${recoveryRead}\` must show \`MERGED\`, \`headRefOid\` equal to \`<head>\` and a valid \`mergeCommit.oid\`; otherwise the merge is not verified: stop. Keep its merge commit SHA`,
    );
    for (const [op, flags, input] of [
      [
        "lane.close",
        "--pr <n> --hosted-evidence",
        { pr: 1, hostedEvidence: true },
      ],
      ["lane.close", "--pr <n> --receipt <id>", { pr: 1, receipt: "proof" }],
      ["issue.close", "--pr <n>", { pr: 1 }],
      [
        "issue.close",
        '--without-receipt "<reason>"',
        { withoutReceipt: "superseded" },
      ],
      [
        "issue.close",
        '--reason "merged in <sha>" --receipt <id>',
        { reason: "merged", receipt: "proof" },
      ],
    ] as const) {
      expect(text["forge-land"]).toContain(
        `forge ${op.replace(".", " ")} <slice> ${flags}`,
      );
      const schema = JSON.parse(
        readFileSync(
          join(repo, "src/blocks/work", work.operations[op].input),
          "utf8",
        ),
      ) as Record<string, unknown>;
      const $id = `https://test.invalid/${op}`;
      expect(
        new SchemaRegistry([{ ...schema, $id }]).validate(
          $id,
          { id: "forge-1", ...input },
          true,
        ),
      ).toEqual([]);
    }
    expect(text["forge-land"]).toContain("head moved means run the gate again");
    for (const rule of [
      "forge issue claim <slice>",
      'forge issue close <slice> --reason "merged in <sha>" --receipt <id>',
      "forge issue links <slice>",
      "if the newest `delivers` link is not the PR being landed",
      'forge issue link <slice> --relation delivers --url "<pr url>"',
      "gate's receipt or a `check run` receipt at the merge commit",
      "On `RECEIPT_HEAD_MISMATCH` or `PR_NOT_MERGED`, stop; never switch to `withoutReceipt`",
      "On `UNAVAILABLE`, retry",
    ])
      expect(text["forge-land"]).toContain(rule);
    expect(text["forge-build"]).toContain("receiptChecks");
    expect(text["forge-cut"]).toContain(
      '"withoutReceipt":"superseded by <id>"',
    );
    expect(text["forge-land"]).toContain(
      "gh pr merge <n> --squash --match-head-commit <head>",
    );
    expect(text["forge-land"]).toContain("publish, force-push, prod-write");
  });
}, 30_000);

test("integration: rendered memory save and search accept a lowercase repository scope", async () => {
  await withDelivery(async (root, call) => {
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    const land = readFileSync(join(root, rendered("forge-land")), "utf8");
    const command = new RegExp("forge memory add --input '([^']+)'").exec(land);
    expect(command).not.toBeNull();
    const slice = readFileSync(
      join(root, ".agents/skills/forge-cut/framing.md"),
      "utf8",
    );
    // gh's built-in jq ascii_downcase was also checked against Product-Suite with gh repo view.
    for (const text of [land, slice])
      expect(text).toContain(
        "gh repo view --json name --jq '.name|ascii_downcase'",
      );
    const scope = "Product-Suite".toLowerCase();
    const input = JSON.parse(
      command![1]!.replaceAll("...", "lesson").replaceAll("<name>", scope),
    ) as Record<string, unknown>;
    const search = new RegExp("forge memory search --input '([^']+)'").exec(
      slice,
    );
    expect(search).not.toBeNull();
    const searchInput = JSON.parse(
      search![1]!.replaceAll("...", "lesson").replaceAll("<name>", scope),
    ) as Record<string, unknown>;
    // Rendering uses stub entries; execute the documented input against the real memory block.
    const memory = await openHarness(["memory"]);
    try {
      expect(
        await memory.call("memory.add", input, { caller: "agent" }),
      ).toMatchObject({ ok: true, result: { note: { level: "device" } } });
      expect(
        await memory.call("memory.search", searchInput, { caller: "agent" }),
      ).toMatchObject({
        ok: true,
        result: { hits: [expect.objectContaining({ scope: "product-suite" })] },
      });
    } finally {
      await memory.close();
    }
    expect(input.scope).toBe("product-suite");
    expect(searchInput.scope).toBe(input.scope);
  });
}, 30_000);

test("rendered delivery skills do not give rule tags standing authority", async () => {
  await withDelivery(async (root, call) => {
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    for (const name of SKILLS) {
      const text =
        readFileSync(join(root, rendered(name)), "utf8") +
        (name === "forge-cut"
          ? readFileSync(
              join(root, ".agents/skills/forge-cut/framing.md"),
              "utf8",
            )
          : "");
      expect(text).not.toContain('"tag":"rule"');
      expect(text).not.toMatch(/"tags"\s*:\s*\[[^\]]*"rule"/);
      expect(text).not.toContain('tag "rule"');
      expect(text).not.toContain("tag `rule`");
    }
  });
}, 30_000);

test("stale guidance values do not change the rendered delivery instructions", async () => {
  await withDelivery(async (root, call) => {
    await call("skills.sync");
    for (const [path, value] of [
      ["/values/fixes/maxFailedPerCheck", 3],
      ["/values/slice/targetLines", 999],
    ] as const)
      expect(
        await call("config.apply", {
          patch: [{ op: "set", path: path, value: value }],
          expectRevision: "",
        }),
      ).toMatchObject({
        ok: true,
      });
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    const build = readFileSync(join(root, rendered("forge-build")), "utf8");
    expect(build).toContain("After 2 failed fixes on the same check");
    expect(build).not.toContain("After 3 failed fixes");
    const cut = readFileSync(join(root, rendered("forge-cut")), "utf8");
    expect(cut).toContain("Aim at 400 changed lines");
    expect(cut).not.toContain("999");
  });
}, 30_000);

test("skills sync warns about the legacy claim default until it is explicitly moved", async () => {
  await withDelivery(async (root, call) => {
    expect(
      await call("config.apply", {
        expectRevision: "",
        patch: [
          { op: "remove", path: "/blocks/work/config/claimTtlSeconds" },
          { op: "set", path: "/values/claims/ttlSeconds", value: 7200 },
        ],
      }),
    ).toMatchObject({ ok: true });
    const file = join(root, ".forge/config.yaml");
    const before = readFileSync(file, "utf8");
    expect(await call("skills.sync")).toMatchObject({
      ok: true,
      warnings: [
        {
          code: "CLAIM_TTL_CONFIG_MOVE",
          message:
            "Move /values/claims/ttlSeconds to /blocks/work/config/claimTtlSeconds with value 7200 to preserve the claim lease duration.",
        },
      ],
    });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(
      await call("config.apply", {
        patch: [
          {
            op: "set",
            path: "/blocks/work/config/claimTtlSeconds",
            value: 123,
          },
        ],
        expectRevision: "",
      }),
    ).toMatchObject({ ok: true });
    const configured = readFileSync(file, "utf8");
    expect(await call("skills.sync")).toMatchObject({ ok: true, warnings: [] });
    expect(readFileSync(file, "utf8")).toBe(configured);
  });
}, 30_000);

test("the upgraded delivery template is listed as a new version and this repo keeps two-hour claims", async () => {
  await withDelivery(async (_root, call) => {
    const listed = await call("template.list");
    expect(listed.ok).toBe(true);
    expect(listed.templates).toContainEqual(
      expect.objectContaining({ id: "harsha/delivery", version: "0.1.2" }),
    );
    expect(readFileSync(join(repo, ".forge/config.yaml"), "utf8")).toContain(
      "      claimTtlSeconds: 7200",
    );
  });
}, 30_000);
