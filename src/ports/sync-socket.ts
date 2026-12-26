export interface SyncSocketRefusal {
  readonly status: number;
  readonly code?: string;
}

export interface SyncSocketClose {
  readonly code: number;
  readonly reason: string;
  readonly refusal?: SyncSocketRefusal;
}

export interface SyncSocketEvents {
  open(): void;
  frame(data: unknown): void;
  close(close: SyncSocketClose): void;
}

export interface SyncSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
}

export interface SyncSocketOpenInput {
  readonly url: string;
  readonly bearer: string;
  readonly binding?: (signal: AbortSignal) => Promise<string>;
  readonly events: SyncSocketEvents;
}

export interface SyncSocketFactoryPort {
  open(input: SyncSocketOpenInput): SyncSocket;
}
