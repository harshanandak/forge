interface CloudCall {
  readonly input: unknown;
  readonly services: {
    readonly cloud: {
      login(input: unknown): Promise<unknown>;
      logout(input: unknown): Promise<unknown>;
      remoteConnect(input: unknown): Promise<unknown>;
      remoteStatus(input: unknown): Promise<unknown>;
      remoteDisconnect(input: unknown): Promise<unknown>;
    };
  };
}

module.exports = {
  "cloud.login": (call: CloudCall) => call.services.cloud.login(call.input),
  "cloud.logout": (call: CloudCall) => call.services.cloud.logout(call.input),
  "cloud.remote-connect": (call: CloudCall) =>
    call.services.cloud.remoteConnect(call.input),
  "cloud.remote-status": (call: CloudCall) =>
    call.services.cloud.remoteStatus(call.input),
  "cloud.remote-disconnect": (call: CloudCall) =>
    call.services.cloud.remoteDisconnect(call.input),
};
