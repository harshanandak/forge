import { expect, test } from "bun:test";
import { BUDGET_PATH, findOverBudget, parseBudget } from "./lib/budget.ts";
import {
  format,
  listRepoFiles,
  readJson,
  readRepoFiles,
  type SourceFile,
  type Violation,
} from "./lib/repo.ts";

const AGENTS_MD_HARD_CEILING_BYTES = 4096;
const SKILL_FILES_TOTAL_BUDGET_BYTES = 26_500;
const SKILL_ROOT_PREFIXES = [
  "templates/delivery/skills/",
  ".agents/skills/",
] as const;

function isSkillFile(path: string): boolean {
  return (
    path.endsWith("/SKILL.md") &&
    SKILL_ROOT_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
}

function findUncappedSkills(
  paths: readonly string[],
  caps: ReadonlyMap<string, number>,
): Violation[] {
  const violations: Violation[] = [];
  for (const path of paths) {
    if (!isSkillFile(path)) continue;
    if (!caps.has(path)) {
      violations.push({
        rule: "agent-context-budget",
        file: path,
        message: `missing byte cap in ${BUDGET_PATH}; trim prose or add an explicit budget entry`,
      });
    }
  }
  return violations;
}

function findSkillTotalOverBudget(
  files: readonly SourceFile[],
  totalBudget: number,
): Violation[] {
  const totalBytes = files
    .filter((file) => isSkillFile(file.path))
    .reduce((sum, file) => sum + Buffer.byteLength(file.text, "utf8"), 0);
  if (totalBytes <= totalBudget) return [];
  return [
    {
      rule: "agent-context-budget",
      file: "templates/delivery/skills/*/SKILL.md",
      message: `combined SKILL.md size is ${totalBytes} bytes, over the ${totalBudget}-byte ceiling; trim prose or justify raising SKILL_FILES_TOTAL_BUDGET_BYTES`,
    },
  ];
}

test("AGENTS.md cap stays within the hard ceiling and all skills are capped", () => {
  const caps = parseBudget(readJson(BUDGET_PATH));
  const agentsCap = caps.get("AGENTS.md");
  expect(agentsCap).toBeDefined();
  expect(agentsCap).toBeLessThanOrEqual(AGENTS_MD_HARD_CEILING_BYTES);

  const repoPaths = listRepoFiles();
  const skillPaths = repoPaths.filter(isSkillFile);
  expect(skillPaths.length).toBeGreaterThan(0);
  expect(format(findUncappedSkills(skillPaths, caps))).toEqual([]);

  const files = readRepoFiles([
    ...new Set(["AGENTS.md", ...skillPaths, ...caps.keys()]),
  ]);
  expect(format(findOverBudget(files, caps))).toEqual([]);
  expect(
    format(findSkillTotalOverBudget(files, SKILL_FILES_TOTAL_BUDGET_BYTES)),
  ).toEqual([]);
}, 30_000);

test("uncapped skill files are rejected with an actionable message", () => {
  const caps = new Map([["AGENTS.md", 2700]]);
  const violations = findUncappedSkills(
    [
      "templates/delivery/skills/new-skill/SKILL.md",
      ".agents/skills/x/SKILL.md",
    ],
    caps,
  );
  expect(violations).toHaveLength(2);
  expect(violations[0]?.message).toContain(
    `missing byte cap in ${BUDGET_PATH}`,
  );
}, 30_000);

test("combined SKILL.md byte ceiling rejects aggregate bloat", () => {
  const files: SourceFile[] = [
    { path: "templates/delivery/skills/a/SKILL.md", text: "a".repeat(60) },
    { path: "templates/delivery/skills/b/SKILL.md", text: "é".repeat(25) },
  ];
  expect(findSkillTotalOverBudget(files, 110)).toEqual([]);
  const violations = findSkillTotalOverBudget(files, 109);
  expect(violations).toHaveLength(1);
  expect(violations[0]?.message).toContain(
    "combined SKILL.md size is 110 bytes",
  );
}, 30_000);
