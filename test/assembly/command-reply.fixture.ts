import type { ResultEnvelope } from "../../src/generated/types.ts";
import type { CapturedProcess } from "../spawn-capture.ts";

export function commandReply(
  args: string[],
  out: CapturedProcess,
): ResultEnvelope {
  const detail = () =>
    `${args.slice(0, 2).join(" ")} status=${out.status} signal=${out.signal} stderr=${out.stderr}`;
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
