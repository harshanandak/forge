import { test } from "bun:test";
import { checkMeshProof, type Factory } from "./mesh-proof-contract.ts";
export function meshContract(factory: Factory) {
  for (const role of ["worker", "hub"] as const)
    test(
      role +
        " adapter proves the local encrypted binding, role, public key and nonce",
      () => checkMeshProof(factory, role),
      5000,
    );
}
