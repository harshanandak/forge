export interface WsServerSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  onMessage(listener: (data: unknown, isBinary: boolean) => void): void;
  onPong(listener: () => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
  onError(listener: () => void): void;
}

export interface WsServerUpgrade {
  readonly request: unknown;
  readonly socket: unknown;
  readonly head: unknown;
}

export interface WsServerPort {
  handleUpgrade(
    upgrade: WsServerUpgrade,
    onSocket: (socket: WsServerSocket) => void,
  ): void;
  close(): Promise<void>;
}

export interface WsServerOptions {
  readonly maxPayload?: number;
}
