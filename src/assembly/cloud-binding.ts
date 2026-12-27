import { type PrivateLocation } from "../adapters/fs/private-location.ts";
// Whether a project's authority is Forge cloud, from the committed binding and the project manifest.
// Read only: no binding or credential is written and no token is looked up. An unsafe binding, one
// that disagrees with the manifest, or a saved credential with no binding is refused.
import { ForgeFailure } from "../contract/failure.ts";
import { resolveIn } from "../adapters/fs/index.ts";
import {
  credentialStore,
  openCloudFiles,
  isDeviceOrigin,
  LOCAL_BINDING_PATH,
  readBindingSnapshot,
} from "./cloud-profile.ts";
import type { PrivateFiles } from "../ports/private-files.ts";
import { readProjectManifest } from "./project-manifest.ts";
import { projectAuthorityRoots } from "./providers.ts";

export type CloudBindingState =
  | { readonly kind: "unbound" }
  | {
      readonly kind: "bound";
      readonly identity: string;
      readonly origin: string;
      readonly project: string;
    };

const refuse = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });

function readAuthority(base: string) {
  try {
    resolveIn(base, ".forge/state.sqlite", "keep");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw refuse("INTERNAL", error.message);
  }
  const { binding, path } = readBindingSnapshot(base) ?? {};
  const manifest = readProjectManifest(base);
  if (binding !== undefined) {
    if (manifest === undefined)
      throw refuse(
        "CONTEXT_MISSING",
        `${path} binds this project but .forge/project.json is missing`,
      );
    if (binding.identity !== manifest.id)
      throw refuse(
        "INPUT_CONFLICT",
        `${path} belongs to a different project identity`,
      );
  }
  return { binding, path, manifest };
}

export function cloudBinding(
  root: string,
  home: PrivateLocation | undefined,
  native?: () => PrivateFiles,
  stateRoot?: string,
  onSharedRoot?: (root: string) => void,
): CloudBindingState {
  const { checkout, shared } = projectAuthorityRoots(root, stateRoot);
  const { binding, path, manifest } = readAuthority(shared);
  onSharedRoot?.(shared);
  if (checkout !== shared) {
    const local = readAuthority(checkout);
    const inherits =
      path === LOCAL_BINDING_PATH &&
      local.path !== path &&
      isDeviceOrigin(local.binding?.origin ?? "");
    const expected = inherits
      ? { ...binding, origin: local.binding?.origin }
      : binding;
    if (
      (local.manifest && local.manifest.id !== manifest?.id) ||
      (local.binding &&
        JSON.stringify(local.binding) !== JSON.stringify(expected))
    )
      throw refuse(
        "INPUT_CONFLICT",
        "Linked checkout authority disagrees with its shared checkout",
      );
  }
  if (binding !== undefined) {
    const { identity, origin, project } = binding;
    return { kind: "bound", identity, origin, project };
  }
  if (manifest === undefined || home === undefined || home === "")
    return { kind: "unbound" };
  const files = openCloudFiles(home, undefined, { native });
  const known = credentialStore(files).associations(manifest.id);
  if (known.length === 0) return { kind: "unbound" };
  const [only] = known;
  if (known.length === 1 && isDeviceOrigin(only!.origin))
    throw refuse(
      "INPUT_CONFLICT",
      `This device connected this project to ${only!.origin}, but this checkout has no ${LOCAL_BINDING_PATH}; run forge remote connect again`,
    );
  throw refuse(
    "INPUT_CONFLICT",
    `${known.length > 1 ? "Saved cloud credentials name different servers or projects" : "This project has a saved cloud credential but no .forge/cloud.json"}; run forge auth login again`,
  );
}
