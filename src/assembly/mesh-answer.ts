import { encodeRefusal } from "../contract/mesh-status.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";

const start = /^([a-z][a-z.-]{0,39}\/)[1-9]\d{0,3}(?= )/;
export function answerByStart(
  answerers: Readonly<Record<string, MeshAnswer["handle"]>>,
): MeshAnswer["handle"] {
  const known = new Map(Object.entries(answerers));
  return (request, peer, connection) => {
    const head = Buffer.from(request.subarray(0, 48)).toString("latin1");
    const [name, kind] = start.exec(head) ?? [];
    if (!name || !kind) return encodeRefusal("invalid_request");
    const answer = known.get(name);
    if (answer) return answer(request, peer, connection);
    const versions = [...known.keys()].some((key) => key.startsWith(kind));
    return encodeRefusal(versions ? "unknown_version" : "unknown_kind");
  };
}
