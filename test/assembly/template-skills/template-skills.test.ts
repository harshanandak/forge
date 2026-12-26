import { expect, spyOn, test } from "bun:test";
import * as fsAdapter from "../../../src/adapters/fs/index.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createAssembly,
  localCall,
  type Assembly,
} from "../../../src/assembly/index.ts";
import { dispatch, record } from "../../../src/surface/dispatch.ts";
import { GENERATED_MARKER } from "../../../src/surface/skills.ts";
import { syncSkills } from "../../../src/assembly/skills.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { validateResultEnvelope } from "../../../src/generated/validators.ts";
import { candidate } from "../../surface/fixtures/catalog.ts";

const REVIEW = [
  "---",
  "name: review",
  'description: "Use when a PR has new review threads."',
  "---",
  "",
  "# review",
  "",
  "Stop after {{ values.review.rounds }} rounds; fix {{values.review.fix}}.",
  "",
].join("\n");

const SOURCE = "tpl/skills/review/SKILL.md";
const RENDERED = ".agents/skills/review/SKILL.md";

test("noun sync writes, compares and retires both marked files in every requested mirror", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-noun-reference-"));
  try {
    const dirs = [".agents/skills", ".claude/skills"];
    const paths = dirs.flatMap((dir) =>
      ["SKILL.md", "reference.md"].map((file) => `${dir}/sample/${file}`),
    );
    const first = syncSkills(root, [candidate()], undefined, dirs);
    expect(first.errors).toEqual([]);
    expect([...first.written].sort()).toEqual([...paths].sort());
    for (const path of paths)
      expect(readFileSync(join(root, path), "utf8")).toContain(
        GENERATED_MARKER,
      );
    const rerun = syncSkills(root, [candidate()], undefined, dirs);
    expect(rerun.written).toEqual([]);
    expect([...rerun.unchanged].sort()).toEqual([...paths].sort());
    const removed = syncSkills(root, [], undefined, dirs);
    expect([...removed.removed].sort()).toEqual([...paths].sort());
    for (const path of paths) expect(existsSync(join(root, path))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("noun reference ownership never overwrites or deletes an unmarked file", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-noun-ownership-"));
  const reference = ".agents/skills/sample/reference.md";
  const contents = () => readFileSync(join(root, reference), "utf8");
  try {
    mkdirSync(dirname(join(root, reference)), { recursive: true });
    writeFileSync(join(root, reference), "hand-written reference\n");
    expect(syncSkills(root, [candidate()], undefined).skipped).toContain(
      reference,
    );
    expect(contents()).toBe("hand-written reference\n");
    syncSkills(root, [], undefined);
    expect(contents()).toBe("hand-written reference\n");
    syncSkills(root, [candidate()], undefined);
    writeFileSync(join(root, reference), `${GENERATED_MARKER}\nold\n`);
    expect(syncSkills(root, [candidate()], undefined).written).toContain(
      reference,
    );
    writeFileSync(join(root, reference), "hand-written replacement\n");
    syncSkills(root, [], undefined);
    expect(contents()).toBe("hand-written replacement\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("noun reference drift and missing files fail the CLI check without writing", async () => {
  await withTemplate(async (root, _call, assembly) => {
    const cli = (args: string[]) =>
      runCli(assembly.catalog, args, localCall(assembly));
    const list = spyOn(assembly.catalog, "list").mockReturnValue([
      ...assembly.catalog.list(),
      candidate(),
    ]);
    const reference = ".agents/skills/sample/reference.md";
    try {
      const synced = await cli(["skills", "sync"]);
      expect(synced.exitCode).toBe(0);
      expect(record(synced.envelope.result)?.written).toContain(reference);
      for (const missing of [false, true]) {
        if (missing) rmSync(join(root, reference));
        else
          writeFileSync(join(root, reference), `${GENERATED_MARKER}\nedited\n`);
        const checked = await cli(["skills", "sync", "--check"]);
        expect(checked.exitCode).toBe(1);
        expect(record(checked.envelope.result)?.differences).toContain(
          reference,
        );
        expect(checked.stdout).toContain(reference);
        expect(existsSync(join(root, reference))).toBe(!missing);
        if (!missing)
          expect(readFileSync(join(root, reference), "utf8")).toBe(
            `${GENERATED_MARKER}\nedited\n`,
          );
      }
    } finally {
      list.mockRestore();
    }
  });
}, 30_000);

for (const kind of ["oversized", "unknown operation"])
  test(`noun reference lint refuses ${kind} before writing`, async () => {
    await withTemplate(async (root, _call, assembly) => {
      const field = kind === "oversized" ? "x".repeat(8192) : "sample.missing";
      const inputSchema = {
        type: "object",
        properties: { [field]: { type: "string" } },
      };
      const list = spyOn(assembly.catalog, "list").mockReturnValue([
        ...assembly.catalog.list(),
        { ...candidate(), inputSchema },
      ]);
      try {
        const result = await runCli(
          assembly.catalog,
          ["skills", "sync"],
          localCall(assembly),
        );
        expect(result.exitCode).toBe(1);
        expect(result.envelope).toMatchObject({
          ok: false,
          error: { code: "OUTPUT_INVALID" },
        });
        expect(result.stdout).toContain("sample/reference.md");
        expect(existsSync(join(root, ".agents/skills"))).toBe(false);
      } finally {
        list.mockRestore();
      }
    });
  }, 30_000);

type Call = (op: string, input?: object) => Promise<Record<string, unknown>>;

/** A project with no blocks that imported tpl/forge.template.json, which carries values and one skill. */
async function withTemplate(
  run: (root: string, call: Call, assembly: Assembly) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-template-skills-"));
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put(
    ".forge/config.yaml",
    JSON.stringify({ schemaVersion: "forge.config/1", blocks: {} }),
  );
  put(
    "tpl/forge.template.json",
    JSON.stringify({
      schemaVersion: "forge.template/1",
      id: "acme/delivery",
      version: "1.0.0",
      summary: "Delivery loop.",
      config: {
        schemaVersion: "forge.config/1",
        blocks: {},
        values: { review: { rounds: 2, fix: ["P0", "P1"] } },
      },
    }),
  );
  put(SOURCE, REVIEW);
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
    return { ...result, ...(record(result.ok ? result.result : {}) ?? {}) };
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
    expect(
      await call("template.import", {
        template: "tpl/forge.template.json",
        expectRevision: "",
      }),
    ).toMatchObject({ ok: true });
    await run(root, call, assembly);
  } finally {
    await assembly.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("skills sync renders a template skill from the project's values, and re-renders when one changes", async () => {
  await withTemplate(async (root, call) => {
    expect(existsSync(join(root, ".forge/skills"))).toBe(false);
    expect(await call("skills.sync")).toMatchObject({
      ok: true,
      written: [RENDERED],
      removed: [],
    });
    const first = readFileSync(join(root, RENDERED), "utf8");
    expect(first).toContain("Stop after 2 rounds; fix P0, P1.");
    expect(first).toContain(`---\n${GENERATED_MARKER}\n\n# review`);
    expect(
      await call("config.apply", {
        patch: [{ op: "set", path: "/values/review/rounds", value: 3 }],
        expectRevision: "",
      }),
    ).toMatchObject({ ok: true });
    expect(await call("skills.sync")).toMatchObject({ written: [RENDERED] });
    expect(readFileSync(join(root, RENDERED), "utf8")).toContain(
      "Stop after 3 rounds;",
    );
    // the template's source is read, never copied: editing it changes the next sync
    writeFileSync(join(root, SOURCE), REVIEW.replace("Stop", "Halt"));
    await call("skills.sync");
    expect(readFileSync(join(root, RENDERED), "utf8")).toContain(
      "Halt after 3",
    );
  });
}, 30_000);

test("plain files in a template skills folder do not prevent rendering or updating skills", async () => {
  await withTemplate(async (root, call) => {
    const readme = join(root, "tpl/skills/README.md");
    const text = "Ordinary template documentation.\n";
    writeFileSync(readme, text);
    expect(await call("skills.sync")).toMatchObject({
      ok: true,
      written: [RENDERED],
    });
    expect(readFileSync(join(root, RENDERED), "utf8")).toContain(
      "Stop after 2 rounds;",
    );
    expect(
      await call("config.apply", {
        patch: [{ op: "set", path: "/values/review/rounds", value: 3 }],
        expectRevision: "",
      }),
    ).toMatchObject({ ok: true });
    expect(await call("skills.sync")).toMatchObject({
      ok: true,
      written: [RENDERED],
    });
    expect(readFileSync(join(root, RENDERED), "utf8")).toContain(
      "Stop after 3 rounds;",
    );
    expect(readFileSync(readme, "utf8")).toBe(text);
  });
}, 30_000);

test("marker ownership adopts main copies, preserves user files, restores missing skills and compares text once", async () => {
  await withTemplate(async (root, call) => {
    const folder = dirname(join(root, RENDERED));
    const companion = join(folder, "agents/openai.yaml");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(root, RENDERED), `${GENERATED_MARKER}\nold main body\n`);
    mkdirSync(dirname(join(root, SOURCE, "../agents/openai.yaml")), {
      recursive: true,
    });
    writeFileSync(
      join(root, "tpl/skills/review/agents/openai.yaml"),
      "policy: false\n",
    );
    await call("skills.sync");
    expect(readFileSync(join(root, RENDERED), "utf8")).toContain(
      `${GENERATED_MARKER}\n<!-- forge companions: agents/openai.yaml -->\n`,
    );
    writeFileSync(join(folder, "NOTES.md"), "mine");
    const crlf = readFileSync(join(root, RENDERED), "utf8").replace(
      /\n/g,
      "\r\n",
    );
    writeFileSync(join(root, RENDERED), crlf);
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: true,
    });
    expect(await call("skills.sync")).toMatchObject({ written: [] });
    expect(readFileSync(join(root, RENDERED), "utf8")).toBe(crlf);
    writeFileSync(join(root, RENDERED), `${crlf}\nedit`);
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: false,
    });
    expect(await call("skills.sync")).toMatchObject({ written: [RENDERED] });
    rmSync(join(root, RENDERED));
    expect(await call("skills.sync")).toMatchObject({ written: [RENDERED] });
    expect(readFileSync(companion, "utf8")).toBe("policy: false\n");
    expect(readFileSync(join(folder, "NOTES.md"), "utf8")).toBe("mine");
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: true,
    });
  });
}, 30_000);

test("only listed companions are overwritten or retired and empty generated directories are pruned", async () => {
  await withTemplate(async (root, call) => {
    const source = join(root, "tpl/skills/review/agents/openai.yaml");
    const target = join(root, ".agents/skills/review/agents/openai.yaml");
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, "first\n");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "user collision\n");
    expect(await call("skills.sync")).toMatchObject({
      skipped: [".agents/skills/review/agents/openai.yaml"],
    });
    expect(readFileSync(join(root, RENDERED), "utf8")).not.toContain(
      "forge companions:",
    );
    expect(readFileSync(target, "utf8")).toBe("user collision\n");
    writeFileSync(target, "first\n");
    await call("skills.sync");
    writeFileSync(target, "edited listed file");
    await call("skills.sync");
    expect(readFileSync(target, "utf8")).toBe("first\n");
    rmSync(source);
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: false,
    });
    await call("skills.sync");
    expect(existsSync(dirname(target))).toBe(false);
    writeFileSync(join(root, ".agents/skills/review/NOTES.md"), "mine");
    await call("template.remove", {
      template: "acme/delivery",
      expectRevision: "",
    });
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: false,
    });
    await call("skills.sync");
    expect(existsSync(join(root, RENDERED))).toBe(false);
    expect(
      readFileSync(join(root, ".agents/skills/review/NOTES.md"), "utf8"),
    ).toBe("mine");
  });
}, 30_000);

test("unmarked SKILL.md protects its entire folder, including companions", async () => {
  await withTemplate(async (root, call) => {
    mkdirSync(dirname(join(root, RENDERED)), { recursive: true });
    writeFileSync(join(root, RENDERED), "user skill");
    mkdirSync(join(root, "tpl/skills/review/agents"));
    writeFileSync(
      join(root, "tpl/skills/review/agents/openai.yaml"),
      "generated",
    );
    expect(await call("skills.sync")).toMatchObject({
      skipped: [RENDERED],
      written: [],
    });
    const checked = await call("skills.sync", { check: true });
    expect(checked).toMatchObject({ ok: true, skipped: [RENDERED] });
    expect(JSON.stringify(checked.warnings)).toContain(
      `left alone because Forge did not write them: ${RENDERED}; delete them to let sync write Forge's copies`,
    );
    expect(existsSync(join(root, ".agents/skills/review/agents"))).toBe(false);
  });
}, 30_000);

test("check reports both generated drift and a left-alone template skill", async () => {
  await withTemplate(async (root, call, assembly) => {
    const other = "tpl/skills/other/SKILL.md";
    mkdirSync(dirname(join(root, other)));
    writeFileSync(
      join(root, other),
      REVIEW.replace("name: review", "name: other"),
    );
    await call("skills.sync");
    const edited = `${readFileSync(join(root, RENDERED), "utf8")}\nedit`;
    writeFileSync(join(root, RENDERED), edited);
    const skipped = ".agents/skills/other/SKILL.md";
    writeFileSync(join(root, skipped), "user skill");
    const checked = await runCli(
      assembly.catalog,
      ["skills", "sync", "--check"],
      localCall(assembly),
    );
    expect(checked.exitCode).toBe(1);
    expect(checked.stdout).toContain(RENDERED);
    expect(checked.stdout).toContain("run forge skills sync");
    expect(checked.envelope).toMatchObject({
      result: { skipped: [skipped] },
      warnings: [
        {
          code: "SKILLS_SKIPPED",
          message: `left alone because Forge did not write them: ${skipped}; delete them to let sync write Forge's copies`,
        },
      ],
    });
    expect(readFileSync(join(root, RENDERED), "utf8")).toBe(edited);
    expect(readFileSync(join(root, skipped), "utf8")).toBe("user skill");
  });
}, 30_000);

test.each(["EACCES", "EBUSY"])(
  "check reports %s reading a skill while sync still repairs other skills",
  async (code) => {
    await withTemplate(async (root, call, assembly) => {
      const companion = "tpl/skills/review/data.txt";
      writeFileSync(join(root, companion), "generated companion");
      await call("skills.sync");
      const original = readFileSync(join(root, RENDERED));
      rmSync(join(root, companion));
      const other = "tpl/skills/other/SKILL.md";
      mkdirSync(dirname(join(root, other)));
      writeFileSync(
        join(root, other),
        REVIEW.replace("name: review", "name: other"),
      );
      const mine = join(root, ".agents/skills/mine/SKILL.md");
      mkdirSync(dirname(mine));
      const oversized = "x".repeat(2 * 1024 * 1024);
      writeFileSync(mine, oversized);
      const real = fsAdapter.nodeConfigFiles;
      const spy = spyOn(fsAdapter, "nodeConfigFiles").mockImplementation(
        (folder) => {
          const files = real(folder);
          return {
            ...files,
            read(path, maxBytes) {
              if (join(folder, path) === join(root, RENDERED))
                throw Object.assign(new Error(`injected ${code}`), { code });
              return files.read(path, maxBytes);
            },
          };
        },
      );
      try {
        expect(await call("skills.sync")).toMatchObject({
          ok: false,
          status: "FAIL",
          error: { code: "SKILLS_READ_FAILED" },
          result: { written: [".agents/skills/other/SKILL.md"], skipped: [] },
          warnings: [
            {
              code: "SKILLS_READ_FAILED",
              message: `Cannot read skills: ${RENDERED}; see result.errors for details`,
            },
          ],
        });
        const checked = await runCli(
          assembly.catalog,
          ["skills", "sync", "--check"],
          localCall(assembly),
        );
        expect(checked.exitCode).toBe(1);
        expect(checked.envelope).toMatchObject({
          result: { skipped: [] },
          warnings: [
            {
              code: "SKILLS_READ_FAILED",
              message: `Cannot read skills: ${RENDERED}; see result.errors for details`,
            },
          ],
        });
        expect(checked.stdout).toContain(code);
        expect(checked.stdout).not.toContain("left alone");
        expect(checked.stdout).not.toContain("mine/SKILL.md");
        expect(readFileSync(join(root, RENDERED))).toEqual(original);
        expect(
          readFileSync(join(root, ".agents/skills/review/data.txt"), "utf8"),
        ).toBe("generated companion");
        expect(
          readFileSync(join(root, ".agents/skills/other/SKILL.md"), "utf8"),
        ).toContain(GENERATED_MARKER);
        expect(readFileSync(mine, "utf8")).toBe(oversized);
      } finally {
        spy.mockRestore();
      }
      expect(await call("skills.sync")).toMatchObject({
        ok: true,
        removed: [".agents/skills/review/data.txt"],
      });
      expect(await call("skills.sync", { check: true })).toMatchObject({
        ok: true,
        skipped: [],
        warnings: [],
      });
    });
  },
  30_000,
);

test.each([
  "inside link",
  "outside link",
  "template link",
  "large file",
  "large skill",
])(
  "R1 leaves unrelated user entry %s alone",
  async (kind) => {
    await withTemplate(async (root, call) => {
      await call("skills.sync");
      const outside = mkdtempSync(join(tmpdir(), "forge-user-skill-"));
      const name = kind === "template link" ? "review" : "mine";
      const folder = join(root, ".agents/skills", name);
      try {
        if (kind.endsWith("link")) {
          const target =
            kind === "outside link" ? outside : join(root, "shared");
          mkdirSync(target, { recursive: true });
          writeFileSync(
            join(target, "SKILL.md"),
            `${GENERATED_MARKER}\nuser target\n`,
          );
          if (name === "review") rmSync(folder, { recursive: true });
          symlinkSync(
            target,
            folder,
            process.platform === "win32" ? "junction" : "dir",
          );
        } else if (kind === "large file")
          writeFileSync(folder, "x".repeat(2 * 1024 * 1024));
        else {
          mkdirSync(folder);
          writeFileSync(join(folder, "SKILL.md"), "x".repeat(2 * 1024 * 1024));
        }
        for (const check of [false, true]) {
          const result = await call("skills.sync", { check });
          expect(result).toMatchObject({
            ok: true,
            skipped: name === "review" ? [".agents/skills/review"] : [],
          });
        }
        if (kind.endsWith("link"))
          expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toBe(
            `${GENERATED_MARKER}\nuser target\n`,
          );
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  },
  30_000,
);

test.each(["directory", "parent file", "file"])(
  "R1 companion collision %s is skipped without a check repair loop",
  async (kind) => {
    await withTemplate(async (root, call) => {
      const source = join(root, "tpl/skills/review/agents/openai.yaml");
      mkdirSync(dirname(source));
      writeFileSync(source, "generated");
      const folder = join(root, ".agents/skills/review");
      mkdirSync(folder, { recursive: true });
      const target = join(folder, "agents/openai.yaml");
      if (kind === "parent file")
        writeFileSync(join(folder, "agents"), "user parent");
      else {
        mkdirSync(dirname(target));
        if (kind === "directory") mkdirSync(target);
        else writeFileSync(target, "user file");
      }
      expect(await call("skills.sync")).toMatchObject({
        ok: true,
        skipped: [".agents/skills/review/agents/openai.yaml"],
      });
      expect(readFileSync(join(root, RENDERED), "utf8")).not.toContain(
        "forge companions:",
      );
      const result = await call("skills.sync", { check: true });
      expect(result).toMatchObject({
        ok: true,
        skipped: [".agents/skills/review/agents/openai.yaml"],
      });
      expect(JSON.stringify(result.warnings)).toContain(
        "left alone because Forge did not write them:",
      );
      expect(JSON.stringify(result.warnings)).not.toContain(
        "run forge skills sync",
      );
    });
  },
  30_000,
);

test("a known parent-file collision does not probe its impossible descendants", async () => {
  await withTemplate(async (root, call) => {
    mkdirSync(join(root, "tpl/skills/review/agents"));
    writeFileSync(
      join(root, "tpl/skills/review/agents/openai.yaml"),
      "generated",
    );
    mkdirSync(join(root, ".agents/skills/review"), { recursive: true });
    writeFileSync(join(root, ".agents/skills/review/agents"), "user parent");
    const real = fsAdapter.entryKind;
    const spy = spyOn(fsAdapter, "entryKind").mockImplementation(
      (base, path) => {
        if (
          join(base, path) ===
          join(root, ".agents/skills/review/agents/openai.yaml")
        )
          throw Object.assign(new Error("not a directory"), {
            code: "ENOTDIR",
          });
        return real(base, path);
      },
    );
    try {
      expect(await call("skills.sync")).toMatchObject({
        ok: true,
        skipped: [".agents/skills/review/agents/openai.yaml"],
        errors: [],
      });
    } finally {
      spy.mockRestore();
    }
  });
}, 30_000);

test("R1 refuses an alias junction inside a marked skill and names its SKILL.md", async () => {
  await withTemplate(async (root, call) => {
    const folder = join(root, ".agents/skills/review");
    await call("skills.sync");
    mkdirSync(join(folder, "agents"));
    writeFileSync(join(folder, "agents/openai.yaml"), "mine");
    symlinkSync(
      join(folder, "agents"),
      join(folder, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const edited = readFileSync(join(root, RENDERED), "utf8").replace(
      GENERATED_MARKER,
      `${GENERATED_MARKER}\n<!-- forge companions: alias/openai.yaml -->`,
    );
    writeFileSync(join(root, RENDERED), edited);
    const result = await call("skills.sync");
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain(RENDERED);
    expect(readFileSync(join(root, RENDERED), "utf8")).toBe(edited);
  });
}, 30_000);

test.each([false, true])(
  "R1 writes ownership last during file-to-directory companion transition (fail=%s)",
  async (fail) => {
    await withTemplate(async (root, call) => {
      const source = join(root, "tpl/skills/review/data");
      writeFileSync(source, "old");
      await call("skills.sync");
      const original = readFileSync(join(root, RENDERED));
      rmSync(source);
      mkdirSync(source);
      writeFileSync(join(source, "info.txt"), "new");
      const real = fsAdapter.nodeConfigFiles;
      const spy = spyOn(fsAdapter, "nodeConfigFiles").mockImplementation(
        (root) => {
          const files = real(root);
          return {
            ...files,
            write(path, bytes) {
              if (fail && path.endsWith("data/info.txt"))
                throw new Error("injected companion failure");
              files.write(path, bytes);
            },
          };
        },
      );
      try {
        const result = await call("skills.sync");
        expect(result).toMatchObject({ ok: !fail });
        if (fail) expect(readFileSync(join(root, RENDERED))).toEqual(original);
        else {
          expect(
            readFileSync(
              join(root, ".agents/skills/review/data/info.txt"),
              "utf8",
            ),
          ).toBe("new");
          expect(readFileSync(join(root, RENDERED), "utf8")).toContain(
            "forge companions: data/info.txt",
          );
        }
      } finally {
        spy.mockRestore();
      }
    });
  },
  30_000,
);

test("invalid companion lists refuse the whole sync before writes, including internal junctions", async () => {
  await withTemplate(async (root, call) => {
    await call("skills.sync");
    const original = readFileSync(join(root, RENDERED), "utf8");
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "x"), "untouched");
    symlinkSync(
      outside,
      join(root, ".agents/skills/review/link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    for (const path of [
      "../x",
      "SKILL.md",
      "agents\\openai.yaml",
      "link/x",
      "/x",
      "a//x",
      "./x",
    ]) {
      const edited = original.replace(
        GENERATED_MARKER,
        `${GENERATED_MARKER}\n<!-- forge companions: ${path} -->`,
      );
      writeFileSync(join(root, RENDERED), edited);
      const result = await call("skills.sync");
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).toContain(path.replace(/\\/g, "\\\\"));
      expect(readFileSync(join(root, RENDERED), "utf8")).toBe(edited);
      expect(readFileSync(join(outside, "x"), "utf8")).toBe("untouched");
    }
  });
}, 30_000);

test("NUL companions compare byte-exact while text companions normalize CRLF", async () => {
  await withTemplate(async (root, call) => {
    const source = join(root, "tpl/skills/review/data.bin");
    const target = join(root, ".agents/skills/review/data.bin");
    writeFileSync(source, Buffer.from([0, 13, 10, 255]));
    await call("skills.sync");
    writeFileSync(source, Buffer.from([0, 10, 255]));
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: false,
    });
    await call("skills.sync");
    expect(readFileSync(target)).toEqual(Buffer.from([0, 10, 255]));
  });
}, 30_000);

test("ambiguous companion names cannot turn user files into owned paths", async () => {
  await withTemplate(async (root, call) => {
    for (const name of ["NOTES, extra.md", " leading.md"]) {
      const source = join(root, "tpl/skills/review", name);
      writeFileSync(source, "companion");
      expect(await call("skills.sync")).toMatchObject({ ok: false });
      expect(existsSync(join(root, RENDERED))).toBe(false);
      rmSync(source);
    }
  });
}, 30_000);

test("distinct adapter dirs sync once and retiring a whole generated tree leaves no empty folders", async () => {
  await withTemplate(async (root, call) => {
    const dirs = [
      ".agents/skills",
      "./.agents/skills/",
      ...(["win32", "darwin"].includes(process.platform)
        ? [".AGENTS/skills"]
        : []),
    ];
    const result = syncSkills(root, [], undefined, dirs, {
      sources: [{ root, file: "tpl/forge.template.json" }],
      values: { review: { rounds: 2, fix: ["P0", "P1"] } },
    });
    expect(result.written).toHaveLength(1);
    const retired = join(root, ".agents/skills/old");
    mkdirSync(join(retired, "agents"), { recursive: true });
    writeFileSync(
      join(retired, "SKILL.md"),
      `${GENERATED_MARKER}\n<!-- forge companions: agents/openai.yaml -->\n`,
    );
    writeFileSync(join(retired, "agents/openai.yaml"), "old");
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: false,
    });
    await call("skills.sync");
    expect(existsSync(retired)).toBe(false);
  });
}, 30_000);

test("R1 a former companion replaced by a user directory never grants ownership of its children", async () => {
  await withTemplate(async (root, call) => {
    const source = join(root, "tpl/skills/review/data");
    writeFileSync(source, "generated old file");
    await call("skills.sync");
    rmSync(source);
    mkdirSync(source);
    writeFileSync(join(source, "info.txt"), "generated new file");
    const target = join(root, ".agents/skills/review/data");
    rmSync(target);
    mkdirSync(target);
    writeFileSync(join(target, "info.txt"), "user file");
    expect(await call("skills.sync")).toMatchObject({
      ok: true,
      skipped: [".agents/skills/review/data/info.txt"],
    });
    expect(readFileSync(join(target, "info.txt"), "utf8")).toBe("user file");
  });
}, 30_000);

test("a linked template skill folder is refused without deleting its rendered files", async () => {
  await withTemplate(async (root, call) => {
    writeFileSync(join(root, "tpl/skills/review/data.txt"), "keep companion");
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    const companion = join(root, ".agents/skills/review/data.txt");
    const originalSkill = readFileSync(join(root, RENDERED));
    const originalCompanion = readFileSync(companion);
    const entry = "tpl/skills/review";
    const moved = join(root, "tpl/review-source");
    renameSync(join(root, entry), moved);
    symlinkSync(
      moved,
      join(root, entry),
      process.platform === "win32" ? "junction" : "dir",
    );

    const failed = await call("skills.sync");
    expect(failed).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    expect(JSON.stringify(failed)).toContain(entry);
    expect(JSON.stringify(failed)).toContain("link");
    expect(readFileSync(join(root, RENDERED))).toEqual(originalSkill);
    expect(readFileSync(companion)).toEqual(originalCompanion);
  });
}, 30_000);

test("an unreadable template skill is reported without deleting its rendered files", async () => {
  await withTemplate(async (root, call) => {
    const companion = "tpl/skills/review/data.txt";
    writeFileSync(join(root, companion), "keep companion");
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    const original = readFileSync(join(root, RENDERED));
    rmSync(join(root, companion));
    rmSync(join(root, SOURCE));
    mkdirSync(join(root, SOURCE));

    const failed = await call("skills.sync");
    expect(existsSync(join(root, RENDERED))).toBe(true);
    expect(readFileSync(join(root, RENDERED))).toEqual(original);
    expect(
      readFileSync(join(root, ".agents/skills/review/data.txt"), "utf8"),
    ).toBe("keep companion");
    expect(failed).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
    expect(JSON.stringify(failed)).toContain(SOURCE);
  });
}, 30_000);

test.each(["EACCES", "EBUSY", "EPERM", "EISDIR", "ENOTDIR"])(
  "a template source read failure %s names the source and preserves the rendered skill",
  async (code) => {
    await withTemplate(async (root, call) => {
      expect(await call("skills.sync")).toMatchObject({ ok: true });
      const original = readFileSync(join(root, RENDERED));
      const real = fsAdapter.nodeConfigFiles;
      const spy = spyOn(fsAdapter, "nodeConfigFiles").mockImplementation(
        (folder) => {
          const files = real(folder);
          return {
            ...files,
            read(path, maxBytes) {
              if (join(folder, path) === join(root, SOURCE))
                throw Object.assign(new Error(`injected ${code}`), { code });
              return files.read(path, maxBytes);
            },
          };
        },
      );
      try {
        const failed = await call("skills.sync");
        expect(existsSync(join(root, RENDERED))).toBe(true);
        expect(readFileSync(join(root, RENDERED))).toEqual(original);
        expect(failed).toMatchObject({
          ok: false,
          error: { code: "INPUT_INVALID" },
        });
        expect(JSON.stringify(failed)).toContain(SOURCE);
        expect(JSON.stringify(failed)).toContain(code);
      } finally {
        spy.mockRestore();
      }
    });
  },
  30_000,
);

test.each(["frontmatter", "placeholder"])(
  "invalid template skill %s preserves the previously rendered skill",
  async (kind) => {
    await withTemplate(async (root, call) => {
      expect(await call("skills.sync")).toMatchObject({ ok: true });
      const original = readFileSync(join(root, RENDERED));
      writeFileSync(
        join(root, SOURCE),
        kind === "frontmatter" ? "# incomplete" : `${REVIEW}{{values.unknown}}`,
      );
      const failed = await call("skills.sync");
      expect(failed).toMatchObject({
        ok: false,
        error: {
          code: kind === "frontmatter" ? "OUTPUT_INVALID" : "INPUT_INVALID",
        },
      });
      expect(JSON.stringify(failed)).toContain("review/SKILL.md");
      expect(readFileSync(join(root, RENDERED))).toEqual(original);
    });
  },
  30_000,
);

test("skills sync refuses markdown companions with unknown operations and literal models before writes", async () => {
  await withTemplate(async (root, call) => {
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    const original = readFileSync(join(root, RENDERED));
    writeFileSync(join(root, SOURCE), REVIEW.replace("Stop", "Halt"));
    writeFileSync(
      join(root, "tpl/skills/review/reference.md"),
      "# Reference\n\nRun `forge nosuch op` with gpt-5.\n",
    );
    for (const check of [false, true]) {
      const failed = await call("skills.sync", { check });
      expect(failed).toMatchObject({
        ok: false,
        error: { code: "OUTPUT_INVALID" },
      });
      expect(JSON.stringify(failed)).toContain("review/reference.md");
      expect(JSON.stringify(failed)).toContain("unknown operation nosuch.op");
      expect(JSON.stringify(failed)).toContain("literal model or effort");
      expect(readFileSync(join(root, RENDERED))).toEqual(original);
      expect(existsSync(join(root, ".agents/skills/review/reference.md"))).toBe(
        false,
      );
    }
  });
}, 30_000);

test.each([
  ["literal effort", "reasoning high", "literal model or effort"],
  ["oversized UTF-8 text", "é".repeat(4097), "8194 bytes; the limit is 8192"],
])(
  "skills sync refuses invalid nested markdown companion: %s",
  async (_kind, text, problem) => {
    await withTemplate(async (root, call) => {
      const path = "review/details/reference.MD";
      mkdirSync(join(root, "tpl/skills/review/details"));
      writeFileSync(join(root, "tpl/skills", path), text);
      const failed = await call("skills.sync");
      expect(failed).toMatchObject({
        ok: false,
        error: { code: "OUTPUT_INVALID" },
      });
      expect(JSON.stringify(failed)).toContain(path);
      expect(JSON.stringify(failed)).toContain(problem);
      expect(existsSync(join(root, RENDERED))).toBe(false);
    });
  },
  30_000,
);

test("markdown companions need no frontmatter and copy unchanged while scripts and YAML are not linted", async () => {
  await withTemplate(async (root, call) => {
    const companions = {
      "reference.md": "# Reference\r\nUse `forge catalog list`.\r\n",
      "details/reference.MD": "# Details\nKeep {{values.review.rounds}}.\n",
      "helper.mjs": "// forge nosuch op, gpt-5, reasoning high\n",
      "agents/openai.yaml": "model: gpt-5\n",
    };
    for (const [path, text] of Object.entries(companions)) {
      const source = join(root, "tpl/skills/review", path);
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(source, text);
    }
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    for (const [path, text] of Object.entries(companions))
      expect(readFileSync(join(root, ".agents/skills/review", path))).toEqual(
        Buffer.from(text),
      );
    expect(await call("skills.sync", { check: true })).toMatchObject({
      ok: true,
      differences: [],
    });
  });
}, 30_000);

test("a genuinely removed template skill source still retires its rendered skill", async () => {
  await withTemplate(async (root, call) => {
    expect(await call("skills.sync")).toMatchObject({ ok: true });
    expect(existsSync(join(root, RENDERED))).toBe(true);
    rmSync(join(root, SOURCE));
    expect(await call("skills.sync")).toMatchObject({
      ok: true,
      removed: [RENDERED],
    });
    expect(existsSync(join(root, RENDERED))).toBe(false);
  });
}, 30_000);

test("an unknown placeholder fails skills sync and names the placeholder", async () => {
  await withTemplate(async (root, call) => {
    writeFileSync(
      join(root, SOURCE),
      `${REVIEW}Merge by {{values.merge.by}}.\n`,
    );
    const failed = await call("skills.sync");
    expect(failed).toMatchObject({ ok: false });
    expect(JSON.stringify(failed)).toContain("{{values.merge.by}}");
    expect(existsSync(join(root, RENDERED))).toBe(false);
  });
}, 30_000);

test("skills sync keeps non-values placeholders intact as written", async () => {
  await withTemplate(async (root, call) => {
    const foreign =
      "Use {{name}}, {{#each items}}{{this}}{{/each}}, {{{raw}}}, and {{valuesList}}.\n";
    writeFileSync(join(root, SOURCE), `${REVIEW}${foreign}`);
    expect(await call("skills.sync")).toMatchObject({
      ok: true,
      written: [RENDERED],
    });
    const rendered = readFileSync(join(root, RENDERED), "utf8");
    expect(rendered).toContain("Stop after 2 rounds; fix P0, P1.");
    expect(rendered).toContain(foreign);
  });
}, 30_000);

test("removing the template, then syncing, deletes its generated skill and keeps hand-written ones", async () => {
  await withTemplate(async (root, call) => {
    await call("skills.sync", { dir: "custom/skills" });
    const generated = join(root, "custom/skills/review/SKILL.md");
    expect(existsSync(generated)).toBe(true);
    const mine = join(root, "custom/skills/mine/SKILL.md");
    mkdirSync(dirname(mine), { recursive: true });
    writeFileSync(mine, "---\nname: mine\ndescription: mine\n---\n");
    writeFileSync(join(root, "custom/skills/README.md"), "stray file");
    expect(
      await call("template.remove", {
        template: "acme/delivery",
        expectRevision: "",
      }),
    ).toMatchObject({ ok: true });
    expect(await call("skills.sync", { dir: "custom/skills" })).toMatchObject({
      ok: true,
      written: [],
      removed: ["custom/skills/review/SKILL.md"],
    });
    expect(existsSync(generated)).toBe(false);
    expect(existsSync(mine)).toBe(true);
  });
}, 30_000);

test("a generated skill converted to CRLF is still recognized: updated when values change, removed with its template", async () => {
  await withTemplate(async (root, call) => {
    await call("skills.sync");
    const target = join(root, RENDERED);
    const toCrlf = (): void =>
      writeFileSync(
        target,
        readFileSync(target, "utf8").replace(/\r?\n/g, "\r\n"),
      );
    toCrlf();
    expect(
      await call("config.apply", {
        patch: [{ op: "set", path: "/values/review/rounds", value: 5 }],
        expectRevision: "",
      }),
    ).toMatchObject({ ok: true });
    expect(await call("skills.sync")).toMatchObject({
      written: [RENDERED],
      skipped: [],
    });
    const updated = readFileSync(target, "utf8");
    expect(updated).toContain("Stop after 5 rounds;");
    expect(updated).not.toContain("\r");
    toCrlf();
    await call("template.remove", {
      template: "acme/delivery",
      expectRevision: "",
    });
    expect(await call("skills.sync")).toMatchObject({ removed: [RENDERED] });
    expect(existsSync(target)).toBe(false);
  });
}, 30_000);

test.each([
  "folder metadata",
  "metadata",
  "companion metadata",
  "second read",
  "companion read",
  "second companion read",
  "write",
  "remove",
])(
  "access failures isolate one skill's %s and discard its remaining actions",
  async (operation) => {
    await withTemplate(async (root, call, assembly) => {
      const source = join(root, "tpl/skills/review");
      const folder = join(root, ".agents/skills/review");
      writeFileSync(join(source, "a.txt"), "retired");
      writeFileSync(join(source, "z.txt"), "old");
      await call("skills.sync");
      const original = readFileSync(join(root, RENDERED));
      rmSync(join(source, "a.txt"));
      writeFileSync(join(source, "z.txt"), "new");
      mkdirSync(join(root, "tpl/skills/other"));
      writeFileSync(
        join(root, "tpl/skills/other/SKILL.md"),
        REVIEW.replace("name: review", "name: other"),
      );
      const real = fsAdapter.nodeConfigFiles;
      const realKind = fsAdapter.entryKind;
      let reads = 0;
      let companionReads = 0;
      const fail = (): never => {
        throw Object.assign(new Error(`injected ${operation}`), {
          code: "EPERM",
        });
      };
      const kindSpy = spyOn(fsAdapter, "entryKind").mockImplementation(
        (base, path) => {
          if (operation === "folder metadata" && join(base, path) === folder)
            fail();
          if (
            operation === "metadata" &&
            join(base, path) === join(root, RENDERED)
          )
            fail();
          if (
            operation === "companion metadata" &&
            join(base, path) === join(folder, "z.txt")
          )
            fail();
          return realKind(base, path);
        },
      );
      const spy = spyOn(fsAdapter, "nodeConfigFiles").mockImplementation(
        (base) => {
          const files = real(base);
          return {
            ...files,
            read(path, maxBytes) {
              if (
                join(base, path) === join(root, RENDERED) &&
                ++reads === 2 &&
                operation === "second read"
              )
                fail();
              if (
                join(base, path) === join(folder, "z.txt") &&
                ++companionReads ===
                  (operation === "second companion read" ? 2 : 1) &&
                ["companion read", "second companion read"].includes(operation)
              )
                fail();
              return files.read(path, maxBytes);
            },
            write(path, bytes) {
              if (
                join(base, path) === join(folder, "z.txt") &&
                operation === "write"
              )
                fail();
              files.write(path, bytes);
            },
            remove(path, expected) {
              if (
                join(base, path) === join(folder, "a.txt") &&
                operation === "remove"
              )
                fail();
              files.remove(path, expected);
            },
          };
        },
      );
      try {
        const checked = await runCli(
          assembly.catalog,
          ["skills", "sync", "--check"],
          localCall(assembly),
        );
        expect(checked.exitCode).toBe(1);
        reads = 0;
        companionReads = 0;
        const synced = await runCli(
          assembly.catalog,
          ["skills", "sync"],
          localCall(assembly),
        );
        const applying = ["write", "remove"].includes(operation);
        const code =
          operation === "write"
            ? "SKILLS_WRITE_FAILED"
            : operation === "remove"
              ? "SKILLS_REMOVE_FAILED"
              : "SKILLS_READ_FAILED";
        expect(synced.exitCode).toBe(1);
        expect(synced.envelope.warnings.map((warning) => warning.code)).toEqual(
          [code],
        );
        if (applying) {
          const failed = `.agents/skills/review/${operation === "write" ? "z.txt" : "a.txt"}`;
          expect(synced.envelope).toMatchObject({
            ok: false,
            error: { code },
            result: {
              errors: [
                {
                  op: operation,
                  path: failed,
                  message: `injected ${operation}`,
                },
              ],
            },
          });
          expect(synced.stdout).toContain(failed);
          expect(checked.stdout).toContain(failed);
          const after = await runCli(
            assembly.catalog,
            ["skills", "sync", "--check"],
            localCall(assembly),
          );
          expect(after.exitCode).toBe(1);
          expect(after.stdout).toContain(failed);
          expect(validateResultEnvelope(synced.envelope).ok).toBe(true);
        }
        expect(readFileSync(join(root, RENDERED))).toEqual(original);
        expect(readFileSync(join(folder, "z.txt"), "utf8")).toBe("old");
        if (operation !== "write")
          expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("retired");
        expect(existsSync(join(root, ".agents/skills/other/SKILL.md"))).toBe(
          true,
        );
        if (!["write", "remove"].includes(operation)) {
          const expected =
            operation === "folder metadata"
              ? ".agents/skills/review"
              : operation.includes("companion")
                ? ".agents/skills/review/z.txt"
                : RENDERED;
          const failures = record(synced.envelope.result)?.errors;
          expect(
            record(Array.isArray(failures) ? failures[0] : undefined)?.path,
          ).toBe(expected);
          expect(
            checked.envelope.warnings.map((warning) => warning.code),
          ).toEqual(["SKILLS_READ_FAILED"]);
          expect(
            JSON.stringify(record(checked.envelope.result)?.unchanged),
          ).not.toContain("review/");
        }
      } finally {
        spy.mockRestore();
        kindSpy.mockRestore();
      }
    });
  },
  30_000,
);

test.each(["marked", "unmarked", "marker beyond limit"])(
  "oversized %s skills retain ownership reporting without writes",
  async (kind) => {
    await withTemplate(async (root, call, assembly) => {
      await call("skills.sync");
      const text =
        kind === "marked"
          ? `${GENERATED_MARKER}\r\n${"x".repeat(2 * 1024 * 1024)}`
          : kind === "marker beyond limit"
            ? `${"x".repeat(2 * 1024 * 1024)}\n${GENERATED_MARKER}`
            : "x".repeat(2 * 1024 * 1024);
      writeFileSync(join(root, RENDERED), text);
      for (const check of [false, true]) {
        const response = await runCli(
          assembly.catalog,
          ["skills", "sync", ...(check ? ["--check"] : [])],
          localCall(assembly),
        );
        expect(response.exitCode).toBe(0);
        expect(
          response.envelope.warnings.map((warning) => warning.code),
        ).toEqual(["SKILLS_SKIPPED"]);
        expect(record(response.envelope.result)?.skipped).toEqual([RENDERED]);
        expect(readFileSync(join(root, RENDERED), "utf8")).toBe(text);
      }
    });
  },
  30_000,
);

test.each(["write", "remove"])(
  "plain %s failure precedes many planned paths without repair advice",
  async (operation) => {
    await withTemplate(async (root, call, assembly) => {
      const source = join(root, "tpl/skills/review");
      writeFileSync(join(source, "old.txt"), "retired");
      await call("skills.sync");
      rmSync(join(source, "old.txt"));
      const names = Array.from(
        { length: 150 },
        (_, i) => `item-${String(i).padStart(3, "0")}-${"x".repeat(24)}.txt`,
      );
      for (const name of names) writeFileSync(join(source, name), "new");
      const failed = `.agents/skills/review/${operation === "write" ? names.at(-1)! : "old.txt"}`;
      const real = fsAdapter.nodeConfigFiles;
      const spy = spyOn(fsAdapter, "nodeConfigFiles").mockImplementation(
        (base) => {
          const files = real(base);
          const fail = (path: string): void => {
            if (join(base, path) === join(root, failed))
              throw Object.assign(new Error("injected failure"), {
                code: "EPERM",
              });
          };
          return {
            ...files,
            write(path, bytes) {
              if (operation === "write") fail(path);
              files.write(path, bytes);
            },
            remove(path, expected) {
              if (operation === "remove") fail(path);
              files.remove(path, expected);
            },
          };
        },
      );
      try {
        const checked = await runCli(
          assembly.catalog,
          ["skills", "sync", "--check"],
          localCall(assembly),
        );
        expect(checked.exitCode).toBe(1);
        expect(checked.stdout).toContain("run forge skills sync");
        expect(record(checked.envelope.result)?.differences).toContain(failed);
        const synced = await runCli(
          assembly.catalog,
          ["skills", "sync"],
          localCall(assembly),
        );
        expect(synced.exitCode).toBe(1);
        expect(synced.envelope.ok).toBe(false);
        if (!synced.envelope.ok) {
          expect(synced.envelope.error.message).toContain(failed);
          expect(synced.envelope.error.message).not.toContain(
            "run forge skills sync",
          );
        }
        expect(validateResultEnvelope(synced.envelope).ok).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
  },
  30_000,
);

test("successful removal and failed parent cleanup report different paths once", async () => {
  await withTemplate(async (root, call, assembly) => {
    const source = join(root, "tpl/skills/review/data/old.txt");
    mkdirSync(dirname(source));
    writeFileSync(source, "retired");
    await call("skills.sync");
    rmSync(source);
    const parent = ".agents/skills/review/data";
    const removed = `${parent}/old.txt`;
    const spy = spyOn(fsAdapter, "removeEmptyParents").mockImplementation(
      () => {
        throw Object.assign(new Error("injected cleanup failure"), {
          code: "EACCES",
          relativePath: parent,
        });
      },
    );
    try {
      const result = await runCli(
        assembly.catalog,
        ["skills", "sync"],
        localCall(assembly),
      );
      expect(result.exitCode).toBe(1);
      expect(record(result.envelope.result)?.removed).toEqual([removed]);
      const failures = record(result.envelope.result)?.errors;
      expect(
        record(Array.isArray(failures) ? failures[0] : undefined)?.path,
      ).toBe(parent);
      expect(JSON.stringify(failures)).not.toContain(removed);
      expect(existsSync(join(root, removed))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
}, 30_000);

test("many read failures share one bounded warning and keep full diagnostics", async () => {
  await withTemplate(async (root, call, assembly) => {
    for (let i = 0; i < 100; i++) {
      const folder = join(
        root,
        `.agents/skills/locked-${String(i).padStart(3, "0")}`,
      );
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), GENERATED_MARKER);
    }
    const real = fsAdapter.nodeConfigFiles;
    const spy = spyOn(fsAdapter, "nodeConfigFiles").mockImplementation(
      (base) => {
        const files = real(base);
        return {
          ...files,
          read(path, maxBytes) {
            if (base.includes("locked-") && path === "SKILL.md")
              throw Object.assign(new Error("EBUSY ".repeat(1000)), {
                code: "EBUSY",
              });
            return files.read(path, maxBytes);
          },
        };
      },
    );
    try {
      for (const check of [false, true]) {
        if (check)
          writeFileSync(
            join(root, RENDERED),
            `${readFileSync(join(root, RENDERED), "utf8")}\ndrift`,
          );
        const response = await runCli(
          assembly.catalog,
          ["skills", "sync", ...(check ? ["--check"] : [])],
          localCall(assembly),
        );
        expect(response.exitCode).toBe(1);
        expect(validateResultEnvelope(response.envelope).ok).toBe(true);
        expect(
          response.envelope.warnings.map((warning) => warning.code),
        ).toEqual(["SKILLS_READ_FAILED"]);
        expect(record(response.envelope.result)?.errors).toHaveLength(100);
        expect(
          JSON.stringify(record(response.envelope.result)?.errors),
        ).toContain("locked-099/SKILL.md");
        if (check) {
          expect(response.envelope.ok).toBe(false);
          if (!response.envelope.ok)
            expect(response.envelope.error.message).toContain(RENDERED);
          if (!response.envelope.ok)
            expect(response.envelope.error.message).toContain(
              "run forge skills sync",
            );
          expect(record(response.envelope.result)?.differences).toEqual([
            RENDERED,
          ]);
        } else {
          expect(response.envelope).toMatchObject({
            ok: false,
            status: "FAIL",
            error: { code: "SKILLS_READ_FAILED" },
          });
        }
      }
      expect(existsSync(join(root, RENDERED))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
}, 30_000);

test("skills check help and input description include read failures", async () => {
  await withTemplate(async (_root, _call, assembly) => {
    const help = await runCli(
      assembly.catalog,
      ["skills", "sync", "--help"],
      localCall(assembly),
    );
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("read failures");
    expect(help.stdout).toContain("oversized SKILL.md");
    const described = await runCli(
      assembly.catalog,
      ["skills", "sync", "--help", "--json"],
      localCall(assembly),
    );
    const entries = record(described.envelope.result)?.operations;
    const input = record(
      Array.isArray(entries) ? entries[0] : undefined,
    )?.inputSchema;
    expect(JSON.stringify(input)).toContain("read failures");
    expect(JSON.stringify(input)).toContain("oversized SKILL.md");
  });
}, 30_000);

test("a hand-written file at a template skill's target is reported and left untouched", async () => {
  await withTemplate(async (root, call) => {
    const mine = "---\nname: review\ndescription: mine\n---\n";
    mkdirSync(dirname(join(root, RENDERED)), { recursive: true });
    writeFileSync(join(root, RENDERED), mine);
    expect(await call("skills.sync")).toMatchObject({
      ok: true,
      written: [],
      skipped: [RENDERED],
      removed: [],
    });
    expect(readFileSync(join(root, RENDERED), "utf8")).toBe(mine);
  });
}, 30_000);
