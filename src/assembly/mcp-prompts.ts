import type { McpPrompt, McpPromptProvider } from "../ports/mcp-transport.ts";
import type { SkillResourceProvider } from "../ports/skill-resources.ts";

export interface OrientSource {
  readonly served: () => boolean;
  readonly run: (issue: string) => Promise<unknown>;
}

export interface McpPromptSources {
  readonly skills: SkillResourceProvider;
  readonly orient?: OrientSource;
}

interface TemplatePrompt {
  readonly name: string;
  readonly description: string;
  readonly text: string;
}

const ORIENT = "orient";
const ORIENT_ARGUMENT = "issue";
const ORIENT_PROMPT: McpPrompt = {
  name: ORIENT,
  description:
    "Orient on a Forge item: status, claim, links and linked context docs.",
  arguments: [
    {
      name: ORIENT_ARGUMENT,
      description: "Forge item id, such as forge-2980.",
      required: true,
    },
  ],
};

function packOf(result: unknown): string {
  if (
    typeof result !== "object" ||
    result === null ||
    !("pack" in result) ||
    typeof result.pack !== "string"
  )
    throw new Error("Invalid orient result.");
  return result.pack;
}

async function templatePrompts(
  skills: SkillResourceProvider,
): Promise<readonly TemplatePrompt[]> {
  const files = await skills.catalog();
  const manifests = await skills.manifests();
  const prompts: TemplatePrompt[] = [];
  for (const [uri, file] of files) {
    if (
      file.template !== true ||
      file.path !== `${file.noun}/SKILL.md` ||
      file.noun === ORIENT
    )
      continue;
    const description = manifests.get(uri)?.frontmatter.description;
    prompts.push({
      name: file.noun,
      description: typeof description === "string" ? description : file.noun,
      text: new TextDecoder().decode(file.bytes),
    });
  }
  return prompts;
}

export async function createMcpPrompts(
  sources: McpPromptSources,
): Promise<McpPromptProvider> {
  const templates = await templatePrompts(sources.skills).catch(
    (): readonly TemplatePrompt[] => [],
  );
  const templatePromptList: readonly McpPrompt[] = templates.map(
    ({ name, description }) => ({ name, description, arguments: [] }),
  );
  const texts = new Map(templates.map(({ name, text }) => [name, text]));
  const orient = sources.orient;
  return {
    list: () => [
      ...(orient?.served() === true ? [ORIENT_PROMPT] : []),
      ...templatePromptList,
    ],
    async get(name, args) {
      if (name === ORIENT && orient?.served() === true) {
        const issue = args[ORIENT_ARGUMENT];
        if (issue === undefined) throw new Error("Missing issue argument.");
        const text = packOf(await orient.run(issue));
        return [{ role: "user", content: { type: "text", text } }];
      }
      const text = texts.get(name);
      if (text === undefined) throw new Error("Unknown prompt.");
      return [{ role: "user", content: { type: "text", text } }];
    },
  };
}
