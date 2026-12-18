export const INPUT_STDIN_MAX_BYTES = 1_048_576;

export type BoundedStdin =
  { readonly kind: "ok"; readonly text: string } | { readonly kind: "limit" };

export async function readBoundedUtf8(
  input: AsyncIterable<Uint8Array | string>,
  maxBytes: number = INPUT_STDIN_MAX_BYTES,
): Promise<BoundedStdin> {
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  for await (const chunk of input) {
    const encoded = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    bytes += encoded.byteLength;
    if (bytes > maxBytes) return { kind: "limit" };
    text += decoder.decode(encoded, { stream: true });
  }
  text += decoder.decode();
  return { kind: "ok", text };
}

export function inputStdinIndex(argv: readonly string[]): number | undefined {
  let inputSeen = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--") return undefined;
    if (token === "--input" || token?.startsWith("--input=")) {
      if (inputSeen) return undefined;
      inputSeen = true;
      if (token === "--input" && argv[index + 1] === "-") return index + 1;
      if (token === "--input=-") return index;
    }
  }
  return undefined;
}

export type InputStdinSubstitution =
  | { readonly kind: "ok"; readonly argv: readonly string[] }
  | { readonly kind: "limit" };

export async function substituteInputStdin(
  argv: readonly string[],
  input: AsyncIterable<Uint8Array | string>,
  maxBytes: number = INPUT_STDIN_MAX_BYTES,
): Promise<InputStdinSubstitution> {
  const index = inputStdinIndex(argv);
  if (index === undefined) return { kind: "ok", argv };
  const read = await readBoundedUtf8(input, maxBytes);
  if (read.kind === "limit") return { kind: "limit" };
  const resolved = [...argv];
  resolved[index] =
    argv[index] === "--input=-" ? `--input=${read.text}` : read.text;
  return { kind: "ok", argv: resolved };
}

export function inputStdinLimitMessage(
  maxBytes: number = INPUT_STDIN_MAX_BYTES,
): string {
  return `CLI input stdin exceeds ${maxBytes} bytes.`;
}
