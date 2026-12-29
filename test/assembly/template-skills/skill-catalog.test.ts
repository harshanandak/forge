import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renderSkillCatalog,
  syncSkills,
  type TemplateSkills,
} from "../../../src/assembly/skills.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { GENERATED_MARKER } from "../../../src/surface/skills.ts";
import { candidate } from "../../surface/fixtures/catalog.ts";

test("renders the same skill bytes as a fresh sync", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-skill-catalog-"));
  try {
    const source = join(root, "tpl", "skills", "review");
    mkdirSync(join(source, "examples"), { recursive: true });
    const frontmatter =
      '---\nname: review\ndescription: "Use when reviewing patches."\nmetadata:\n  author: "Forge"\n---\n';
    const primary = join(source, "SKILL.md");
    const body = "Review {{values.rounds}} rounds.";
    writeFileSync(primary, `${frontmatter}\n${body}\n`);
    const companion = Uint8Array.of(0, 13, 10, 255);
    writeFileSync(join(source, "examples", "payload.bin"), companion);
    const templates = {
      sources: [{ root, file: "tpl/forge.template.json" }],
      values: { rounds: 3 },
    };
    const candidates = [candidate()];
    const catalog = renderSkillCatalog(candidates, "test", templates);
    expect(existsSync(join(root, ".agents"))).toBe(false);
    expect(catalog.map(({ path }) => path).sort()).toEqual([
      "review/SKILL.md",
      "review/examples/payload.bin",
      "sample/SKILL.md",
      "sample/reference.md",
    ]);
    const decoder = new TextDecoder();
    const review = catalog.find(({ path }) => path === "review/SKILL.md")!;
    expect(decoder.decode(review.bytes).startsWith(frontmatter)).toBe(true);
    expect(decoder.decode(review.bytes)).toContain("Review 3 rounds.");
    const payload = catalog.find(({ path }) => path.endsWith("/payload.bin"))!;
    expect(new Uint8Array(payload.bytes)).toEqual(companion);

    const synced = syncSkills(root, candidates, "test", undefined, templates);
    expect(synced.errors).toEqual([]);
    expect(synced.written).toHaveLength(catalog.length);
    for (const { noun, path, bytes } of catalog) {
      expect(path.split("/")[0]).toBe(noun);
      const onDisk = readFileSync(join(root, synced.dir, path));
      expect(new Uint8Array(bytes)).toEqual(new Uint8Array(onDisk));
    }

    writeFileSync(primary, `${frontmatter}\nReview new evidence first.\n`);
    const updated = renderSkillCatalog(candidates, "test", templates);
    const updatedReview = updated.find(({ path }) => path === review.path);
    expect(updatedReview?.bytes).not.toEqual(review.bytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

function withCompanion(
  name: string,
  run: (root: string, templates: TemplateSkills) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "forge-skill-catalog-name-"));
  try {
    const source = join(root, "tpl", "skills", "review");
    mkdirSync(source, { recursive: true });
    const frontmatter = '---\nname: review\ndescription: "Review."\n---\n';
    writeFileSync(join(source, "SKILL.md"), frontmatter);
    writeFileSync(join(source, name), "notes");
    run(root, {
      sources: [{ root, file: "tpl/forge.template.json" }],
      values: undefined,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const name of [
  "notes, appendix.txt",
  "notes\u2028appendix.txt",
  "notes\u2029appendix.txt",
])
  test(`sync and catalog refuse companion ${encodeURIComponent(name)} before writing`, () => {
    withCompanion(name, (root, templates) => {
      for (const { render, origin } of [
        {
          render: () => syncSkills(root, [], undefined, undefined, templates),
          origin: ".agents/skills/review/SKILL.md",
        },
        {
          render: () => renderSkillCatalog([], undefined, templates),
          origin: "review/SKILL.md",
        },
      ]) {
        let failure: unknown;
        try {
          render();
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(ForgeFailure);
        expect(failure).toMatchObject({
          error: {
            code: "INPUT_INVALID",
            message: `Invalid companion path ${name} in ${origin}`,
          },
        });
        expect(existsSync(join(root, ".agents"))).toBe(false);
      }
    });
  }, 30_000);

for (const name of ["draft$'.txt", "a$&b.txt", "$1.txt", "a$$b.txt"])
  test(`companion ${name} is listed literally and syncs twice`, () => {
    withCompanion(name, (root, templates) => {
      const paths = [
        ".agents/skills/review/SKILL.md",
        `.agents/skills/review/${name}`,
      ];
      const sync = () => syncSkills(root, [], undefined, undefined, templates);
      const first = sync();
      expect(first.errors).toEqual([]);
      expect([...first.written].sort()).toEqual([...paths].sort());
      const skill = readFileSync(join(root, paths[0]!), "utf8");
      const lines = skill.split("\n");
      expect(lines[lines.indexOf(GENERATED_MARKER) + 1]).toBe(
        `<!-- forge companions: ${name} -->`,
      );
      const second = sync();
      expect(second.errors).toEqual([]);
      expect(second.written).toEqual([]);
      expect([...second.unchanged].sort()).toEqual([...paths].sort());
      const rendered = renderSkillCatalog([], undefined, templates).find(
        ({ path }) => path === "review/SKILL.md",
      );
      expect(new TextDecoder().decode(rendered?.bytes)).toBe(skill);
    });
  }, 30_000);

test("512 resources fit and the 513th is refused", () => {
  withCompanion("first.bin", (root, templates) => {
    const dir = join(root, "tpl", "skills", "review");
    for (let i = 0; i < 510; i++) writeFileSync(join(dir, String(i)), "");
    const render = () => renderSkillCatalog([], undefined, templates);
    expect(render()).toHaveLength(512);
    writeFileSync(join(dir, "extra"), "");
    expect(render).toThrow("Skill resource catalog exceeds 512 entries.");
  });
}, 30_000);

test("the first file crossing 1 MiB stops template rendering", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-catalog-bytes-"));
  try {
    for (let i = 0; i < 150; i++) {
      const name = `review${i}`;
      const dir = join(root, "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: "Review."\n---\n{{values.body}}`,
      );
    }
    let rendered = 0;
    const templates = {
      sources: [{ root, file: "forge.template.json" }],
      values: {
        get body() {
          rendered++;
          return "界".repeat(2600);
        },
      },
    };
    expect(() => renderSkillCatalog([], undefined, templates)).toThrow(
      "Skill resource catalog exceeds 1048576 bytes.",
    );
    expect(rendered).toBe(133);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
