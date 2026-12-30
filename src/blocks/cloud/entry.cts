declare const fail: (code: string, message: string) => never;

interface CloudCall {
  readonly input: unknown;
  readonly services: {
    readonly cloud: {
      login(input: unknown): Promise<unknown>;
      logout(input: unknown): Promise<unknown>;
      remoteConnect(input: unknown): Promise<unknown>;
      remoteEdits(input: unknown): Promise<unknown>;
      remoteStatus(input: unknown): Promise<unknown>;
      remoteDisconnect(input: unknown): Promise<unknown>;
      remoteAdmin(
        route: "devices" | "revoke" | "status" | "dump" | "restore",
        input: unknown,
      ): Promise<unknown>;
      remoteHold(input: unknown): Promise<unknown>;
      remoteMigrate(input: unknown): Promise<unknown>;
    };
  };
}

module.exports = {
  "cloud.login": (call: CloudCall) => call.services.cloud.login(call.input),
  "cloud.logout": (call: CloudCall) => call.services.cloud.logout(call.input),
  "cloud.remote-connect": (call: CloudCall) =>
    call.services.cloud.remoteConnect(call.input),
  "cloud.remote-edits": (call: CloudCall) =>
    call.services.cloud.remoteEdits(call.input),
  "cloud.remote-status": (call: CloudCall) =>
    Object.keys(call.input ?? {}).length
      ? call.services.cloud.remoteAdmin("status", call.input)
      : call.services.cloud.remoteStatus(call.input),
  "cloud.remote-disconnect": (call: CloudCall) =>
    call.services.cloud.remoteDisconnect(call.input),
  "cloud.remote-restore": (call: CloudCall) =>
    call.services.cloud.remoteAdmin("restore", call.input),
  "cloud.remote-dump": (call: CloudCall) =>
    call.services.cloud.remoteAdmin("dump", call.input),
  "cloud.remote-provision": (call: CloudCall) =>
    call.services.cloud.remoteAdmin("devices", call.input),
  "cloud.remote-revoke": (call: CloudCall) =>
    call.services.cloud.remoteAdmin("revoke", call.input),
  "cloud.remote-hold": (call: CloudCall) =>
    call.services.cloud.remoteHold(call.input),
  "cloud.remote-migrate": (call: CloudCall) =>
    call.services.cloud.remoteMigrate(call.input),
  "cloud.block-register": () =>
    fail(
      "UNAVAILABLE",
      "Block registration runs on Forge Cloud; sync the manifest with block_register on the unified /mcp endpoint",
    ),
  "cloud.block-list": () =>
    fail(
      "UNAVAILABLE",
      "The cloud block registry is read on Forge Cloud; call block_list on the unified /mcp endpoint",
    ),
  "cloud.block-show": () =>
    fail(
      "UNAVAILABLE",
      "The cloud block registry is read on Forge Cloud; call block_show on the unified /mcp endpoint",
    ),
  "cloud.memory-list": () =>
    fail(
      "UNAVAILABLE",
      "Cloud memory is read on Forge Cloud; call memory_list on the unified /mcp endpoint",
    ),
  "cloud.decision-show": () =>
    fail(
      "UNAVAILABLE",
      "Cloud decisions are read on Forge Cloud; call decision_show on the unified /mcp endpoint",
    ),
  "cloud.head-write": () =>
    fail(
      "UNAVAILABLE",
      "Issue HEAD is written on Forge Cloud; call head_write on the unified /mcp endpoint",
    ),
  "cloud.head-show": () =>
    fail(
      "UNAVAILABLE",
      "Issue HEAD is read on Forge Cloud; call issue_orient on the unified /mcp endpoint",
    ),
  "cloud.orient-and-claim": () =>
    fail(
      "UNAVAILABLE",
      "Issues on Forge Cloud are claimed there; call orient_and_claim on the unified /mcp endpoint",
    ),
  "cloud.block-invoke": () =>
    fail(
      "UNAVAILABLE",
      "Custom blocks run locally with the block installed; the cloud invoke path only names that boundary",
    ),
};
