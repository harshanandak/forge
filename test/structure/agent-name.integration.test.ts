import { expect, test } from "bun:test";
import { listRepoFiles, readRepoFiles } from "./lib/repo.ts";

const AGENT_ID = /(?<![\w-])forge\/agent(?![\w-])/;
const ALLOWED_PREFIX = "src/blocks/agent/";
const ALLOWED_FILES = new Set(["src/assembly/first-party.ts"]);

function findAgentNameLiterals(
  files: readonly { path: string; text: string }[],
): string[] {
  const hits: string[] = [];
  for (const file of files) {
    if (
      !file.path.startsWith("src/") ||
      file.path.startsWith(ALLOWED_PREFIX) ||
      ALLOWED_FILES.has(file.path)
    )
      continue;
    file.text.split(/\r?\n/).forEach((line, index) => {
      if (AGENT_ID.test(line))
        hits.push(`${file.path}:${index + 1}: ${line.trim()}`);
    });
  }
  return hits;
}

test("src outside the agent block and first-party table never names forge/agent", () => {
  const files = readRepoFiles(
    listRepoFiles().filter((path) => path.startsWith("src/")),
  );
  expect(findAgentNameLiterals(files)).toEqual([]);
}, 30_000);

test("the guard rejects forge/agent outside allowed paths and ignores forge/agent-config", () => {
  const planted = [
    {
      path: "src/assembly/index.ts",
      text: 'const match = id === "forge/agent";\n',
    },
    {
      path: "src/assembly/providers.ts",
      text: "const msg = `The forge/agent block is unavailable.`;\n",
    },
  ];
  expect(findAgentNameLiterals(planted)).toHaveLength(2);
  const allowed = [
    {
      path: "src/assembly/first-party.ts",
      text: '"forge/agent": new URL("../blocks/agent/", import.meta.url),\n',
    },
    {
      path: "src/blocks/agent/forge.block.json",
      text: '{ "id": "forge/agent" }\n',
    },
    {
      path: "src/registration.ts",
      text: 'const other = "forge/agent-config";\n',
    },
  ];
  expect(findAgentNameLiterals(allowed)).toEqual([]);
}, 5000);
