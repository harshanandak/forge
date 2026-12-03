export type BoardHttpRequest = {
  method: string;
  target: string;
  path: string;
  origin: string;
  headers: Headers;
  body: Uint8Array;
  signal: AbortSignal;
};

export type BoardHttpResponse = { status: number; body: object };

export type BoardHttpListener = (
  port: number,
  route: (
    request: BoardHttpRequest,
  ) => BoardHttpResponse | Promise<BoardHttpResponse>,
  options?: {
    readonly bind?: string;
    readonly hosts?: readonly string[];
    readonly startupSignal?: AbortSignal;
    readonly beforeBody?: (
      method: string,
      path: string,
      headers: Headers,
    ) => BoardHttpResponse | undefined;
  },
) => Promise<string>;
