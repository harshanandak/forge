type RiskFlag = "windows" | "windows_acl" | "comment_guard";

export const changeScopeCases: readonly {
  name: string;
  paths: readonly string[];
  scope: "docs" | "full";
  requiredRisks: readonly RiskFlag[];
}[] = [
  {
    name: "allowlisted docs",
    paths: ["docs/reference/ci-tiers.md", "AGENTS.md"],
    scope: "docs",
    requiredRisks: [],
  },
  {
    name: "consumed docs",
    paths: ["docs/writing-a-block.md"],
    scope: "full",
    requiredRisks: [],
  },
  {
    name: "unknown path mixed with docs",
    paths: ["docs/reference/ci-tiers.md", "new-domain/README.md"],
    scope: "full",
    requiredRisks: ["windows"],
  },
  {
    name: "shared CI config",
    paths: [".github/workflows/ci.yml"],
    scope: "full",
    requiredRisks: ["windows", "windows_acl", "comment_guard"],
  },
  {
    name: "Windows ACL",
    paths: ["hub/src/adapters/windows-security.ts"],
    scope: "full",
    requiredRisks: ["windows", "windows_acl"],
  },
  {
    name: "comment admission",
    paths: ["tools/checks/no-comments.ts"],
    scope: "full",
    requiredRisks: ["windows", "comment_guard"],
  },
  {
    name: "empty diff",
    paths: [],
    scope: "full",
    requiredRisks: [],
  },
];
