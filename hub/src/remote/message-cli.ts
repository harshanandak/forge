import { createReadStream } from "node:fs";
import { buffer } from "node:stream/consumers";
import { parseArgs } from "node:util";
import type { HubResult } from "../contract/core.ts";
import { SECRET_PATTERNS } from "../contract/errors.ts";
import { HOST_KEY_PREFIX, ID_PATTERN } from "../contract/ids.ts";
import { LIMITS } from "../contract/mcp.ts";
import type { AdminDeps } from "../contract/runtime.ts";
import { flags, usage } from "./admin.ts";
import { envelope, problem } from "./responses.ts";

const overlapTail = HOST_KEY_PREFIX.length + 43 - 1;

function redactor() {
  const secrets = SECRET_PATTERNS.map((pattern) => new RegExp(pattern, "g"));
  return (_key: string, input: unknown): unknown => {
    if (typeof input !== "string") return input;
    if (/-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/.test(input))
      return "[redacted]";
    let ends: Uint32Array | undefined;
    for (const pattern of secrets) {
      pattern.lastIndex = 0;
      let match = pattern.exec(input);
      while (match) {
        const start = match.index;
        const end = pattern.lastIndex;
        ends ??= new Uint32Array(input.length);
        ends[start] = Math.max(ends[start] ?? 0, end);
        pattern.lastIndex = Math.max(start + 1, end - overlapTail);
        match = pattern.exec(input);
      }
    }
    if (!ends) return input;

    const output: string[] = [];
    let offset = 0;
    for (let start = 0; start < ends.length; start++) {
      const end = ends[start];
      if (!end) continue;
      if (start >= offset)
        output.push(input.slice(offset, start), "[redacted]");
      offset = Math.max(offset, end);
    }
    output.push(input.slice(offset));
    return output.join("");
  };
}

async function readMessage(
  file: string | undefined,
  stdin: AdminDeps["readStdin"],
): Promise<string | undefined> {
  const value =
    file === undefined
      ? await stdin()
      : await buffer(createReadStream(file, { end: LIMITS.bodyBytes }));
  if (Buffer.byteLength(value) > LIMITS.bodyBytes) return undefined;
  const text =
    typeof value === "string"
      ? value.replace(/\r?\n$/, "")
      : value.toString("utf8");
  return text.trim() ? text : undefined;
}

const idFlags = [
  "person",
  "project",
  "session",
  "to",
  "target-session",
] as const;
type StringFlag = (typeof idFlags)[number] | "ack" | "limit" | "file";
type MessageFlags = Partial<Record<StringFlag, string>> & { stdin?: boolean };

export async function messages(
  command: "inbox" | "send",
  args: string[],
  deps: AdminDeps,
): Promise<number> {
  const output = (result: HubResult<unknown>) => {
    const body = envelope(`hub.cli-${command}`, result);
    process.stdout.write(JSON.stringify(body, redactor()) + "\n");
    return result.ok ? 0 : 1;
  };
  if (!deps.config.cli.enabled) return output(problem("BLOCK_DISABLED"));
  const common = flags("person", "project", "session", "config");
  const inbox = command === "inbox";
  const sendFlags = {
    ...flags("to", "target-session", "file"),
    stdin: { type: "boolean" as const },
  };
  const values: MessageFlags = inbox
    ? parseArgs({ args, options: { ...common, ...flags("ack", "limit") } })
        .values
    : parseArgs({ args, options: { ...common, ...sendFlags } }).values;
  const { person: id, project: projectId, session: sessionId } = values;
  if (!id || !projectId) return usage();
  const invalid = (name: string) =>
    output(problem("INPUT_INVALID", "/" + name));
  for (const flag of idFlags) {
    const value = values[flag];
    if (value !== undefined && !ID_PATTERN.test(value)) return invalid(flag);
  }
  const { core } = deps;
  if (inbox) {
    const { limit: raw, ack } = values;
    if (raw !== undefined && !/^-?\d+$/.test(raw)) return usage();
    const limit = raw === undefined ? undefined : Number(raw);
    if (limit !== undefined && (limit < 1 || limit > LIMITS.inboxMax))
      return invalid("limit");
    const ackItemIds = ack?.split(",");
    if (
      ackItemIds &&
      (ackItemIds.length > LIMITS.ackMax ||
        ackItemIds.some((id) => !ID_PATTERN.test(id)))
    )
      return invalid("ack");
    const person = core.person(id);
    if (!person) return output(problem("PERSON_UNKNOWN"));
    return output(
      core.cliInbox(person, {
        projectId,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(limit === undefined ? {} : { limit }),
        ...(ackItemIds ? { ackItemIds } : {}),
      }),
    );
  }
  const {
    to: toPersonId,
    file,
    stdin,
    "target-session": targetSessionId,
  } = values;
  if (!sessionId || !toPersonId || Boolean(stdin) === (file !== undefined))
    return usage();
  const person = core.person(id);
  if (!person) return output(problem("PERSON_UNKNOWN"));
  const text = await readMessage(file, deps.readStdin).catch(() => undefined);
  if (text === undefined) return invalid("text");
  return output(
    await core.cliSend(person, {
      projectId,
      sessionId,
      toPersonId,
      text,
      ...(targetSessionId === undefined ? {} : { targetSessionId }),
    }),
  );
}
