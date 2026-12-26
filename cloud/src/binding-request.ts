import { rememberUpgrade } from "./binding-socket.ts";
import { grantMcp, checkMcp, refusal as refuse } from "./binding-mcp.ts";
import {
  verifyBindingSignature,
  type BindingV1,
} from "../../src/contract/scope-binding.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  enrollment,
  loginStore,
  type LoginEnv,
  type LoginState,
} from "./auth/project-login.ts";
import { BindingChallenges } from "./binding-challenges.ts";
import { verifyBinding } from "./v3-binding.ts";
import { authorizeV3Token } from "./v3-tokens.ts";
import { readV3Root } from "./v3-store.ts";
import type { Seal } from "./v3-seal.ts";
import { bearer, tokenParts } from "./tokens.ts";

const challenges = new WeakMap<object, BindingChallenges>();
const protectedRoutes = new Set([
  "bindingchallenge",
  "bindingrpc",
  "command",
  "state",
  "mcp",
  "sync",
  "claim",
  "renew",
  "release",
  "holder",
  "status",
  "hold",
  "feedback-bucket",
  "devices",
  "revoke",
  "members",
  "invites",
]);
const headers = { "Cache-Control": "no-store" };
const raw = (x: string) =>
  Uint8Array.from(atob(x.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
const key = (bytes: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey("raw", bytes, "Ed25519", false, ["verify"]);
interface Context {
  owner: object;
  env: LoginEnv;
  projects: readonly string[];
  open: () => Promise<{ db: SqlDatabase; seal: Seal }>;
  member: (project: string, principal: string) => Promise<unknown>;
}
export async function bindingRequest(
  request: Request,
  context: Context,
): Promise<Response | undefined> {
  try {
    const { env, projects, owner } = context;
    const [, prefix, project, route] = new URL(request.url).pathname.split("/");
    if (prefix !== "p" || !project || !route || !protectedRoutes.has(route))
      return;
    const enabled = String(env.FORGE_BINDING_PROJECTS)
      .split(",")
      .map((name) => name.trim());
    if (
      !enabled.includes(project) &&
      !projects.some((p) => enabled.includes(p))
    )
      return;
    if (projects.length !== 1 || projects[0] !== project) return refuse();
    if (route === "mcp" || route === "feedback-bucket")
      return await checkMcp(owner, request);
    const presented = bearer(request);
    const encoded = request.headers.get("X-Forge-Binding");
    if (!presented || !encoded || encoded.length > 8192) return refuse();
    const envelope = JSON.parse(new TextDecoder().decode(raw(encoded))) as {
      binding: BindingV1;
      signature: number[];
      publicKey: string;
      nonce: string;
      proof: number[];
    };
    const binding = envelope.binding;
    const rpcOwner = "oauth-owner:" + binding.principalId;
    if (
      route === "bindingrpc" &&
      request.headers.get("X-Forge-Owner") !== rpcOwner
    )
      return refuse();
    const signed = { binding, signature: Uint8Array.from(envelope.signature) };
    const parts = await tokenParts(presented);
    if (parts.id !== binding.credentialId || binding.project !== project)
      return refuse();
    const { db, seal } = await context.open();
    const projectId = String(readV3Root(db, seal).incarnation);
    const scope = await enrollment(db, env, project, projectId);
    if (!scope) return refuse();
    const { kid, signingPublicKey, zoneId, assignmentGeneration } =
      scope.challengeScope;
    const origin = new URL(String(env.CLERK_REDIRECT_URI)).origin;
    if (!signingPublicKey) return refuse();
    const pins = new Map([
      [origin, new Map([[kid, await key(raw(signingPublicKey))]])],
    ]);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (
      !(await verifyBindingSignature(signed, pins)) ||
      binding.origin !== origin ||
      binding.projectId !== projectId ||
      binding.zoneId !== zoneId ||
      binding.assignmentGeneration !== assignmentGeneration ||
      nowSeconds < binding.iat ||
      nowSeconds >= binding.exp
    )
      return refuse();
    const device = raw(envelope.publicKey);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", device),
    );
    const deviceKeyId = Array.from(digest, (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    if (deviceKeyId !== binding.deviceKeyId) return refuse();
    const enrolled = {
      deviceId: binding.deviceId,
      deviceKeyId,
      key: await key(device),
    };
    const live = () => {
      const token = authorizeV3Token(db, seal, parts, Date.now());
      return (
        token.device === binding.deviceId &&
        token.approver === binding.principalId &&
        loginStore(db).conditionalUpdate(
          (state) =>
            (state as LoginState).highestGeneration === assignmentGeneration,
        )
      );
    };
    if (!live() || !(await context.member(project, binding.principalId)))
      return refuse();
    const store = challenges.get(owner) ?? new BindingChallenges();
    challenges.set(owner, store);
    if (route === "bindingchallenge") {
      if (request.method !== "POST" || !live()) return refuse();
      return Response.json({ nonce: store.issue(binding) }, { headers });
    }
    const result = await verifyBinding(signed, {
      pins,
      audience: { origin, project, projectId },
      zone: { zoneId, assignmentGeneration },
      nowSeconds,
      enrolled,
      proof: {
        nonce: envelope.nonce,
        signature: Uint8Array.from(envelope.proof),
      },
      nonces: {
        consumeOnce: async (nonce, value) => {
          if (
            (await enrollment(db, env, project, projectId))?.fence !==
              scope.fence ||
            !live() ||
            Date.now() >= binding.exp * 1000
          )
            return false;
          return store.consumeOnce(nonce, value);
        },
      },
    });
    if (!result.ok) return refuse();
    const current = async () =>
      Boolean(await context.member(project, binding.principalId)) &&
      (await enrollment(db, env, project, projectId))?.fence === scope.fence &&
      Date.now() < binding.exp * 1000 &&
      live();
    if (route === "bindingrpc") return grantMcp(owner, rpcOwner, current);
    if (route === "sync") rememberUpgrade(request, current);
    return undefined;
  } catch {
    return refuse();
  }
}
