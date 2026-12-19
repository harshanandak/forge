export interface BindingV1 {
  issuer: string;
  kid: string;
  origin: string;
  project: string;
  projectId: string;
  zoneId: string;
  assignmentGeneration: number;
  deviceId: string;
  principalId: string;
  credentialId: string;
  deviceKeyId: string;
  iat: number;
  exp: number;
}

export interface SignedBinding {
  binding: BindingV1;
  signature: Uint8Array<ArrayBuffer>;
}

export type IssuerKeys = ReadonlyMap<string, ReadonlyMap<string, CryptoKey>>;

const fields = [
  "issuer",
  "kid",
  "origin",
  "project",
  "projectId",
  "zoneId",
  "assignmentGeneration",
  "deviceId",
  "principalId",
  "credentialId",
  "deviceKeyId",
  "iat",
  "exp",
] as const satisfies readonly (keyof BindingV1)[];

export function canonicalBinding(binding: BindingV1): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([
      "forge.scope-binding.v1",
      ...fields.map((field) => binding[field]),
    ]),
  );
}

export function validBinding(binding: BindingV1): boolean {
  return (
    Object.keys(binding).length === fields.length &&
    fields.every((field) => {
      const value = binding[field];
      if (
        field === "assignmentGeneration" ||
        field === "iat" ||
        field === "exp"
      )
        return (
          typeof value === "number" && Number.isSafeInteger(value) && value >= 0
        );
      return typeof value === "string" && value.trim().length > 0;
    }) &&
    binding.exp > binding.iat
  );
}

export async function verifyBindingSignature(
  signed: SignedBinding,
  pins: IssuerKeys,
): Promise<BindingV1 | undefined> {
  try {
    const binding = { ...signed.binding };
    if (!validBinding(binding)) return undefined;
    const key = pins.get(binding.issuer)?.get(binding.kid);
    if (!key || key.algorithm.name !== "Ed25519") return undefined;
    return (await crypto.subtle.verify(
      "Ed25519",
      key,
      signed.signature,
      canonicalBinding(binding),
    ))
      ? binding
      : undefined;
  } catch {
    return undefined;
  }
}
