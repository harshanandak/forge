import { homedir } from "node:os";
import { yamlConfigCodec } from "../../adapters/config-yaml/index.ts";
import { errorCode } from "../../adapters/fs/durable-io.ts";
import { readNamedFiles } from "../../adapters/fs/named-files.ts";
import { nodeProjectFiles } from "../../adapters/fs/project-files.ts";
import { compileBundle } from "../../blocks/agent-config/index.ts";
import {
  BLOCK_END,
  BLOCK_START,
  renderInstructions,
  type RenderedFile,
} from "../../blocks/agent-config/instructions.ts";
import { renderMcp } from "../../blocks/agent-config/mcp.ts";
import type { ConfigProblem } from "../../blocks/agent-config/secrets.ts";
import { PIN_PATH } from "../../blocks/agent-config/source.ts";
import { bindContext } from "../../contract/context.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { validateWithSchema } from "../../contract/schema.ts";
import { refuse } from "../../core/trust/index.ts";
import type { ForegroundHandler } from "../first-party.ts";

const CONFIGURATION = {
  folders: [
    "hooks",
    "instructions",
    "mcp",
    "routing",
    "secrets",
    "skills",
    "workflows",
  ],
  files: ["agent-config.yaml", PIN_PATH],
};
const INSTALLED_BYTES = 1_048_576;
const SHOWN_PROBLEMS = 50;

function invalid(problems: readonly ConfigProblem[]): never {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    message: `Problems found in the agent configuration: ${problems.length}.`,
    observed: { problems: problems.slice(0, SHOWN_PROBLEMS) },
    retry: "never",
  });
}

function installedState({ path, owns, content }: RenderedFile): string {
  let text: string;
  try {
    const bytes = nodeProjectFiles(homedir()).read(path, INSTALLED_BYTES);
    text = new TextDecoder().decode(bytes);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "missing" : "unreadable";
  }
  if (owns === "file") return text === content ? "same" : "different";
  const from = text.indexOf(BLOCK_START);
  if (from < 0) return "missing";
  const to = text.indexOf(BLOCK_END, from) + BLOCK_END.length;
  return text.slice(from, to) === content.trimEnd() ? "same" : "different";
}

function check(root: string): object {
  const compiled = compileBundle(
    readNamedFiles(root, CONFIGURATION),
    yamlConfigCodec,
  );
  if (!compiled.ok) return invalid(compiled.problems);
  const { bundle } = compiled;
  const instructions = renderInstructions(bundle);
  const mcp = renderMcp(bundle);
  if (!instructions.ok || !mcp.ok)
    return invalid(
      [instructions, mcp].flatMap((each) => (each.ok ? [] : each.problems)),
    );
  return {
    profile: bundle.manifest.profile.name,
    digest: bundle.bundleDigest,
    files: instructions.files.map((file) => ({
      agent: file.harness,
      path: file.path,
      owns: file.owns,
      state: installedState(file),
    })),
    servers: mcp.rendered.map(({ harness, path, servers }) => ({
      agent: harness,
      path,
      names: Object.keys(servers),
    })),
    skills: bundle.skills.map(({ name }) => name),
    variables: mcp.variables,
    unsupported: mcp.unsupported,
  };
}

const handler =
  (execute: (root: string) => object): ForegroundHandler =>
  ({ op, input, context }, target, { root }, signal) => {
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (validateWithSchema(target.inputSchema, input, "redacted").length)
      refuse("INPUT_INVALID", "Invalid agent-config arguments.");
    signal?.throwIfAborted();
    const result = execute(root);
    return Promise.resolve({
      ok: true,
      op,
      status: "OK",
      result,
      warnings: [],
    });
  };

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  ["setup.check", handler(check)],
]);
