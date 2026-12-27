import { expect } from "bun:test";
import { ownerKeys } from "../../src/assembly/owner-key.ts";
import { signPending } from "../../src/assembly/owner-sign.ts";
import { LocalState } from "../../src/assembly/state.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
export function requireSignature(deviceRoot: string, projectRoot: string) {
  const keys = ownerKeys(deviceRoot, 1024);
  const pass = Buffer.from("temporary enforcement test");
  keys.init(pass, pass);
  keys.enforce(true, pass);
  return async (refusal: ResultEnvelope) => {
    expect(refusal).toHaveProperty("error.code", "APPROVAL_REQUIRED");
    const {
      request: { id: request },
    } = refusal.result as { request: { id: string } };
    const store = LocalState.deviceTrust(deviceRoot);
    try {
      const state = (await store.open(true))!.client("forge/core-approvals", {
        kind: "human",
        id: "local-cli",
      });
      await signPending({
        state,
        keys,
        deviceRoot,
        projectRoot,
        request,
        prompt: (_text, run) => Promise.resolve(run(pass)),
      });
      return { request };
    } finally {
      await store.close();
    }
  };
}
