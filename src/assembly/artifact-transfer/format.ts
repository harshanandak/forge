export const MESSAGE_BYTES = 1_048_576;
export const ARTIFACT_BYTES = 16_777_216;
export const ANSWER_MS = 20_000;
export const PIECE_MS: number = ANSWER_MS + 10_000;
const HEADER_BYTES = 1024;
export const PIECE_BYTES: number = MESSAGE_BYTES - HEADER_BYTES;

export const REFUSALS = {
  "not-offered": "does not offer this artifact to this device.",
  unusable: "no longer has an undamaged copy of this artifact.",
  "too-large": "holds more bytes than one download may carry.",
  busy: "is answering too many downloads. Try again in a minute.",
} as const;
export type Refusal = keyof typeof REFUSALS;

export const FORMAT = "forge-artifact/1";
const DIGEST = "sha256:[0-9a-f]{64}";
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const REQUEST = new RegExp(
  `^${FORMAT} ([a-z0-9~./-]{1,132}) (${UUID}) (${DIGEST}) (0|[1-9]\\d{0,7})$`,
);
const REPLY = new RegExp(
  `^${FORMAT} (?:refused (${Object.keys(REFUSALS).join("|")})|(${DIGEST}) (0|[1-9]\\d{0,14}))$`,
);

export interface ArtifactRequest {
  readonly namespace: string;
  readonly project: string;
  readonly digest: string;
}

export function writeRequest(asked: ArtifactRequest, position: number): Buffer {
  const { namespace, project, digest } = asked;
  return Buffer.from(`${FORMAT} ${namespace} ${project} ${digest} ${position}`);
}

export function readRequest(
  bytes: Uint8Array,
): { readonly asked: ArtifactRequest; readonly position: number } | undefined {
  const match = REQUEST.exec(Buffer.from(bytes).toString());
  if (!match) return undefined;
  const [, namespace = "", project = "", digest = "", position] = match;
  return { asked: { namespace, project, digest }, position: Number(position) };
}

export const isArtifactRequest = (bytes: Uint8Array): boolean =>
  Buffer.from(bytes.subarray(0, FORMAT.length + 1)).toString() === `${FORMAT} `;

const reply = (line: string, piece: Uint8Array) =>
  Buffer.concat([Buffer.from(`${FORMAT} ${line}\n`), piece]);

export const writeRefusal = (refused: Refusal): Buffer =>
  reply(`refused ${refused}`, Buffer.alloc(0));

export function writePiece(
  digest: string,
  body: Uint8Array,
  position: number,
): Buffer {
  const piece = body.subarray(position, position + PIECE_BYTES);
  return reply(`${digest} ${body.length}`, piece);
}

export function readReply(bytes: Uint8Array):
  | { readonly refused: Refusal }
  | {
      readonly refused?: never;
      readonly digest: string;
      readonly size: number;
      readonly piece: Uint8Array;
    }
  | undefined {
  if (bytes.length > MESSAGE_BYTES) return undefined;
  const end = bytes.subarray(0, HEADER_BYTES).indexOf(10);
  if (end < 0) return undefined;
  const match = REPLY.exec(Buffer.from(bytes.subarray(0, end)).toString());
  if (!match) return undefined;
  const [, refused, digest = "", size] = match;
  if (refused) return { refused: refused as Refusal };
  return { digest, size: Number(size), piece: bytes.subarray(end + 1) };
}
