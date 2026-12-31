import { remoteAdmin } from "./remote-admin.ts";
import { privateLocation } from "../adapters/fs/private-location.ts";
import {
  attendedSession,
  codeConfirmation,
  type TerminalSession,
} from "./approval.ts";
import {
  checkStartPin,
  deviceKeys,
  isChangingTunnelHost,
  PERSON_REQUIRED,
  verifyLogin,
  type PinCheckResult,
} from "./login-enrollment.ts";
// `forge auth login`: the device flow against one Forge cloud project, then a private credential.
//
// The CLI starts a challenge, prints the verification address and the user code on stderr, and polls
// until the owner approves it in a browser. Nothing is held while waiting: the credential file is
// locked only to merge one verified entry, and the project binding is written last, after the
// credential has read back. Nothing here sends a bearer token, and nothing routes any other command
// to the cloud. The forge/cloud block declares the operation; this is the service it calls.
import { nodeConfigFiles } from "../adapters/fs/index.ts";
import { openAuthorityLock } from "../adapters/store-sqlite/authority-lock.ts";
import {
  nodeDeviceIdentity,
  type DeviceFileChecks,
} from "../adapters/fs/device-identity.ts";
import {
  createCloudHttp,
  validateOrigin,
  validateProject,
} from "../adapters/http/index.ts";
import type { CloudFetch, LoginChallenge } from "../ports/cloud-http.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { isLoginSession } from "../contract/login-session.ts";
import { storageRefusal } from "../adapters/http/storage-refusal.ts";
import { requireLoginSchema, requireLaneState } from "../registration.ts";
import { validateWithSchema } from "../contract/schema.ts";
import type { DesktopLauncher, ProcessPort } from "../ports/process.ts";
import type { ProcessHandoffPort } from "../ports/process-handoff.ts";
import type { ForgeHandleStore } from "../ports/secret-provider.ts";
import type { Unavailable } from "../generated/types.ts";
import { remoteHold } from "./remote-hold.ts";
import {
  connectionRoot,
  createRemote,
  keepAddressPrivate,
  readSecretFile,
  reportSharedBinding,
  type ProcessIdentity,
} from "./remote-connect.ts";
import type {
  CloudLogin,
  CloudLoginResult,
  CloudLogoutResult,
} from "../ports/cloud-login.ts";
import {
  bindingFor,
  checkBindingBytes,
  openCloudFiles,
  parseDeviceCredential,
  parseFanoutCredential,
  readRemovableBinding,
  removeBinding,
  resolveTarget,
  writeBinding,
  type CloudBinding,
  type CredentialStore,
} from "./cloud-profile.ts";
import { recordCheckout } from "./connected-checkouts.ts";
import { cloudCredentialStoreFor } from "./cloud-credential-store.ts";
import { sessionIdentity } from "./identity.ts";
import { readProjectManifest } from "./project-manifest.ts";
import { wireDeviceId } from "./wire-device.ts";

export { wireDeviceId };

export const CLOUD_LOGIN_OP = "cloud.login";
export const CLOUD_LOGOUT_OP = "cloud.logout";

export interface CloudLoginDeps {
  /** The checkout root that holds .forge/project.json. */
  readonly root: string;
  /** The home folder whose .forge/cloud holds the credential file. */
  readonly home: string | undefined;
  /** Where the persistent device id lives. */
  readonly deviceRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: CloudFetch;
  readonly terminal?: NonNullable<TerminalSession["terminal"]>;
  readonly readCode?: (
    ask: string,
    code: string,
    deadline: number,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  readonly browser?: DesktopLauncher;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  /** Sleep that rejects when the signal aborts. */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Ends the wait: the invocation's own cancellation and deadline. */
  readonly signal: AbortSignal;
  /** Progress lines; the default writes to stderr. */
  readonly progress?: (line: string) => void;
  /** Private-file checks for the credential folder; the host default is used when left out. */
  readonly security?: DeviceFileChecks;
  readonly process?: ProcessPort;
  readonly handles?: ForgeHandleStore | Unavailable;
  readonly handoff?: ProcessHandoffPort;
  readonly readStdin?: () => Promise<string>;
  readonly readTokenFile?: (path: string) => string;
  readonly healthCheck?: (
    origin: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly readTailscaleStatus?: () => Promise<string>;
  readonly hostnameResolvable?: (hostname: string) => Promise<boolean>;
  readonly pickPort?: () => Promise<number>;
  readonly killProcess?: (pid: number) => void;
  readonly processAlive?: (pid: number) => boolean;
  readonly processIdentity?: (pid: number) => ProcessIdentity;
  readonly readyTimeoutMs?: number;
}

const LOGOUT_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {},
} as const;

const failed = (message: string, code: string): ForgeFailure =>
  new ForgeFailure({ code, message, retry: "never" });
const cancelled = (operation: "login" | "logout" = "login"): ForgeFailure =>
  failed(`The ${operation} was cancelled.`, "INVOCATION_CANCELLED");

/** The server's refusal as one of our fixed messages; the name is from a closed vocabulary. */
function refusalFailure(name: string): ForgeFailure {
  const storage = storageRefusal(name);
  if (storage) return new ForgeFailure(storage);
  if (name === "access_denied")
    return failed("The owner denied this login.", "LOGIN_DENIED");
  if (name === "expired_token")
    return failed(
      "The login code expired; run forge auth login again.",
      "LOGIN_EXPIRED",
    );
  return failed(
    `The Forge cloud refused the login (${name}).`,
    "LOGIN_REFUSED",
  );
}

function deviceId(deps: CloudLoginDeps): string {
  const override = deps.env.FORGE_DEVICE_ID?.trim() || undefined;
  try {
    if (override !== undefined) {
      if (override.length > 256 || /[\s/\\]/.test(override))
        throw new Error("invalid");
      return override;
    }
    return nodeDeviceIdentity(deps.deviceRoot).acquire();
  } catch {
    throw new ForgeFailure({
      code: "CONTEXT_MISSING",
      message:
        "A device identity is unavailable; set FORGE_DEVICE_ID to a readable id without spaces or slashes.",
      missing: ["device"],
      retry: "never",
    });
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function approvalLink(
  target: { origin: string; project: string },
  challenge: LoginChallenge,
) {
  return `${target.origin}/p/${encodeURIComponent(target.project)}/device?code=${encodeURIComponent(challenge.userCode)}`;
}
export async function pollForCredential(
  deps: Pick<CloudLoginDeps, "wait" | "now">,
  http: ReturnType<typeof createCloudHttp>,
  challenge: LoginChallenge,
  signal: AbortSignal,
  deadline: number,
  homeStart = false,
  onRefusal?: (code: string) => void,
): Promise<string> {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? sleep;
  // The deadline is fixed when the challenge starts; a server that keeps saying pending cannot move it.
  let interval = challenge.interval;
  for (;;) {
    // No wait, however long the server asks, runs past the challenge's own lifetime.
    const remaining = deadline - now();
    if (remaining <= 0) throw refusalFailure("expired_token");
    try {
      await wait(Math.min(interval * 1_000, remaining), signal);
    } catch {
      throw cancelled();
    }
    const left = deadline - now();
    if (left <= 0) throw refusalFailure("expired_token");
    // The request and its body end at the deadline too, so a poll started just before it cannot be
    // accepted after it. A transport failure ends the login: the poll may have consumed the challenge,
    // so it is neither retried nor restarted.
    const expiry = AbortSignal.timeout(left);
    let result: Awaited<ReturnType<typeof http.loginPoll>>;
    try {
      result = await http.loginPoll(
        challenge.deviceCode,
        AbortSignal.any([signal, expiry]),
        homeStart,
      );
    } catch (error) {
      if (expiry.aborted && !signal.aborted)
        throw refusalFailure("expired_token");
      throw error;
    }
    if (result.kind !== "refused") {
      if (now() >= deadline) throw refusalFailure("expired_token");
      return result.kind === "grant" ? result.grant : result.credential;
    }
    if (result.error === "authorization_pending") continue;
    if (result.error === "slow_down") {
      interval = Math.min(300, Math.max(result.interval ?? 0, interval + 5));
      continue;
    }
    onRefusal?.(result.error);
    throw refusalFailure(result.error);
  }
}

/** Browser launch is best effort; the printed link remains usable on every host. */
async function openBrowser(deps: CloudLoginDeps, url: string): Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (
    !deps.browser ||
    deps.env.FORGE_NO_BROWSER === "1" ||
    (platform === "linux" && !deps.env.DISPLAY && !deps.env.WAYLAND_DISPLAY)
  )
    return;
  const command =
    platform === "win32"
      ? ["rundll32.exe", "url.dll,FileProtocolHandler"]
      : platform === "darwin"
        ? ["open"]
        : platform === "linux"
          ? ["xdg-open"]
          : [];
  if (!command.length) return;
  try {
    const env = Object.fromEntries(
      Object.entries(deps.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    const executable = deps.browser.resolve(command[0]!, env);
    if (executable.kind !== "resolved") return;
    await deps.browser.launch(executable, [...command.slice(1), url], {
      cwd: deps.root,
      env,
      signal: deps.signal,
    });
  } catch {
    // Missing desktops and failed openers do not stop the device flow.
  }
}

async function confirmHostChange(
  deps: CloudLoginDeps,
  origin: string,
  change: PinCheckResult,
): Promise<void> {
  const organization = change.acceptedOrgMove
    ? ` Organization: old=${change.previousZoneId}, new=${change.zoneId}.`
    : "";
  const answer = await codeConfirmation(
    `Trust a changed host at ${origin}? Signing key fingerprint: old=${change.previousFingerprint}, new=${change.fingerprint}.${organization} Confirm this with the host owner first.`,
    (ask, code, deadline) =>
      deps.readCode?.(ask, code, deadline, deps.signal) ??
      Promise.resolve(undefined),
  );
  if (deps.signal.aborted) throw cancelled();
  if (answer !== "confirmed")
    throw new ForgeFailure({
      code: "APPROVAL_REQUIRED",
      message:
        answer === "expired"
          ? "The typed code expired. The host change was not accepted."
          : "The code was not typed exactly. The host change was not accepted.",
      retry: "never",
      repair: "Run the same forge auth login command again to get a new code.",
    });
}

async function login(
  deps: CloudLoginDeps,
  input: unknown,
): Promise<CloudLoginResult> {
  const problems = validateWithSchema(requireLoginSchema(), input);
  // One fixed refusal, with no field name, pointer or value: a credential pasted into the input, as a
  // value or as a property name, must never come back in an error.
  if (problems.length > 0)
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: `Invalid input for ${CLOUD_LOGIN_OP}: expected optional origin, project, boolean bindSession and acceptHostChange`,
      retry: "never",
    });
  const given = input as {
    origin?: string;
    project?: string;
    bindSession?: boolean;
    acceptHostChange?: string;
  };
  const attended = attendedSession(deps);
  if (given.acceptHostChange !== undefined && !attended)
    throw failed(PERSON_REQUIRED, "INPUT_INVALID");
  const session =
    given.bindSession === true ? sessionIdentity(deps.env, "") : undefined;
  if (session === "")
    throw failed(
      "Set FORGE_SESSION to a stable identifier before using --bind-session.",
      "CONTEXT_MISSING",
    );
  if (session !== undefined && !isLoginSession(session))
    throw failed(
      "FORGE_SESSION must be a nonsecret ASCII identifier of up to 200 characters.",
      "INPUT_INVALID",
    );
  const asked = {
    ...(given.origin === undefined
      ? {}
      : { origin: validateOrigin(given.origin) }),
    ...(given.project === undefined
      ? {}
      : { project: validateProject(given.project) }),
  };

  const manifest = readProjectManifest(deps.root);
  if (manifest === undefined)
    throw new ForgeFailure({
      code: "CONTEXT_MISSING",
      message:
        "This checkout has no project identity (.forge/project.json); auth login never creates one.",
      missing: ["project"],
      retry: "never",
      repair: "Run forge project init, commit the file, then log in.",
    });
  const files = openCloudFiles(
    privateLocation(deps.env, deps.home),
    deps.security,
  );
  const store = cloudCredentialStoreFor(files, deps);
  const target = resolveTarget(
    asked,
    manifest.id,
    bindingFor(deps.root, asked.origin),
    store.associations(manifest.id),
  );
  const hostPin = store.hostPin?.(target);
  const local = deviceId(deps);
  const wire = wireDeviceId(local);
  const signal = deps.signal;

  const http = createCloudHttp({
    origin: target.origin,
    project: target.project,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  const fanout = deps.env.FORGE_CLOUD_FANOUT === "1";
  const keys = deviceKeys();
  const started = await http.loginStart(
    wire,
    signal,
    session,
    fanout,
    fanout ? undefined : keys.deviceKeyId,
  );
  if (started.kind === "refused") throw refusalFailure(started.error);
  const { challenge } = started;
  const deadline = (deps.now ?? Date.now)() + challenge.expiresIn * 1_000;
  const startPin = checkStartPin(
    hostPin,
    challenge.scope,
    target,
    given.acceptHostChange,
    attended,
  );
  if (startPin.acceptedRotation || startPin.acceptedOrgMove)
    await confirmHostChange(deps, target.origin, startPin);
  const { fingerprint, firstTrust } = startPin;
  const progress = deps.progress ?? loginProgress;
  const warning = `Warning: ${target.origin} does not sign logins. A changed host cannot be detected.`;
  if (!fingerprint) progress(warning);
  else if (firstTrust)
    progress(
      `First contact with ${target.origin}. Signing key SHA-256 fingerprint: ${fingerprint}. Confirm it with the host owner before approval.`,
    );
  const link = approvalLink(target, challenge);
  const expiresAt = new Date(deadline).toISOString();
  progress(
    `Open this link on any device where you can sign in as the project owner: ${link}`,
  );
  progress(
    `Code: ${challenge.userCode} (check that the approval page shows this code)`,
  );
  progress(`Waiting for approval. The CLI stops waiting by ${expiresAt}.`);
  progress(
    `forge-login-pending ${JSON.stringify({ url: link, code: challenge.userCode, expiresAt, ...(fingerprint ? { fingerprint } : { warning }) })}`,
  );
  await openBrowser(deps, link);
  const response = await pollForCredential(
    deps,
    http,
    challenge,
    signal,
    deadline,
  );
  const now = (deps.now ?? Date.now)();
  const { text, enrollment } = await verifyLogin(
    response,
    challenge.scope,
    target,
    keys,
    now,
    store.hostPin?.(target),
    given.acceptHostChange,
    attended,
  );
  const { credential, grants, skipped } = fanout
    ? parseFanoutCredential(text, wire, now, target.project, session)
    : {
        credential: parseDeviceCredential(text, wire, now, session),
        grants: [],
        skipped: [],
      };
  const targetBinding = {
    schema: 1,
    identity: manifest.id,
    ...target,
  } as const;
  for (const line of await keepAddressPrivate(deps, target.origin))
    progress(line);
  const authority = await openAuthorityLock(deps.root);
  let binding: CloudLoginResult["binding"];
  let finalPinCheck: PinCheckResult | undefined;
  try {
    binding = await store.save(
      {
        ...target,
        identity: manifest.id,
        localDevice: local,
        ...credential,
        ...(enrollment ? { enrollment } : {}),
      },
      () => {
        recordCheckout(files, deps.root);
        return writeLoginBinding(deps.root, targetBinding);
      },
      () =>
        authority.enter(() => {
          if (signal.aborted) throw cancelled();
          if (readProjectManifest(deps.root)?.id !== manifest.id)
            throw failed(
              "The project identity changed during login.",
              "INPUT_CONFLICT",
            );
          const agreed = bindingFor(deps.root, target.origin);
          resolveTarget(target, manifest.id, agreed, []);
        }),
      undefined,
      given.acceptHostChange,
      false,
      (result) => {
        finalPinCheck = result;
      },
      attended,
    );
  } finally {
    authority.close();
  }
  if (enrollment !== undefined && finalPinCheck?.fingerprint !== undefined) {
    if (finalPinCheck.acceptedRotation)
      progress(
        `Accepted new signing key for ${target.origin} (old: ${finalPinCheck.previousFingerprint}, new: ${finalPinCheck.fingerprint}).`,
      );
    else if (isChangingTunnelHost(target.origin))
      progress(
        `Trusted signing key ${finalPinCheck.fingerprint} for ${target.origin} as delivered by the host (temporary tunnel address; each address is trusted separately without continuity).`,
      );
    else if (finalPinCheck.firstTrust)
      progress(
        `Trusted signing key ${finalPinCheck.fingerprint} for ${target.origin} as delivered by the host (first trust).`,
      );
    if (finalPinCheck.acceptedOrgMove)
      progress(
        `Accepted organization change for ${target.project} on ${target.origin} (old: ${finalPinCheck.previousZoneId} gen ${finalPinCheck.previousGeneration}, new: ${finalPinCheck.zoneId} gen ${finalPinCheck.generation}).`,
      );
  }
  await store.saveProjects(target.origin, grants).catch((error: unknown) => {
    if (error instanceof ForgeFailure) throw error;
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: "The other projects' credentials could not be saved.",
      retry: "never",
      repair: "Run forge auth login again to sign in to the other projects.",
    });
  });
  if (grants.length > 0)
    progress(
      `Also signed in to: ${grants.map(({ project }) => project).join(", ")}`,
    );
  if (skipped.length > 0)
    progress(
      `Skipped (membership could not be checked): ${skipped.join(", ")}`,
    );
  if (session !== undefined)
    progress(
      `Bound to session ${session}. This replaces any saved credential for the project. Cloud commands from another session get AUTH_DEVICE_MISMATCH.`,
    );
  return {
    origin: target.origin,
    project: target.project,
    device: wire,
    ...(fingerprint ? { fingerprint } : { warning }),
    tokenId: credential.id,
    expiresAt: credential.expiresAt,
    binding,
    ...(session === undefined ? {} : { session }),
  };
}

function writeLoginBinding(root: string, binding: CloudBinding) {
  try {
    return writeBinding(root, binding);
  } catch (error) {
    throw new ForgeFailure({
      ...(error instanceof ForgeFailure
        ? error.error
        : {
            code: "UNAVAILABLE",
            message: "The project binding could not be written.",
            retry: "never" as const,
          }),
      repair: "Run forge auth login again to finish the binding.",
    });
  }
}

async function logout(
  deps: CloudLoginDeps,
  input: unknown,
): Promise<CloudLogoutResult> {
  if (validateWithSchema(LOGOUT_INPUT_SCHEMA, input).length > 0)
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: `Invalid input for ${CLOUD_LOGOUT_OP}: expected {}`,
      retry: "never",
    });
  const checkActive = () => {
    if (deps.signal.aborted) throw cancelled("logout");
  };
  checkActive();
  const snapshot = readRemovableBinding(deps.root);
  const manifest = readProjectManifest(deps.root);
  const home = privateLocation(deps.env, deps.home);
  if (snapshot === undefined) {
    if (manifest === undefined) {
      const progress =
        deps.progress ??
        ((line: string) => void process.stderr.write(`${line}\n`));
      progress(
        "No .forge/project.json here. No saved login was removed. Run forge auth logout in a checkout with that file to remove all saved logins for that project on this device. Repeat for each project you want to sign out of.",
      );
    }
    const tokenId =
      manifest === undefined || !home
        ? undefined
        : await forgetSavedLogins(
            deps,
            cloudCredentialStoreFor(openCloudFiles(home, deps.security), deps),
            manifest.id,
            checkActive,
          );
    return {
      status: "not-bound",
      ...(tokenId === undefined ? {} : { tokenId }),
      tokenRevoked: false,
    };
  }
  const { binding, bytes } = snapshot;
  if (manifest === undefined)
    throw new ForgeFailure({
      code: "CONTEXT_MISSING",
      message:
        "This checkout has no project identity (.forge/project.json); auth logout needs it to find the credential.",
      missing: ["project"],
      retry: "never",
    });
  if (binding.identity !== manifest.id)
    throw failed(
      `${snapshot.path} belongs to a different project identity`,
      "INPUT_CONFLICT",
    );
  const store = cloudCredentialStoreFor(
    openCloudFiles(home, deps.security),
    deps,
  );
  const tokenId = await store.remove(binding, {
    everyLogin: true,
    checkActive,
    checkBinding: (id) =>
      logoutBindingStep(id, () => checkBindingBytes(deps.root, bytes)),
    removeBinding: (id) =>
      logoutBindingStep(id, () => removeBinding(deps.root, bytes)),
  });
  reportSharedBinding(deps);
  await warnOfHeldLanes(deps, binding);
  return {
    status: "logged-out",
    origin: binding.origin,
    project: binding.project,
    ...(tokenId === undefined ? {} : { tokenId }),
    tokenRevoked: false,
  };
}

async function forgetSavedLogins(
  deps: CloudLoginDeps,
  store: CredentialStore,
  identity: string,
  checkActive: () => void,
): Promise<string | undefined> {
  if (store.associations(identity).length === 0) return undefined;
  return store.removeByIdentity(
    identity,
    () => readRemovableBinding(deps.root) !== undefined,
    checkActive,
  );
}

async function warnOfHeldLanes(
  deps: CloudLoginDeps,
  binding: CloudBinding,
): Promise<void> {
  const progress =
    deps.progress ?? ((line: string) => void process.stderr.write(`${line}\n`));
  try {
    if (!nodeConfigFiles(deps.deviceRoot).list(".").includes("records.sqlite"))
      return;
    const { LocalState } = await import("./state.ts");
    const { boundLaneKey, readBoundLane } = requireLaneState();
    const device = LocalState.deviceRecords(deps.deviceRoot);
    try {
      const prefix = boundLaneKey(binding);
      const held = (
        (await device.open(false))?.list("forge/work", prefix) ?? []
      )
        .map(({ key, value }) => readBoundLane(value, key.slice(prefix.length)))
        .filter((lane) => lane.active || lane.releaseNeeded === true)
        .map(
          ({ cloudId, grant }) =>
            `${cloudId} (recorded until ${grant.expiresAt})`,
        );
      if (held.length > 0)
        progress(
          `Warning: this device may still hold leases on ${binding.origin}: ${held.join(", ")}. Logout did not release them. They end when they expire, or log in there again and run forge lane release.`,
        );
    } finally {
      await device.close();
    }
  } catch {
    progress(
      `Warning: logout could not read this device's lane records, so it cannot say which leases are still held on ${binding.origin}.`,
    );
  }
}

function logoutBindingStep(tokenId: string | undefined, run: () => void): void {
  try {
    run();
  } catch (error) {
    if (!(error instanceof ForgeFailure) || tokenId === undefined) throw error;
    throw new ForgeFailure({ ...error.error, observed: { tokenId } });
  }
}

/** The login service one invocation gets. */
export function createCloudLogin(deps: CloudLoginDeps): CloudLogin {
  const remote = createRemote(deps);
  const bound = () => ({ ...deps, root: connectionRoot(deps.root) });
  return {
    login: (input) => login(deps, input),
    logout: async (input) => logout(bound(), input),
    remoteConnect: (input) => remote.connect(input),
    remoteEdits: async (input) =>
      (await import("./remote-edits.ts")).remoteEdits(deps, input),
    remoteStatus: async (input) => createRemote(bound()).status(input),
    remoteDisconnect: async (input) => createRemote(bound()).disconnect(input),
    remoteAdmin: (route, input) => remoteAdmin(route, input, deps),
    remoteHold: (input) =>
      remoteHold(input, deps, (path) => readSecretFile(path, "project", deps)),
    remoteMigrate: (input) => remote.migrate(input),
  };
}

export function loginProgress(line: string): void {
  process.stderr.write(line + "\n");
}
