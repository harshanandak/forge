export const b64url = (value: string | Uint8Array): string =>
  Buffer.from(value).toString("base64url");

export async function rsaFixture() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const spki = new Uint8Array(
    await crypto.subtle.exportKey("spki", pair.publicKey),
  );
  const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki)
    .toString("base64")
    .replace(/(.{64})/g, "$1\n")}\n-----END PUBLIC KEY-----`;
  const sign = async (
    claims: Record<string, unknown>,
    typ = "at+jwt",
  ): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ, kid: "local" }));
    const payload = b64url(
      JSON.stringify({
        iss: "https://clerk.example.com",
        sub: "user_test",
        iat: now - 60,
        nbf: now - 60,
        exp: now + 3600,
        ...claims,
      }),
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${b64url(new Uint8Array(signature))}`;
  };
  return { pem, sign };
}
