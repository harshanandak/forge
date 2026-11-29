export type T3Fault = "auth" | "protocol" | "disconnect";

export type T3Change =
  | { readonly kind: "synchronized" }
  | { readonly kind: "snapshot"; readonly sequence: number }
  | {
      readonly kind: "event";
      readonly sequence: number;
      readonly event: {
        readonly type: string;
        readonly threadId: string;
        readonly payload: Readonly<Record<string, unknown>>;
      };
    };

export interface T3Reader {
  readonly source: string;
  subscribe(
    threadId: string,
    afterSequence: number,
    signal: AbortSignal,
    receive: (change: T3Change) => Promise<void>,
  ): Promise<T3Fault>;
}
