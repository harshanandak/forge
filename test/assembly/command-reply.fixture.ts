import type { ResultEnvelope } from "../../src/generated/types.ts";
import type { CapturedProcess } from "../spawn-capture.ts";

export function scrubOutput(text: string, dir: string): string {
  return text
    .slice(-4000)
    .replaceAll(dir, "[dir]")
    .replace(/fct_[0-9a-f]+\.[A-Za-z0-9_-]+/g, "[redacted-token]")
    .slice(-1500);
}

export function commandReply(
  args: string[],
  out: CapturedProcess,
  elapsedMs?: number,
): ResultEnvelope {
  const timing =
    elapsedMs === undefined
      ? ""
      : ` elapsedMs=${elapsedMs}ms stdoutBytes=${out.stdout.length}`;
  const detail = () =>
    `${args.slice(0, 2).join(" ")} status=${out.status} signal=${out.signal}${timing} stderr=${out.stderr}`;
  if (out.error || out.status === null || out.signal !== null)
    throw new Error(detail(), { cause: out.error });
  let reply: ResultEnvelope;
  try {
    reply = JSON.parse(out.stdout) as ResultEnvelope;
  } catch {
    throw new Error(`${detail()} returned no valid envelope`);
  }
  if ((out.status === 0) !== reply.ok)
    throw new Error(`${detail()} disagrees with ok=${reply.ok}`);
  return reply;
}
