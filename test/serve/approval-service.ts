import {
  canonicalStartGrant,
  encodeStartGrant,
  type HomeStart,
} from "../../src/contract/home-start.ts";
import type { CloudFetch } from "../../src/ports/cloud-http.ts";
export async function service(
  mode: string,
  controller: AbortController,
  check: () => void,
  observe: (action: HomeStart) => void = () => {},
) {
  const origin = "https://example.org",
    project = "sample";
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const signingPublicKey = (
    await crypto.subtle.exportKey("jwk", pair.publicKey)
  ).x!;

  let action: HomeStart;
  let requests = 0;
  const fetch: CloudFetch = async (url, init) => {
    requests++;
    check();
    if (url.endsWith("loginstart")) {
      const body = JSON.parse(init.body!) as {
        device: string;
        homeStart: HomeStart;
      };
      action = body.homeStart;
      observe(action);
      return Response.json({
        ok: true,
        purpose: "forge/home-start/1",
        device_code: "a".repeat(43),
        user_code: "BCDF-GHJK",
        interval: 1,
        expires_in: mode === "late" ? 2 : 60,
        verification_uri: "/device",
        project,
        device: body.device,
        scope: { signingPublicKey },
      });
    }
    if (mode === "pending")
      return Response.json({ ok: false, error: "authorization_pending" });
    if (mode === "cancel") controller.abort();
    if (mode === "offline") throw Error("offline");
    if (mode === "denied" || mode === "expired")
      return Response.json({
        ok: false,
        error: mode === "denied" ? "access_denied" : "expired_token",
      });
    const grant = {
      ...action,
      origin,
      serviceProject: project,
      ownerPrincipalId: "owner",
      ...(mode === "wrong" ? { argsHash: "0".repeat(64) } : {}),
      issuedAt: 1000,
      expiresAt: 61000,
    };
    return Response.json({
      ok: true,
      format: "forge/home-start-grant/1",
      grant: encodeStartGrant(
        grant,
        new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            pair.privateKey,
            canonicalStartGrant(grant),
          ),
        ),
      ),
    });
  };
  return { signingPublicKey, fetch, requests: () => requests };
}
