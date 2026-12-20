import type { ContextResourceProvider } from "../ports/context-resources.ts";
import type {
  McpPrompt,
  McpPromptMessage,
  McpPromptProvider,
} from "../ports/mcp-transport.ts";
import type { SkillResourceProvider } from "../ports/skill-resources.ts";

export interface McpPromptSources {
  readonly skills: SkillResourceProvider;
  readonly contextDocs: ContextResourceProvider;
  readonly orient: (issue: string) => Promise<unknown>;
}

interface TemplatePrompt {
  readonly name: string;
  readonly description: string;
  readonly text: string;
}

const ORIENT = "orient";
const ORIENT_ARGUMENT = "issue";
const ORIENT_CONTEXT_PREFIX = "forge-context://orient/";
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
    throw new Error("Invalid issue.orient result.");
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

async function orientMessages(
  sources: McpPromptSources,
  issue: string,
): Promise<readonly McpPromptMessage[]> {
  const messages: McpPromptMessage[] = [
    {
      role: "user",
      content: {
        type: "text",
        text: packOf(await sources.orient(issue)),
      },
    },
  ];
  if ((await sources.contextDocs.list()).length > 0) {
    const uri = `${ORIENT_CONTEXT_PREFIX}${issue}`;
    const text = await sources.contextDocs.read(uri);
    if (text !== undefined)
      messages.push({
        role: "user",
        content: {
          type: "resource",
          resource: { uri, mimeType: "text/markdown", text },
        },
      });
  }
  return messages;
}

export async function createMcpPrompts(
  sources: McpPromptSources,
): Promise<McpPromptProvider> {
  const templates = await templatePrompts(sources.skills).catch(
    (): readonly TemplatePrompt[] => [],
  );
  const prompts: readonly McpPrompt[] = [
    ORIENT_PROMPT,
    ...templates.map(({ name, description }) => ({
      name,
      description,
      arguments: [],
    })),
  ];
  const texts = new Map(templates.map(({ name, text }) => [name, text]));
  return {
    list: () => prompts,
    async get(name, args) {
      if (name === ORIENT) {
        const issue = args[ORIENT_ARGUMENT];
        if (issue === undefined) throw new Error("Missing issue argument.");
        return orientMessages(sources, issue);
      }
      const text = texts.get(name);
      if (text === undefined) throw new Error("Unknown prompt.");
      return [{ role: "user", content: { type: "text", text } }];
    },
  };
}
