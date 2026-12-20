import { expect, test } from "bun:test";
import {
  MCP_GUIDE_MAX_BYTES,
  mcpGuide,
  type McpGuideSurface,
} from "../../src/contract/mcp-guide.ts";

const SURFACES: readonly {
  readonly name: string;
  readonly surface: McpGuideSurface;
  readonly expected: readonly string[];
  readonly forbidden: readonly string[];
}[] = [
  {
    name: "full local",
    surface: {
      orientTool: "issue_orient",
      contextOrientTemplate: "forge-context://orient/{issue}",
      routeTool: "route_get",
      keyedWrites: true,
      skills: true,
      hosted: false,
      multiProject: false,
    },
    expected: [
      "issue_orient {id}",
      "forge-context://orient/{issue}",
      "skills/list",
      "skill://",
      "route_get {role}",
      "Writes: when a tool input schema lists intent_id, pass a fresh one per logical write; after a timeout retry with the same intent_id and identical arguments; never reuse it for different arguments. Omit intent_id where the schema lacks it.",
      "error.code",
    ],
    forbidden: [
      "orient_and_claim",
      "list_projects",
      "setup.route",
      "setup_route",
    ],
  },
  {
    name: "readOnly local",
    surface: {
      orientTool: "issue_orient",
      contextOrientTemplate: "forge-context://orient/{issue}",
      keyedWrites: false,
      skills: true,
      hosted: false,
      multiProject: false,
    },
    expected: [
      "issue_orient {id}",
      "forge-context://orient/{issue}",
      "skills/list",
      "error.code",
    ],
    forbidden: [
      "intent_id",
      "route_get",
      "orient_and_claim",
      "list_projects",
      "setup.route",
      "setup_route",
    ],
  },
  {
    name: "prefixed local",
    surface: {
      orientTool: "forge_issue_orient",
      contextOrientTemplate: "forge-context://orient/{issue}",
      routeTool: "forge_route_get",
      keyedWrites: true,
      skills: false,
      hosted: false,
      multiProject: false,
    },
    expected: [
      "forge_issue_orient {id}",
      "forge_route_get {role}",
      "intent_id",
    ],
    forbidden: [
      "skills/list",
      "orient_and_claim",
      "list_projects",
      "setup.route",
      "setup_route",
    ],
  },
  {
    name: "hosted owner unified",
    surface: {
      orientTool: "issue_orient",
      orientAndClaimTool: "orient_and_claim",
      projectsTool: "list_projects",
      keyedWrites: true,
      skills: false,
      hosted: true,
      multiProject: true,
    },
    expected: [
      "issue_orient {id}",
      "orient_and_claim",
      "intent_id",
      "list_projects",
      "pass project on every call",
    ],
    forbidden: [
      "forge-context://orient/",
      "skills/list",
      "route_get",
      "setup.route",
      "setup_route",
    ],
  },
  {
    name: "hosted viewer read-only",
    surface: {
      orientTool: "issue_orient",
      projectsTool: "list_projects",
      keyedWrites: false,
      skills: false,
      hosted: true,
      multiProject: true,
    },
    expected: ["issue_orient {id}", "list_projects", "error.code"],
    forbidden: [
      "intent_id",
      "orient_and_claim",
      "route_get",
      "skills/list",
      "forge-context://orient/",
      "setup.route",
      "setup_route",
    ],
  },
  {
    name: "hosted pinned",
    surface: {
      orientTool: "issue_orient",
      orientAndClaimTool: "orient_and_claim",
      keyedWrites: true,
      skills: false,
      hosted: true,
      multiProject: false,
    },
    expected: ["issue_orient {id}", "orient_and_claim", "intent_id"],
    forbidden: [
      "list_projects",
      "pass project on every call",
      "skills/list",
      "route_get",
      "forge-context://orient/",
      "setup.route",
      "setup_route",
    ],
  },
  {
    name: "local with prompts served",
    surface: {
      orientTool: "issue_orient",
      keyedWrites: false,
      skills: false,
      promptFetch: "prompts/get orient {issue}",
      hosted: false,
      multiProject: false,
    },
    expected: ["Prompts: prompts/list, then prompts/get orient {issue}."],
    forbidden: ["skills/list"],
  },
  {
    name: "local without prompts served",
    surface: {
      orientTool: "issue_orient",
      keyedWrites: false,
      skills: false,
      hosted: false,
      multiProject: false,
    },
    expected: ["issue_orient {id}"],
    forbidden: ["Prompts:", "prompts/list"],
  },
];

for (const row of SURFACES) {
  test(`mcpGuide matches ${row.name} surface`, () => {
    const text = mcpGuide(row.surface);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      MCP_GUIDE_MAX_BYTES,
    );
    for (const token of row.expected) expect(text).toContain(token);
    for (const token of row.forbidden) expect(text).not.toContain(token);
  }, 5_000);
}

test("mcpGuide stays within byte limit for the largest surface", () => {
  const text = mcpGuide({
    orientTool: "forge_issue_orient",
    orientAndClaimTool: "forge_orient_and_claim",
    contextOrientTemplate: "forge-context://orient/{issue}",
    routeTool: "forge_route_get",
    projectsTool: "forge_list_projects",
    keyedWrites: true,
    skills: true,
    promptFetch: "prompts/get forge_orient {issue}",
    hosted: true,
    multiProject: true,
  });
  expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
    MCP_GUIDE_MAX_BYTES,
  );
  expect(text).not.toContain("setup.route");
  expect(text).not.toContain("setup_route");
}, 5_000);
