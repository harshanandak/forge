export type T3Change =
  | { readonly kind: "synchronized" }
  | { readonly kind: "snapshot"; readonly sequence: number }
  | {
      readonly kind: "event";
      readonly sequence: number;
      readonly event: {
        readonly type: string;
        readonly at: number;
        readonly threadId: string;
        readonly payload: Readonly<Record<string, unknown>>;
      };
    };

export type T3Fault = "auth" | "protocol" | "disconnect";

export interface T3Reader {
  readonly source: string;
  subscribe(
    threadId: string,
    afterSequence: number,
    signal: AbortSignal,
    receive: (change: T3Change) => Promise<void>,
  ): Promise<T3Fault | void>;
}
