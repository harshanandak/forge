/** What a finished login reports. It never holds the token. */
export interface CloudLoginResult {
  readonly fingerprint?: string;
  readonly warning?: string;
  readonly origin: string;
  readonly project: string;
  readonly device: string;
  readonly session?: string;
  readonly tokenId: string;
  readonly expiresAt: string;
  readonly binding: "created" | "unchanged";
}
export interface CloudLogoutResult {
  readonly status: "logged-out" | "not-bound";
  readonly origin?: string;
  readonly project?: string;
  readonly tokenId?: string;
  readonly tokenRevoked: false;
}
export type RemoteTransport = "direct" | "ssh" | "cloudflared" | "tailscale";
export interface RemoteConnectResult {
  readonly origin: string;
  readonly project: string;
  readonly device: string;
  readonly tokenId: string;
  readonly binding: "created" | "unchanged";
  readonly transport: RemoteTransport;
  readonly supervisorPid?: number;
  readonly guidance?: string;
  readonly tunnelsLeft?: number;
  readonly tailscaleAddress?: string;
}
export interface RemoteStatusResult {
  readonly status: "configured" | "not-connected";
  readonly message?: string;
  readonly origin?: string;
  readonly project?: string;
  readonly device?: string;
  readonly tokenId?: string;
  readonly expiresAt?: string;
  readonly transport?: RemoteTransport;
  readonly supervisorPid?: number;
  readonly tunnelState?: string;
}
export interface RemoteDisconnectResult {
  readonly status: "disconnected" | "not-connected";
  readonly origin?: string;
  readonly project?: string;
  readonly tokenId?: string;
  readonly tunnelStopped: boolean;
}
export interface RemoteMigrateResult extends RemoteConnectResult {
  readonly status: "migrated";
  readonly expiresAt: string;
  readonly projectIdentity: string;
  readonly sourceProject: string;
  readonly targetProject: string;
  readonly envelopeDigest: string;
  readonly activationDigest: string;
  readonly pages: number;
}
export interface RemoteMoveHost {
  readonly origin: string;
  readonly project: string;
  readonly kind: "forge-cloud" | "unknown";
  readonly state: "empty" | "partly-restored" | "in-use" | "unknown";
  readonly support: Readonly<Record<string, string | boolean>>;
}
export interface RemoteMovePreview {
  readonly status: "preview";
  readonly projectIdentity: string;
  readonly source: RemoteMoveHost;
  readonly target: RemoteMoveHost;
  readonly earlierMove?: Readonly<Record<"relation" | "target", string>>;
  readonly blockers: readonly string[];
  readonly steps: readonly string[];
  readonly approvals: readonly string[];
}
/** Log this device in to one Forge cloud project and keep the credential private. */
export interface CloudLogin {
  remoteAdmin(
    route: "devices" | "revoke" | "status" | "dump" | "restore",
    input: unknown,
  ): Promise<unknown>;
  remoteHold(input: unknown): Promise<RemoteHoldResult>;
  login(input: unknown): Promise<CloudLoginResult>;
  logout(input: unknown): Promise<CloudLogoutResult>;
  remoteConnect(input: unknown): Promise<RemoteConnectResult>;
  remoteEdits(input: unknown): Promise<unknown>;
  remoteStatus(input: unknown): Promise<RemoteStatusResult>;
  remoteDisconnect(input: unknown): Promise<RemoteDisconnectResult>;
  remoteMigrate(
    input: unknown,
  ): Promise<RemoteMigrateResult | RemoteMovePreview>;
}

export interface RemoteHoldResult {
  readonly host: string;
  readonly project: string;
  readonly state: "free" | "held" | "reserved";
  readonly move?: { id: string; origin: string; project: string };
  readonly placedAt?: string;
  readonly reportedDevice?: string;
  readonly message?: string;
}
