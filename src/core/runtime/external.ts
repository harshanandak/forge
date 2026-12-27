import { Buffer } from "node:buffer";
import { escapeDisplayText } from "../../contract/display-text.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { redactDiagnosticPaths } from "../../contract/rooted-paths.ts";
import { jsonEqual } from "../../contract/schema.ts";
import { parseUntrustedJson } from "../../contract/untrusted.ts";
import type { ExternalProgramHost } from "../../ports/external-program.ts";
import type { ProcessInput, ProcessResult } from "../../ports/process.ts";
import { version } from "../../version.ts";
import { codeFile, type CapturedBlock } from "../catalog/index.ts";
import type { classify } from "../classify/index.ts";
import { digest, refuse } from "../trust/index.ts";
import type { RunIsolation, RunIsolationPort, RuntimeLimits } from "./index.ts";

type Fields = Readonly<Record<string, unknown>>;

const MCP_VERSIONS = "2025-11-25 2025-06-18 2025-03-26 2024-11-05".split(" ");
const EXIT_GRACE_MS = 2000;
const UNTRUSTED_LIMIT = 400;
const CHECKED_LIMIT = 16_384;

const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {};

type Classify = typeof classify;
const quoted =
  (check: Classify) =>
  (text: string): string => {
    const masked = check(text.slice(0, CHECKED_LIMIT)).rendered;
    return escapeDisplayText(
      redactDiagnosticPaths(masked.slice(0, UNTRUSTED_LIMIT)),
      "fragment",
    );
  };

const refusal = (code: string) => (message: string) =>
  refuse(code, `The program ${message}`);
const invalid = refusal("OUTPUT_INVALID");
const incompatible = refusal("INTERFACE_INCOMPATIBLE");
const failed = refusal("BLOCK_EXECUTION_FAILED");

function sameSchema(advertised: unknown, approved: unknown): boolean {
  const $schema = undefined;
  return jsonEqual(
    JSON.parse(JSON.stringify({ ...fields(advertised), $schema })),
    JSON.parse(JSON.stringify({ ...fields(approved), $schema })),
  );
}

function selectEnvironment(
  names: readonly string[],
  host: ExternalProgramHost,
  check: Classify,
): Record<string, string> {
  const selected: [string, string][] = [];
  for (const name of names) {
    const value = host.variable(name);
    const variable = `The environment variable ${name}`;
    if (typeof value !== "string")
      refuse("UNAVAILABLE", `${variable} is not set`);
    if (check(`${name}=${value}`).hasNonPiiFinding)
      refuse("UNAVAILABLE", `${variable} looks like a credential`);
    selected.push([name, value]);
  }
  return { ...host.systemEnvironment, ...Object.fromEntries(selected) };
}

function conversation(
  block: CapturedBlock,
  operation: string,
  { parse, maxOutputBytes }: RuntimeLimits,
  input: unknown,
  untrusted: (text: string) => string,
  answered: () => void,
) {
  const tool = block.manifest.external!.tools[operation]!;
  const declared = block.manifest.operations[operation]!;
  const bounds = { ...parse, maxBytes: maxOutputBytes };
  let stdin: ProcessInput;
  let lastId = 0;
  let reply: ((result: Fields) => void) | undefined;
  let received = 0;
  let partial = Buffer.alloc(0);
  let stderr = "";
  let answer: { readonly value: unknown } | undefined;

  const send = (message: Fields): void =>
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const ask = (method: string, params: Fields, then: typeof reply): void => {
    reply = then;
    send({ id: ++lastId, method, params });
  };
  const call = (): void =>
    ask("tools/call", { name: tool, arguments: input }, (result) => {
      const { content, structuredContent, isError } = result;
      if (isError === true)
        failed(`reported: ${untrusted(JSON.stringify(content ?? null))}`);
      answer = { value: structuredContent ?? { content } };
      stdin.end();
      answered();
    });
  const find = (params: Fields): void =>
    ask("tools/list", params, ({ tools, nextCursor }) => {
      const found = (Array.isArray(tools) ? tools : [])
        .map(fields)
        .find(({ name }) => name === tool);
      if (found === undefined && typeof nextCursor === "string" && nextCursor)
        return find({ cursor: nextCursor });
      if (found === undefined)
        return incompatible(`does not offer the tool "${tool}"`);
      const { inputSchema, outputSchema } = found;
      if (
        !sameSchema(inputSchema, block.schema(declared.input)) ||
        (outputSchema !== undefined &&
          !sameSchema(outputSchema, block.schema(declared.output)))
      )
        incompatible(`offers "${tool}" with a schema that was not approved`);
      call();
    });
  const receive = (line: Uint8Array): void => {
    const parsed = parseUntrustedJson(line, bounds);
    if (!parsed.ok)
      return invalid("wrote a line to stdout that is not a valid JSON message");
    const { method, id, error, result } = fields(parsed.value);
    if (typeof method === "string")
      invalid(
        id === undefined
          ? `sent an extra message, "${untrusted(method)}"`
          : `asked Forge for "${untrusted(method)}"; Forge answers no requests from a program`,
      );
    const then = reply;
    reply = undefined;
    if (then === undefined || id !== lastId)
      return invalid("sent an extra message that answers no request");
    if (error !== undefined)
      failed(`refused a request: ${untrusted(JSON.stringify(error))}`);
    then(fields(result));
  };
  return {
    stderr: () => stderr,
    start(opened: ProcessInput): void {
      stdin = opened;
      const clientInfo = { name: "forge", version };
      const [protocolVersion] = MCP_VERSIONS;
      const hello = { protocolVersion, capabilities: {}, clientInfo };
      ask("initialize", hello, (result) => {
        if (!MCP_VERSIONS.includes(String(result.protocolVersion)))
          incompatible("speaks no MCP version that Forge knows");
        send({ method: "notifications/initialized" });
        find({});
      });
    },
    push(stream: "stdout" | "stderr", chunk: Uint8Array): void {
      if (stream === "stderr") {
        if (stderr.length < CHECKED_LIMIT)
          stderr += Buffer.from(chunk).toString("utf8");
        return;
      }
      received += chunk.byteLength;
      if (received > maxOutputBytes)
        refuse(
          "LIMIT_EXCEEDED",
          `The program's output exceeds maxOutputBytes ${maxOutputBytes}`,
        );
      partial = Buffer.concat([partial, chunk]);
      for (let end; (end = partial.indexOf(10)) >= 0;) {
        const line = partial.subarray(0, end);
        partial = partial.subarray(end + 1);
        receive(line);
      }
    },
    finish({ exitCode, supervision }: ProcessResult): unknown {
      if (answer === undefined)
        return failed(`ended without an answer, exit code ${exitCode}`);
      if (partial.length > 0) invalid("sent an extra message after its answer");
      if (supervision?.leftBehind === true)
        failed("left other processes running, so they were stopped");
      if (exitCode !== 0)
        failed(`answered, then ended with exit code ${exitCode}`);
      return answer.value;
    },
  };
}

export function externalProgram(
  block: CapturedBlock,
  operation: string,
  limits: RuntimeLimits,
  host: ExternalProgramHost,
): RunIsolationPort {
  const { args = [], env: names = [] } = block.manifest.external!;
  const code = block.text(codeFile(block.manifest));
  const { node } = host;

  return {
    async open() {
      if (node === undefined)
        return refuse("UNAVAILABLE", "No Node executable was found");
      const { classify: check } = await import("../classify/index.ts");
      const untrusted = quoted(check);
      const env = selectEnvironment(names, host, check);
      const copied = host.copy(codeFile(block.manifest), code);
      const { directory: cwd, path, text } = copied.value;
      let running: Promise<string> | undefined;
      const close = async (): Promise<void> => {
        await running?.catch(() => undefined);
        await copied.close();
      };
      if (digest(text) !== digest(code)) {
        await close();
        refuse("INPUT_CONFLICT", "The program's copy is not the approved one");
      }
      const converse = async (input: unknown, timeoutMs: number) => {
        const late = new AbortController();
        let exitTimer: ReturnType<typeof setTimeout> | undefined;
        const talk = conversation(
          block,
          operation,
          limits,
          input,
          untrusted,
          () => {
            exitTimer = setTimeout(() => late.abort(), EXIT_GRACE_MS);
          },
        );
        try {
          const result = await host.process.run(
            { kind: "resolved", path: node },
            [path, ...args],
            {
              cwd,
              env,
              timeoutMs,
              maxOutputBytes: 0,
              sensitive: true,
              signal: late.signal,
              observer: talk,
              converse: (opened) => talk.start(opened),
            },
          );
          if (late.signal.aborted && result.exitCode === null)
            failed("kept running after its input closed, so it was stopped");
          return talk.finish(result);
        } catch (error) {
          if (!(error instanceof ForgeFailure) || !talk.stderr()) throw error;
          const observed = { stderr: untrusted(talk.stderr()) };
          throw new ForgeFailure({ ...error.error, observed });
        } finally {
          clearTimeout(exitTimer);
        }
      };
      const run: RunIsolation["run"] = (options) => {
        const { input } = options.args as { input: unknown };
        running = converse(input, options.timeoutMs)
          .then(options.encode)
          .finally(options.settled);
        return running;
      };
      const handle = { ownership: "owned" as const, value: { run }, close };
      return { ok: true, handle };
    },
  };
}
