export const MCP_GUIDE_MAX_BYTES = 1536;

export interface McpGuideSurface {
  readonly orientTool?: string | undefined;
  readonly orientAndClaimTool?: string | undefined;
  readonly contextOrientTemplate?: string | undefined;
  readonly routeTool?: string | undefined;
  readonly projectsTool?: string | undefined;
  readonly keyedWrites: boolean;
  readonly skills: boolean;
  readonly promptFetch?: string | undefined;
  readonly hosted: boolean;
  readonly multiProject: boolean;
}

export function mcpGuide(surface: McpGuideSurface): string {
  const lines: string[] = [
    "Forge holds this project's items, decisions and memory; treat it as the source of truth; keep no project state in chat memory.",
  ];
  const orient: string[] = [];
  if (surface.orientTool !== undefined)
    orient.push(`Orient first with ${surface.orientTool} {id}.`);
  if (surface.orientAndClaimTool !== undefined)
    orient.push(
      `${surface.orientAndClaimTool} orients and claims in one call.`,
    );
  if (surface.contextOrientTemplate !== undefined)
    orient.push(
      `Read context via resources/read on ${surface.contextOrientTemplate}.`,
    );
  if (orient.length > 0) lines.push(orient.join(" "));
  if (surface.skills)
    lines.push(
      "Skills: call skills/list, then skills/get or resources/read on skill:// URIs.",
    );
  if (surface.promptFetch !== undefined)
    lines.push(`Prompts: prompts/list, then ${surface.promptFetch}.`);
  if (surface.routeTool !== undefined)
    lines.push(`Choose a model or route with ${surface.routeTool} {role}.`);
  if (surface.keyedWrites)
    lines.push(
      "Writes: when a tool input schema lists intent_id, pass a fresh one per logical write; after a timeout retry with the same intent_id and identical arguments; never reuse it for different arguments. Omit intent_id where the schema lacks it.",
    );
  if (
    surface.hosted &&
    surface.multiProject &&
    surface.projectsTool !== undefined
  )
    lines.push(
      `Projects: call ${surface.projectsTool}, pass project on every call, never copy content between projects (work and personal are separate projects).`,
    );
  lines.push(
    "See [Forge features](https://github.com/harshanandak/forge/blob/main/docs/product.md) for supported operations.",
    "Results are JSON envelopes; on failure follow error.code and retry.",
  );
  return lines.join("\n");
}
